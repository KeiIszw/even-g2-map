/**
 * Even G2 スマートグラスの HUD ページ・コンテナ・メニュー・BLE 転送制御モジュール。
 *
 * Even Hub SDK v0.0.16 を用いて以下の 2 画面を切り替える:
 * 1. マップ画面（運転視界を空ける四隅 HUD。純正 Navigate を参考にコンパクト化）:
 *    - 右下 `160×124`: 1 枚の `ImageContainerProperty`（地図）
 *    - 左上 `252×92`: ターン案内 2〜3 行 / 右上 `152×32`: 極小ステータス / 左下 `252×46`: 残距離・ETA
 *    - 中央（x:260..408）は何も置かず、前方視界を確保する
 * 2. トークウィンドウ画面（AI 会話＆音声目的地設定）:
 *    - 全幅 `576×288`: 3 つの `TextContainerProperty`（ヘッダ / 会話本文 / 操作ヒント）
 *
 * BLE 帯域保護のため、画像送信は必ず直列 `await` し、フレームハッシュが前回と一致する
 * スライスは再送をスキップする。
 *
 * 副作用: Even App Bridge を通じて G2 実機へ画面構築・テキスト更新・画像更新コマンドを送る。
 */
import {
  CreateStartUpPageContainer,
  ImageContainerProperty,
  ImageRawDataUpdate,
  ListContainerProperty,
  ListItemContainerProperty,
  MenuContainerProperty,
  MenuItemProperty,
  RebuildPageContainer,
  TextContainerProperty,
  TextContainerUpgrade,
  type EvenAppBridge,
} from '@evenrealities/even_hub_sdk'
import type { RenderedMapFrame } from './map-renderer.ts'
import type { ScreenMode, TravelMode } from './types.ts'

/** G2 コンテキストメニューの項目 ID（非ゼロ・ページ内一意の規約に従う）。 */
export const G2_MENU_ID = {
  OPEN_TALK: 1,
  // 移動方法 4 項目は 1 項目（移動方法選択画面への入口）にまとめた。ID 2〜5 は欠番のまま残す。
  OPEN_MODE_SELECT: 2,
  TOGGLE_MAP_PROVIDER: 6,
  TOGGLE_ORIENTATION: 7,
  STOP_NAVIGATION: 8,
  BACK_TO_MAP: 10,
  TOGGLE_RECORDING: 11,
  CYCLE_BACKEND: 12,
  CLEAR_CHAT: 13,
  BACK_FROM_MODE: 14,
} as const

/** 移動方法選択リストの項目順（リストの選択 index と 1 対 1 で対応する）。 */
export const MODE_SELECT_ORDER: readonly TravelMode[] = ['walking', 'driving', 'cycling', 'transit']

/** 移動方法選択リストの表示ラベル（`MODE_SELECT_ORDER` と同順）。 */
const MODE_SELECT_LABELS = ['徒歩', '車', '自転車', '公共交通'] as const

/** マップ画面テキスト 3 枠の内容（右上ステータス / 左上ターン案内 / 左下フッタ）。 */
export interface MapHudTexts {
  status: string
  turn: string
  footer: string
}

/** マップ画面のコンテナ ID。テキスト差分更新と画像更新で同じ値を使うため一箇所に集約する。 */
const MAP_CONTAINER = {
  IMAGE: { id: 1, name: 'map-mini' },
  STATUS: { id: 2, name: 'nav-status' },
  TURN: { id: 3, name: 'nav-turn' },
  FOOTER: { id: 4, name: 'nav-footer' },
} as const

/**
 * マップ画面の各領域（576×288 座標系）。運転視界のため中央 x:260..408 は空ける。
 * 右下マップは純正 Navigate を参考に旧 288×288 の 1/4 以下へ縮小した。
 */
export const MAP_HUD_LAYOUT = {
  map: { x: 408, y: 156, width: 160, height: 124 },
  turn: { x: 8, y: 8, width: 252, height: 92 },
  status: { x: 416, y: 8, width: 152, height: 32 },
  footer: { x: 8, y: 236, width: 252, height: 46 },
} as const

/** トーク画面テキスト 3 枠の内容。 */
export interface TalkHudTexts {
  header: string
  body: string
  footer: string
}

/** 連続した BLE 画像送信の最小間隔（ミリ秒）。Even App 側の BLE キュー溢れを防ぐ。 */
const MIN_IMAGE_PUSH_INTERVAL_MS = 900

/**
 * Even G2 の画面レイアウトと増分更新を管理するコントローラ。
 * Even App 外（PC ブラウザ単体プレビュー）では bridge が null でも安全に no-op として動く。
 */
export class G2DisplayController {
  private readonly bridge: EvenAppBridge | null
  private initialized = false
  private currentScreen: ScreenMode = 'map'
  private lastTexts = new Map<number, string>()
  private lastMapHash = -1

  private imagePushInFlight = false
  private queuedFrame: RenderedMapFrame | null = null
  private lastImagePushedAt = 0
  private retryTimer: number | null = null

  constructor(bridge: EvenAppBridge | null) {
    this.bridge = bridge
  }

  /** 現在の表示画面モードを返す。 */
  getScreenMode(): ScreenMode {
    return this.currentScreen
  }

  /**
   * 起動時の初回ページ（マップ画面）を構築する。
   * Even Hub SDK 規約に従い、他の一切の G2 操作（音声制御含む）より先に 1 回だけ呼ぶ。
   */
  async initMapScreen(texts: MapHudTexts): Promise<boolean> {
    this.currentScreen = 'map'
    this.lastTexts.clear()
    this.lastMapHash = -1

    if (!this.bridge) {
      this.initialized = true
      return true
    }

    const payload = buildMapPagePayload(texts)
    const result = await this.bridge.createStartUpPageContainer(
      new CreateStartUpPageContainer(payload),
    )
    this.initialized = result === 0
    if (this.initialized) {
      this.rememberMapTexts(texts)
    }
    return this.initialized
  }

  /** マップ画面へ切り替える（`rebuildPageContainer`）。 */
  async showMapScreen(texts: MapHudTexts): Promise<void> {
    if (!this.initialized) {
      await this.initMapScreen(texts)
      return
    }
    if (this.currentScreen === 'map') {
      await this.updateMapTexts(texts)
      return
    }

    this.currentScreen = 'map'
    this.lastTexts.clear()
    this.lastMapHash = -1

    if (!this.bridge) return
    const ok = await this.bridge.rebuildPageContainer(
      new RebuildPageContainer(buildMapPagePayload(texts)),
    )
    if (ok) {
      this.rememberMapTexts(texts)
    }
  }

  /** トークウィンドウ画面へ切り替える（`rebuildPageContainer`）。 */
  async showTalkScreen(texts: TalkHudTexts): Promise<void> {
    this.queuedFrame = null
    if (this.currentScreen === 'talk' && this.initialized) {
      await this.updateTalkTexts(texts)
      return
    }

    this.currentScreen = 'talk'
    this.lastTexts.clear()
    this.lastMapHash = -1

    if (!this.bridge) {
      this.initialized = true
      return
    }

    const payload = buildTalkPagePayload(texts)
    if (!this.initialized) {
      const result = await this.bridge.createStartUpPageContainer(
        new CreateStartUpPageContainer(payload),
      )
      this.initialized = result === 0
    } else {
      await this.bridge.rebuildPageContainer(new RebuildPageContainer(payload))
    }

    this.lastTexts.set(10, texts.header)
    this.lastTexts.set(11, texts.body)
    this.lastTexts.set(12, texts.footer)
  }

  /**
   * 移動方法選択画面（見出し + 4 項目リスト）へ切り替える（`rebuildPageContainer`）。
   * 地図画像の送信予約は破棄する（画面が変わると画像コンテナが無くなるため）。
   *
   * @param currentMode 現在の移動方法（リスト上で `● ` を付けて示す）
   */
  async showModeSelectScreen(currentMode: TravelMode): Promise<void> {
    this.queuedFrame = null
    this.currentScreen = 'mode-select'
    this.lastTexts.clear()
    this.lastMapHash = -1

    if (!this.bridge) {
      this.initialized = true
      return
    }
    const payload = buildModeSelectPagePayload(currentMode)
    if (!this.initialized) {
      const result = await this.bridge.createStartUpPageContainer(
        new CreateStartUpPageContainer(payload),
      )
      this.initialized = result === 0
    } else {
      await this.bridge.rebuildPageContainer(new RebuildPageContainer(payload))
    }
  }

  /** マップ画面の 3 つのテキスト領域（ステータス/ターン/フッタ）を差分のみ更新する。 */
  async updateMapTexts(texts: MapHudTexts): Promise<void> {
    if (this.currentScreen !== 'map') return
    await this.upgradeTextIfChanged(MAP_CONTAINER.STATUS.id, MAP_CONTAINER.STATUS.name, texts.status)
    await this.upgradeTextIfChanged(MAP_CONTAINER.TURN.id, MAP_CONTAINER.TURN.name, texts.turn)
    await this.upgradeTextIfChanged(MAP_CONTAINER.FOOTER.id, MAP_CONTAINER.FOOTER.name, texts.footer)
  }

  /** 画面構築直後に送った内容を差分判定キャッシュへ記録する。 */
  private rememberMapTexts(texts: MapHudTexts): void {
    this.lastTexts.set(MAP_CONTAINER.STATUS.id, texts.status || ' ')
    this.lastTexts.set(MAP_CONTAINER.TURN.id, texts.turn || ' ')
    this.lastTexts.set(MAP_CONTAINER.FOOTER.id, texts.footer || ' ')
  }

  /** トーク画面の 3 つのテキスト領域を差分のみ更新する。 */
  async updateTalkTexts(texts: TalkHudTexts): Promise<void> {
    if (this.currentScreen !== 'talk') return
    await this.upgradeTextIfChanged(10, 'talk-header', texts.header)
    await this.upgradeTextIfChanged(11, 'talk-body', texts.body)
    await this.upgradeTextIfChanged(12, 'talk-footer', texts.footer)
  }

  /**
   * 描画済みの地図フレームを G2 へ安全に送信予約する。
   * 送信中に新しいフレームが届いた場合は最新フレームのみを保持し、古い中間フレームを捨てる。
   */
  pushMapFrame(frame: RenderedMapFrame): void {
    if (!this.bridge || !this.initialized || this.currentScreen !== 'map') return
    this.queuedFrame = frame
    void this.drainImageQueue()
  }

  /** テキスト内容が変わった場合のみ `textContainerUpgrade` を発行する。 */
  private async upgradeTextIfChanged(
    containerID: number,
    containerName: string,
    content: string,
  ): Promise<void> {
    if (!this.bridge || !this.initialized) return
    const safeContent = content || ' '
    if (this.lastTexts.get(containerID) === safeContent) return
    this.lastTexts.set(containerID, safeContent)
    try {
      await this.bridge.textContainerUpgrade(
        new TextContainerUpgrade({
          containerID,
          containerName,
          content: safeContent,
        }),
      )
    } catch (error) {
      console.warn(`textContainerUpgrade failed (${containerName})`, error)
    }
  }

  /** 直列かつ最小間隔を守りながら地図画像 1 枚を G2 へ転送する（ハッシュ不変なら送らない）。 */
  private async drainImageQueue(): Promise<void> {
    if (!this.bridge || this.imagePushInFlight || !this.queuedFrame) return
    if (this.currentScreen !== 'map') {
      this.queuedFrame = null
      return
    }

    const elapsed = Date.now() - this.lastImagePushedAt
    if (elapsed < MIN_IMAGE_PUSH_INTERVAL_MS) {
      if (this.retryTimer === null) {
        this.retryTimer = window.setTimeout(() => {
          this.retryTimer = null
          void this.drainImageQueue()
        }, MIN_IMAGE_PUSH_INTERVAL_MS - elapsed)
      }
      return
    }

    const frame = this.queuedFrame
    this.queuedFrame = null
    this.imagePushInFlight = true
    try {
      if (frame.hash !== this.lastMapHash && this.currentScreen === 'map') {
        await this.bridge.updateImageRawData(
          new ImageRawDataUpdate({
            containerID: MAP_CONTAINER.IMAGE.id,
            containerName: MAP_CONTAINER.IMAGE.name,
            imageData: frame.png,
          }),
        )
        this.lastMapHash = frame.hash
      }
      this.lastImagePushedAt = Date.now()
    } catch (error) {
      console.warn('updateImageRawData failed', error)
    } finally {
      this.imagePushInFlight = false
      if (this.queuedFrame && this.currentScreen === 'map') {
        void this.drainImageQueue()
      }
    }
  }
}

/**
 * マップ画面（右下 160×124 地図 + 四隅の最小テキスト）のコンテナ構成を返す。
 *
 * zOrderIndex は地図→ターン→ステータス→フッタの順。イベント捕捉（ジェスチャー受信）は
 * 画面で最も目に入るターン案内コンテナ 1 つだけに持たせる（SDK 規約: 1 ページ 1 つ）。
 */
export function buildMapPagePayload(texts: MapHudTexts) {
  const L = MAP_HUD_LAYOUT
  return {
    containerTotalNum: 4,
    imageObject: [
      new ImageContainerProperty({
        xPosition: L.map.x,
        yPosition: L.map.y,
        width: L.map.width,
        height: L.map.height,
        containerID: MAP_CONTAINER.IMAGE.id,
        containerName: MAP_CONTAINER.IMAGE.name,
        zOrderIndex: 1,
      }),
    ],
    textObject: [
      new TextContainerProperty({
        xPosition: L.turn.x,
        yPosition: L.turn.y,
        width: L.turn.width,
        height: L.turn.height,
        paddingLength: 2,
        containerID: MAP_CONTAINER.TURN.id,
        containerName: MAP_CONTAINER.TURN.name,
        content: texts.turn || ' ',
        textColor: 4,
        zOrderIndex: 2,
        isEventCapture: 1,
      }),
      new TextContainerProperty({
        xPosition: L.status.x,
        yPosition: L.status.y,
        width: L.status.width,
        height: L.status.height,
        paddingLength: 1,
        containerID: MAP_CONTAINER.STATUS.id,
        containerName: MAP_CONTAINER.STATUS.name,
        content: texts.status || ' ',
        textColor: 2,
        zOrderIndex: 3,
        isEventCapture: 0,
      }),
      new TextContainerProperty({
        xPosition: L.footer.x,
        yPosition: L.footer.y,
        width: L.footer.width,
        height: L.footer.height,
        paddingLength: 2,
        containerID: MAP_CONTAINER.FOOTER.id,
        containerName: MAP_CONTAINER.FOOTER.name,
        content: texts.footer || ' ',
        textColor: 2,
        zOrderIndex: 4,
        isEventCapture: 0,
      }),
    ],
    menuObject: new MenuContainerProperty({
      menuItems: [
        new MenuItemProperty({ itemID: G2_MENU_ID.OPEN_TALK, itemName: 'トーク画面' }),
        new MenuItemProperty({ itemID: G2_MENU_ID.OPEN_MODE_SELECT, itemName: '移動方法' }),
        new MenuItemProperty({ itemID: G2_MENU_ID.TOGGLE_MAP_PROVIDER, itemName: '地図切替' }),
        new MenuItemProperty({ itemID: G2_MENU_ID.TOGGLE_ORIENTATION, itemName: '向き切替' }),
        new MenuItemProperty({ itemID: G2_MENU_ID.STOP_NAVIGATION, itemName: '案内終了' }),
      ],
    }),
  }
}

/** トークウィンドウ画面（AI 会話＆音声目的地設定）のコンテナ構成を返す。 */
export function buildTalkPagePayload(texts: TalkHudTexts) {
  return {
    containerTotalNum: 3,
    textObject: [
      new TextContainerProperty({
        xPosition: 0,
        yPosition: 0,
        width: 576,
        height: 38,
        paddingLength: 4,
        containerID: 10,
        containerName: 'talk-header',
        content: texts.header || ' ',
        textColor: 3,
        zOrderIndex: 1,
        isEventCapture: 0,
      }),
      new TextContainerProperty({
        xPosition: 0,
        yPosition: 40,
        width: 576,
        height: 204,
        paddingLength: 4,
        containerID: 11,
        containerName: 'talk-body',
        content: texts.body || ' ',
        textColor: 4,
        zOrderIndex: 2,
        isEventCapture: 1,
      }),
      new TextContainerProperty({
        xPosition: 0,
        yPosition: 246,
        width: 576,
        height: 42,
        paddingLength: 4,
        containerID: 12,
        containerName: 'talk-footer',
        content: texts.footer || ' ',
        textColor: 2,
        zOrderIndex: 3,
        isEventCapture: 0,
      }),
    ],
    menuObject: new MenuContainerProperty({
      menuItems: [
        new MenuItemProperty({ itemID: G2_MENU_ID.BACK_TO_MAP, itemName: '地図に戻る' }),
        new MenuItemProperty({ itemID: G2_MENU_ID.TOGGLE_RECORDING, itemName: '音声 開始/停止' }),
        new MenuItemProperty({ itemID: G2_MENU_ID.CYCLE_BACKEND, itemName: 'AI切替' }),
        new MenuItemProperty({ itemID: G2_MENU_ID.OPEN_MODE_SELECT, itemName: '移動方法' }),
        new MenuItemProperty({ itemID: G2_MENU_ID.CLEAR_CHAT, itemName: '会話クリア' }),
      ],
    }),
  }
}

/**
 * 移動方法選択画面（見出しテキスト + 4 項目リスト）のコンテナ構成を返す。
 *
 * リストが唯一のイベント捕捉コンテナ（SDK 規約: 1 ページ 1 つ）。現在の移動方法の項目だけ
 * 先頭に `● ` を付け、選択位置と現在値を区別できるようにする。
 *
 * @param currentMode 現在の移動方法
 */
export function buildModeSelectPagePayload(currentMode: TravelMode) {
  const itemName = MODE_SELECT_LABELS.map((label, index) =>
    MODE_SELECT_ORDER[index] === currentMode ? `● ${label}` : label,
  )
  return {
    containerTotalNum: 2,
    textObject: [
      new TextContainerProperty({
        xPosition: 24,
        yPosition: 12,
        width: 528,
        height: 36,
        paddingLength: 2,
        containerID: 20,
        containerName: 'mode-header',
        content: '移動方法を選択',
        textColor: 3,
        zOrderIndex: 1,
        isEventCapture: 0,
      }),
    ],
    listObject: [
      new ListContainerProperty({
        xPosition: 24,
        yPosition: 56,
        width: 528,
        height: 216,
        paddingLength: 4,
        containerID: 21,
        containerName: 'mode-list',
        itemContainer: new ListItemContainerProperty({
          itemCount: MODE_SELECT_ORDER.length,
          itemWidth: 520,
          isItemSelectBorderEn: 1,
          itemName,
        }),
        isEventCapture: 1,
        zOrderIndex: 2,
      }),
    ],
    menuObject: new MenuContainerProperty({
      menuItems: [new MenuItemProperty({ itemID: G2_MENU_ID.BACK_FROM_MODE, itemName: '戻る' })],
    }),
  }
}
