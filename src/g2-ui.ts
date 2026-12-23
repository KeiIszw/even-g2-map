/**
 * Even G2 スマートグラスの HUD ページ・コンテナ・メニュー・BLE 転送制御モジュール。
 *
 * Even Hub SDK v0.0.16 を用いて以下の画面を切り替える:
 * 1. マップ画面（運転視界を空ける四隅 HUD。純正 Navigate を参考にコンパクト化）:
 *    - 右下 `160×124`: 1 枚の `ImageContainerProperty`（地図）
 *    - 左上 `252×92`: 矢印と距離（公共交通は路線と駅） / 右上 `152×32`: 極小ステータス
 *    - 左下の下端 `388×34`: 残距離・ETA / そのすぐ上 `388×34`: 目的地名（設定で表示した時だけ）
 *    - 中央（x:260..408）は何も置かず、前方視界を確保する
 * 2. トークウィンドウ画面（AI 会話＆音声目的地設定）:
 *    - 全幅 `576×288`: 3 つの `TextContainerProperty`（ヘッダ / 会話本文 / 操作ヒント）
 *    - 音声認識直後は同じレイアウトで「送信 / 破棄」の確認表示（メニュー先頭に送信/破棄）
 * 3. 移動方法選択画面 / ルート候補（文字一覧）画面: 見出し + `ListContainerProperty`
 * 4. 場所の検索結果画面 / 設定画面: カーソル付きのテキスト一覧（`TextContainerProperty` 3 枠）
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
  OsEventTypeList,
  RebuildPageContainer,
  TextContainerProperty,
  TextContainerUpgrade,
  type EvenAppBridge,
  type EvenHubEvent,
} from '@evenrealities/even_hub_sdk'
import type { RenderedMapFrame } from './map-renderer.ts'
import { distanceMeters, formatDistance } from './geo.ts'
import type { LatLng, PlaceResult, RouteOptions, RoutePlan, ScreenMode, TravelMode } from './types.ts'

/** G2 コンテキストメニューの項目 ID（非ゼロ・ページ内一意の規約に従う）。 */
export const G2_MENU_ID = {
  OPEN_TALK: 1,
  // 移動方法 4 項目は 1 項目（移動方法選択画面への入口）にまとめた。ID 2〜5 は欠番のまま残す。
  OPEN_MODE_SELECT: 2,
  // ID 6・7（地図・向きの切替）は設定画面へ移したため欠番。
  STOP_NAVIGATION: 8,
  BACK_TO_MAP: 10,
  TOGGLE_RECORDING: 11,
  CYCLE_BACKEND: 12,
  CLEAR_CHAT: 13,
  BACK_FROM_MODE: 14,
  OPEN_ROUTE_SELECT: 15,
  TOGGLE_HIGHWAY: 16,
  TOGGLE_TOLL: 17,
  BACK_FROM_ROUTE: 18,
  /** 文字起こし確認中: 認識結果を送信する。 */
  CONFIRM_SEND: 19,
  /** 文字起こし確認中: 認識結果を破棄する。 */
  DISCARD_TRANSCRIPT: 20,
  /** 検索結果画面・設定画面から地図へ戻る。 */
  BACK_FROM_CURSOR_LIST: 21,
  OPEN_SETTINGS: 22,
} as const

/** ルート候補一覧に出す最大件数（G2 の 216px 高リストに無理なく収まる行数）。 */
export const MAX_ROUTE_LIST_ITEMS = 5

/** 場所の検索結果画面に出す最大件数（本文領域に 1 件 1 行で収まる数）。 */
export const MAX_PLACE_LIST_ITEMS = 5

/**
 * リスト 1 行の最大バイト数（UTF-8）。非公式資料の上限 64 が文字数かバイト数か不明なため、
 * どちらでも超えないようバイト数で抑える。
 */
const LIST_LABEL_MAX_BYTES = 63

/** 文字の途中で切らずに、UTF-8 で maxBytes 以内へ切り詰める。 */
function clampUtf8(text: string, maxBytes: number): string {
  const encoder = new TextEncoder()
  let result = ''
  let used = 0
  for (const char of text) {
    used += encoder.encode(char).length
    if (used > maxBytes) break
    result += char
  }
  return result
}

/** ルート候補が 0 件のときにリストへ出す唯一の行。 */
const ROUTE_LIST_EMPTY_LABEL = '目的地を設定してください'

/** 移動方法選択リストの項目順（リストの選択 index と 1 対 1 で対応する）。 */
export const MODE_SELECT_ORDER: readonly TravelMode[] = ['walking', 'driving', 'cycling', 'transit']

/** 移動方法選択リストの表示ラベル（`MODE_SELECT_ORDER` と同順）。 */
const MODE_SELECT_LABELS = ['徒歩', '車', '自転車', '公共交通'] as const

/** マップ画面テキストの内容（右上ステータス / 左上ターン案内 / 左下フッタ / その上の目的地名）。 */
export interface MapHudTexts {
  status: string
  turn: string
  footer: string
  /** 目的地名。省略すると何も表示しない。 */
  destination?: string
}

/** マップ画面のコンテナ ID。テキスト差分更新と画像更新で同じ値を使うため一箇所に集約する。 */
const MAP_CONTAINER = {
  IMAGE: { id: 1, name: 'map-mini' },
  STATUS: { id: 2, name: 'nav-status' },
  TURN: { id: 3, name: 'nav-turn' },
  FOOTER: { id: 4, name: 'nav-footer' },
  DESTINATION: { id: 5, name: 'nav-destination' },
} as const

/** カーソル付き一覧（検索結果画面・設定画面）のコンテナ ID。 */
const CURSOR_LIST_CONTAINER = {
  HEADER: { id: 40, name: 'cursor-header' },
  BODY: { id: 41, name: 'cursor-list' },
  FOOTER: { id: 42, name: 'cursor-detail' },
} as const

/**
 * 他の Even G2 アプリ（Google Tasks for G2 等）と共通の操作ジェスチャーアイコン。
 * 塗りつぶし ● は G2 上で眩しいため輪郭の ○ を使う。
 */
export const GESTURE_ICONS = {
  scroll: '↕',
  tap: '○',
  doubleTap: '◎',
  hold: '○━',
} as const

/**
 * EvenHubEvent の sysEvent / textEvent / listEvent から正規化済み `OsEventTypeList` を取り出す。
 *
 * Even G2 実機の protobuf (proto3) では `CLICK_EVENT` が既定値 `0` のため、ワンタップ時に
 * `eventType` フィールド自体が省略され `undefined` として届く（xangi-even-g2 / xangi-google-tasks
 * で実機確認済み）。そのため、エンベロープ自体が存在するのに `eventType` が未定義の場合は
 * `OsEventTypeList.CLICK_EVENT` として扱う。
 *
 * @param event `bridge.onEvenHubEvent` から届いたイベント
 * @returns 正規化済みイベント種別。ジェスチャー系エンベロープが無ければ undefined
 */
export function resolveGestureEventType(
  event: Pick<EvenHubEvent, 'sysEvent' | 'textEvent' | 'listEvent'>,
): OsEventTypeList | undefined {
  const envelope = event.sysEvent ?? event.textEvent ?? event.listEvent
  if (!envelope) return undefined
  const raw = envelope.eventType ?? OsEventTypeList.CLICK_EVENT
  return OsEventTypeList.fromJson(raw) ?? undefined
}

/**
 * リスト画面のイベントから、選択を確定した項目の index を取り出す。
 *
 * タップ（`CLICK_EVENT` = 0）と先頭項目（index = 0）はどちらも proto3 の既定値なので、
 * フィールドごと省略されて届くことがある。省略は「タップ」「先頭項目」として扱う。
 *
 * @returns 0 始まりの index。スクロールなど、選択の確定ではないイベントなら undefined
 */
export function resolveListSelectionIndex(
  event: Pick<EvenHubEvent, 'listEvent'>,
): number | undefined {
  const list = event.listEvent
  if (!list) return undefined
  const eventType = OsEventTypeList.fromJson(list.eventType ?? OsEventTypeList.CLICK_EVENT)
  if (eventType !== OsEventTypeList.CLICK_EVENT) return undefined
  return list.currentSelectItemIndex ?? 0
}

/**
 * マップ画面の各領域（576×288 座標系）。運転視界の中央上〜中段（y:0..204）を空ける。
 * 右下マップは純正 Navigate を参考に旧 288×288 の 1/4 以下へ縮小した。
 * 左下フッタ（残距離・所要時間・到着時刻の 1 行）は画面の下端に付け、右下マップ（x:408〜）と重ならない幅に収める。
 * 高さ 34px は、余白 2px を除いて 1 行（約 27px）が入る値。
 */
export const MAP_HUD_LAYOUT = {
  map: { x: 408, y: 156, width: 160, height: 124 },
  turn: { x: 8, y: 8, width: 252, height: 92 },
  status: { x: 416, y: 8, width: 152, height: 32 },
  destination: { x: 8, y: 220, width: 388, height: 34 },
  footer: { x: 8, y: 254, width: 388, height: 34 },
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
  /** 現在の talk ページが確認用メニューで構築されているか。 */
  private talkConfirming = false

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

  /**
   * トークウィンドウ画面へ切り替える（`rebuildPageContainer`）。
   *
   * @param texts ヘッダ/本文/フッタ
   * @param isConfirming 文字起こし確認中か。メニュー先頭に「送信する/破棄する」を出す。
   *   メニューはページ構築時にしか差し替えられないため、確認状態が前回と変わったときは
   *   同じ talk 画面でも再構築する。
   */
  async showTalkScreen(texts: TalkHudTexts, isConfirming = false): Promise<void> {
    this.queuedFrame = null
    if (this.currentScreen === 'talk' && this.initialized && this.talkConfirming === isConfirming) {
      await this.updateTalkTexts(texts)
      return
    }
    this.talkConfirming = isConfirming

    this.currentScreen = 'talk'
    this.lastTexts.clear()
    this.lastMapHash = -1

    if (!this.bridge) {
      this.initialized = true
      return
    }

    const payload = buildTalkPagePayload(texts, isConfirming)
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

  /**
   * 候補ルートの文字一覧画面へ切り替える（`rebuildPageContainer`）。
   * 地図画像の送信予約は破棄する（画面が変わると画像コンテナが無くなるため）。
   *
   * @param routes 候補ルート（先頭 {@link MAX_ROUTE_LIST_ITEMS} 件まで表示）
   * @param selectedIndex 選択中ルートの index（`● ` 付きで示す）
   * @param options 現在の高速・有料の回避設定（見出しに表示）
   */
  async showRouteSelectScreen(
    routes: readonly RoutePlan[],
    selectedIndex: number,
    options: RouteOptions,
  ): Promise<void> {
    this.queuedFrame = null
    this.currentScreen = 'route-select'
    this.lastTexts.clear()
    this.lastMapHash = -1

    if (!this.bridge) {
      this.initialized = true
      return
    }
    const payload = buildRouteSelectPagePayload(routes, selectedIndex, options)
    if (!this.initialized) {
      const result = await this.bridge.createStartUpPageContainer(
        new CreateStartUpPageContainer(payload),
      )
      this.initialized = result === 0
    } else {
      await this.bridge.rebuildPageContainer(new RebuildPageContainer(payload))
    }
  }

  /**
   * カーソル付き一覧の画面へ切り替える。すでに表示中なら、変わったテキストだけ更新する。
   * 地図画像の送信予約は破棄する（画面が変わると画像コンテナが無くなるため）。
   *
   * @param screen 場所の検索結果（`place-select`）か設定（`settings`）か
   */
  async showCursorListScreen(
    screen: 'place-select' | 'settings',
    texts: CursorListTexts,
  ): Promise<void> {
    const { HEADER, BODY, FOOTER } = CURSOR_LIST_CONTAINER
    if (this.currentScreen === screen && this.initialized) {
      await this.upgradeTextIfChanged(HEADER.id, HEADER.name, texts.header)
      await this.upgradeTextIfChanged(BODY.id, BODY.name, texts.body)
      await this.upgradeTextIfChanged(FOOTER.id, FOOTER.name, texts.footer)
      return
    }
    this.queuedFrame = null
    this.currentScreen = screen
    this.lastTexts.clear()
    this.lastMapHash = -1

    if (!this.bridge) {
      this.initialized = true
      return
    }
    const payload = buildCursorListPagePayload(texts)
    if (!this.initialized) {
      const result = await this.bridge.createStartUpPageContainer(
        new CreateStartUpPageContainer(payload),
      )
      this.initialized = result === 0
    } else {
      await this.bridge.rebuildPageContainer(new RebuildPageContainer(payload))
    }
    this.lastTexts.set(HEADER.id, texts.header || ' ')
    this.lastTexts.set(BODY.id, texts.body || ' ')
    this.lastTexts.set(FOOTER.id, texts.footer || ' ')
  }

  /** マップ画面のテキスト領域を差分のみ更新する。 */
  async updateMapTexts(texts: MapHudTexts): Promise<void> {
    if (this.currentScreen !== 'map') return
    await this.upgradeTextIfChanged(MAP_CONTAINER.STATUS.id, MAP_CONTAINER.STATUS.name, texts.status)
    await this.upgradeTextIfChanged(MAP_CONTAINER.TURN.id, MAP_CONTAINER.TURN.name, texts.turn)
    await this.upgradeTextIfChanged(MAP_CONTAINER.FOOTER.id, MAP_CONTAINER.FOOTER.name, texts.footer)
    await this.upgradeTextIfChanged(
      MAP_CONTAINER.DESTINATION.id,
      MAP_CONTAINER.DESTINATION.name,
      texts.destination ?? '',
    )
  }

  /** 画面構築直後に送った内容を差分判定キャッシュへ記録する。 */
  private rememberMapTexts(texts: MapHudTexts): void {
    this.lastTexts.set(MAP_CONTAINER.STATUS.id, texts.status || ' ')
    this.lastTexts.set(MAP_CONTAINER.TURN.id, texts.turn || ' ')
    this.lastTexts.set(MAP_CONTAINER.FOOTER.id, texts.footer || ' ')
    this.lastTexts.set(MAP_CONTAINER.DESTINATION.id, texts.destination || ' ')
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
 * zOrderIndex は地図→ターン→ステータス→フッタ→目的地名の順。イベント捕捉（ジェスチャー受信）は
 * 画面で最も目に入るターン案内コンテナ 1 つだけに持たせる（SDK 規約: 1 ページ 1 つ）。
 */
export function buildMapPagePayload(texts: MapHudTexts) {
  const L = MAP_HUD_LAYOUT
  return {
    containerTotalNum: 5,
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
      new TextContainerProperty({
        xPosition: L.destination.x,
        yPosition: L.destination.y,
        width: L.destination.width,
        height: L.destination.height,
        paddingLength: 2,
        containerID: MAP_CONTAINER.DESTINATION.id,
        containerName: MAP_CONTAINER.DESTINATION.name,
        content: texts.destination || ' ',
        textColor: 2,
        zOrderIndex: 5,
        isEventCapture: 0,
      }),
    ],
    menuObject: new MenuContainerProperty({
      menuItems: [
        new MenuItemProperty({ itemID: G2_MENU_ID.OPEN_TALK, itemName: 'トーク画面' }),
        new MenuItemProperty({ itemID: G2_MENU_ID.OPEN_MODE_SELECT, itemName: '移動方法' }),
        new MenuItemProperty({ itemID: G2_MENU_ID.OPEN_ROUTE_SELECT, itemName: 'ルート一覧' }),
        new MenuItemProperty({ itemID: G2_MENU_ID.OPEN_SETTINGS, itemName: '設定' }),
        new MenuItemProperty({ itemID: G2_MENU_ID.STOP_NAVIGATION, itemName: '案内終了' }),
      ],
    }),
  }
}

/**
 * トークウィンドウ画面（AI 会話＆音声目的地設定）のコンテナ構成を返す。
 *
 * @param texts ヘッダ/本文/フッタ
 * @param isConfirming 文字起こし確認中なら、メニュー先頭に「送信する」「破棄する」を置く
 */
export function buildTalkPagePayload(texts: TalkHudTexts, isConfirming = false) {
  const confirmItems = isConfirming
    ? [
        new MenuItemProperty({ itemID: G2_MENU_ID.CONFIRM_SEND, itemName: '送信する' }),
        new MenuItemProperty({ itemID: G2_MENU_ID.DISCARD_TRANSCRIPT, itemName: '破棄する' }),
      ]
    : []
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
        height: 196,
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
        yPosition: 240,
        width: 576,
        height: 46,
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
        ...confirmItems,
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

/** 高速・有料の設定を表す共通の文言。例: `高速: 使わない`（スマホと G2 で同じ表記にする）。 */
export function roadOptionLabel(road: '高速' | '有料', isAvoided: boolean): string {
  return `${road}: ${isAvoided ? '使わない' : '使う'}`
}

/** 高速・有料の設定を切り替える G2 メニュー項目（表示は現在の設定、選ぶと反転する）。 */
function roadOptionMenuItems(options: RouteOptions): MenuItemProperty[] {
  return [
    new MenuItemProperty({
      itemID: G2_MENU_ID.TOGGLE_HIGHWAY,
      itemName: roadOptionLabel('高速', options.avoidHighways),
    }),
    new MenuItemProperty({
      itemID: G2_MENU_ID.TOGGLE_TOLL,
      itemName: roadOptionLabel('有料', options.avoidTolls),
    }),
  ]
}

/** ルートがその道路を含むかを「あり/なし/不明」で表す。地図 API が情報を返さなければ不明。 */
function roadUsageLabel(road: '高速' | '有料', isUsed: boolean | undefined): string {
  return `${road}${isUsed === undefined ? '不明' : isUsed ? 'あり' : 'なし'}`
}

/** 秒数を「43分」「1時間5分」の短い表記にする（切り上げではなく四捨五入）。 */
function formatDurationShort(seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60))
  if (minutes < 60) return `${minutes}分`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours}時間` : `${hours}時間${rest}分`
}

/**
 * 候補ルート 1 件を G2 リスト・スマホ一覧共通の 1 行文字列にする。
 *
 * 例: `● 1: 43分 41.9km [高速あり/有料なし] 首都高速`（選択中・車）/ `2: 39分 3.0km 環状線`（徒歩）
 * 高速・有料は車ルートにだけ表示する。
 *
 * @param plan 候補ルート
 * @param index 0 始まりの順位（表示は 1 始まり）
 * @param isSelected 選択中なら先頭に `● ` を付ける
 */
export function formatRouteOptionLabel(plan: RoutePlan, index: number, isSelected: boolean): string {
  const roads =
    plan.mode === 'driving'
      ? `[${roadUsageLabel('高速', plan.hasHighway)}/${roadUsageLabel('有料', plan.hasToll)}]`
      : ''
  const parts = [
    `${isSelected ? '● ' : ''}${index + 1}: ${formatDurationShort(plan.durationSeconds)}`,
    `${(plan.distanceMeters / 1000).toFixed(1)}km`,
    roads,
    plan.summary ?? '',
  ].filter((part) => part.length > 0)
  return parts.join(' ')
}

/**
 * 候補ルートの文字一覧画面（見出しテキスト + ルート行リスト）のコンテナ構成を返す。
 *
 * リストが唯一のイベント捕捉コンテナ（SDK 規約: 1 ページ 1 つ）。0 件のときも
 * リストを空にできない（itemCount ≥ 1）ため案内文 1 行を出す。
 *
 * @param routes 候補ルート（先頭 {@link MAX_ROUTE_LIST_ITEMS} 件まで）
 * @param selectedIndex 選択中の index
 * @param options 高速・有料の回避設定（見出しに「使う/使わない」で表示）
 */
export function buildRouteSelectPagePayload(
  routes: readonly RoutePlan[],
  selectedIndex: number,
  options: RouteOptions,
) {
  const shown = routes.slice(0, MAX_ROUTE_LIST_ITEMS)
  const itemName =
    shown.length > 0
      ? shown.map((plan, index) =>
          clampUtf8(formatRouteOptionLabel(plan, index, index === selectedIndex), LIST_LABEL_MAX_BYTES),
        )
      : [ROUTE_LIST_EMPTY_LABEL]
  const header =
    shown.length > 0
      ? `${roadOptionLabel('高速', options.avoidHighways)}  ${roadOptionLabel('有料', options.avoidTolls)}`
      : 'ルート候補なし'
  return {
    containerTotalNum: 2,
    textObject: [
      new TextContainerProperty({
        xPosition: 24,
        yPosition: 12,
        width: 528,
        height: 36,
        paddingLength: 2,
        containerID: 30,
        containerName: 'route-header',
        content: header,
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
        containerID: 31,
        containerName: 'route-list',
        itemContainer: new ListItemContainerProperty({
          itemCount: itemName.length,
          itemWidth: 520,
          isItemSelectBorderEn: 1,
          itemName,
        }),
        isEventCapture: 1,
        zOrderIndex: 2,
      }),
    ],
    menuObject: new MenuContainerProperty({
      menuItems: [
        new MenuItemProperty({ itemID: G2_MENU_ID.BACK_FROM_ROUTE, itemName: '戻る' }),
        ...roadOptionMenuItems(options),
      ],
    }),
  }
}

/** カーソル付き一覧のテキスト 3 枠（操作説明 / 項目の一覧 / 選択中の項目の補足）。 */
export interface CursorListTexts {
  header: string
  body: string
  footer: string
}

/** 検索結果画面の 1 行に出す施設名の最大文字数。距離と合わせて折り返さない長さ。 */
const PLACE_NAME_MAX_CHARS = 16

/**
 * 検索結果画面の表示内容を組み立てる。
 *
 * SDK のリスト部品は使わず、カーソル付きのテキストで表示する。リスト部品には 1 行の長さ制限があり
 * （非公式資料では 64。日本語は 1 文字 3 バイトで超えやすい）、超えると画面が切り替わらない恐れがあるため。
 *
 * @param places 1 件以上の検索結果。先頭 {@link MAX_PLACE_LIST_ITEMS} 件まで表示する
 * @param cursor 選択中の index
 * @param origin 現在地。GPS 未取得なら null を渡し、誤った距離を出さない
 */
export function buildPlaceSelectTexts(
  places: readonly PlaceResult[],
  cursor: number,
  origin: LatLng | null,
): CursorListTexts {
  const lines = places.slice(0, MAX_PLACE_LIST_ITEMS).map((place, index) => {
    const name =
      place.name.length > PLACE_NAME_MAX_CHARS
        ? `${place.name.slice(0, PLACE_NAME_MAX_CHARS - 1)}…`
        : place.name
    const distance = origin ? ` ${formatDistance(distanceMeters(origin, place.location))}` : ''
    return `${index === cursor ? '▶' : '　'}${index + 1}: ${name}${distance}`
  })
  return {
    header: `目的地を選択  ${GESTURE_ICONS.scroll} 移動  ${GESTURE_ICONS.tap} 決定  ${GESTURE_ICONS.doubleTap} 戻る`,
    body: lines.join('\n'),
    footer: (places[cursor]?.address ?? '').slice(0, 24),
  }
}

/** カーソル付き一覧画面のコンテナ構成を返す。一覧だけがイベントを受け取る（SDK 規約: 1 ページ 1 つ）。 */
export function buildCursorListPagePayload(texts: CursorListTexts) {
  const zone = (
    id: number,
    name: string,
    y: number,
    height: number,
    content: string,
    textColor: number,
    zOrderIndex: number,
  ) =>
    new TextContainerProperty({
      xPosition: 0,
      yPosition: y,
      width: 576,
      height,
      paddingLength: 4,
      containerID: id,
      containerName: name,
      content: content || ' ',
      textColor,
      zOrderIndex,
      isEventCapture: id === CURSOR_LIST_CONTAINER.BODY.id ? 1 : 0,
    })
  const { HEADER, BODY, FOOTER } = CURSOR_LIST_CONTAINER
  return {
    containerTotalNum: 3,
    textObject: [
      zone(HEADER.id, HEADER.name, 0, 38, texts.header, 3, 1),
      zone(BODY.id, BODY.name, 40, 196, texts.body, 4, 2),
      zone(FOOTER.id, FOOTER.name, 240, 46, texts.footer, 2, 3),
    ],
    menuObject: new MenuContainerProperty({
      menuItems: [new MenuItemProperty({ itemID: G2_MENU_ID.BACK_FROM_CURSOR_LIST, itemName: '戻る' })],
    }),
  }
}
