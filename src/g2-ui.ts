/**
 * Even G2 スマートグラスの HUD ページ・コンテナ・メニュー・BLE 転送制御モジュール。
 *
 * Even Hub SDK v0.0.16 を用いて以下の 2 画面を切り替える:
 * 1. マップ画面（純正 Navigate 風）:
 *    - 左半分 `288×288`: 2 枚の `ImageContainerProperty`（上 288×144 + 下 288×144）
 *    - 右半分 `278×288`: 3 つの `TextContainerProperty`（ヘッダ / 次ターン案内 / 残り距離＆ヒント）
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
  MenuContainerProperty,
  MenuItemProperty,
  RebuildPageContainer,
  TextContainerProperty,
  TextContainerUpgrade,
  type EvenAppBridge,
} from '@evenrealities/even_hub_sdk'
import type { RenderedMapFrames } from './map-renderer.ts'
import type { ScreenMode } from './types.ts'

/** G2 コンテキストメニューの項目 ID（非ゼロ・ページ内一意の規約に従う）。 */
export const G2_MENU_ID = {
  OPEN_TALK: 1,
  MODE_WALKING: 2,
  MODE_DRIVING: 3,
  MODE_CYCLING: 4,
  MODE_TRANSIT: 5,
  TOGGLE_MAP_PROVIDER: 6,
  TOGGLE_ORIENTATION: 7,
  STOP_NAVIGATION: 8,
  BACK_TO_MAP: 10,
  TOGGLE_RECORDING: 11,
  CYCLE_BACKEND: 12,
  CLEAR_CHAT: 13,
} as const

/** マップ画面テキスト 3 枠の内容。 */
export interface MapHudTexts {
  header: string
  turn: string
  footer: string
}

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
  private lastTopHash = -1
  private lastBottomHash = -1

  private imagePushInFlight = false
  private queuedFrames: RenderedMapFrames | null = null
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
    this.lastTopHash = -1
    this.lastBottomHash = -1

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
      this.lastTexts.set(3, texts.header)
      this.lastTexts.set(4, texts.turn)
      this.lastTexts.set(5, texts.footer)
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
    this.lastTopHash = -1
    this.lastBottomHash = -1

    if (!this.bridge) return
    const ok = await this.bridge.rebuildPageContainer(
      new RebuildPageContainer(buildMapPagePayload(texts)),
    )
    if (ok) {
      this.lastTexts.set(3, texts.header)
      this.lastTexts.set(4, texts.turn)
      this.lastTexts.set(5, texts.footer)
    }
  }

  /** トークウィンドウ画面へ切り替える（`rebuildPageContainer`）。 */
  async showTalkScreen(texts: TalkHudTexts): Promise<void> {
    this.queuedFrames = null
    if (this.currentScreen === 'talk' && this.initialized) {
      await this.updateTalkTexts(texts)
      return
    }

    this.currentScreen = 'talk'
    this.lastTexts.clear()
    this.lastTopHash = -1
    this.lastBottomHash = -1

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

  /** マップ画面右側の 3 つのテキスト領域を差分のみ更新する。 */
  async updateMapTexts(texts: MapHudTexts): Promise<void> {
    if (this.currentScreen !== 'map') return
    await this.upgradeTextIfChanged(3, 'nav-header', texts.header)
    await this.upgradeTextIfChanged(4, 'nav-turn', texts.turn)
    await this.upgradeTextIfChanged(5, 'nav-footer', texts.footer)
  }

  /** トーク画面の 3 つのテキスト領域を差分のみ更新する。 */
  async updateTalkTexts(texts: TalkHudTexts): Promise<void> {
    if (this.currentScreen !== 'talk') return
    await this.upgradeTextIfChanged(10, 'talk-header', texts.header)
    await this.upgradeTextIfChanged(11, 'talk-body', texts.body)
    await this.upgradeTextIfChanged(12, 'talk-footer', texts.footer)
  }

  /**
   * 描画済みの上下地図フレームを G2 へ安全に送信予約する。
   * 送信中に新しいフレームが届いた場合は最新フレームのみを保持し、古い中間フレームを捨てる。
   */
  pushMapFrames(frames: RenderedMapFrames): void {
    if (!this.bridge || !this.initialized || this.currentScreen !== 'map') return
    this.queuedFrames = frames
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

  /** 直列かつ最小間隔を守りながら上下 2 枚の画像スライスを G2 へ転送する。 */
  private async drainImageQueue(): Promise<void> {
    if (!this.bridge || this.imagePushInFlight || !this.queuedFrames) return
    if (this.currentScreen !== 'map') {
      this.queuedFrames = null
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

    const frames = this.queuedFrames
    this.queuedFrames = null
    this.imagePushInFlight = true
    try {
      if (frames.topHash !== this.lastTopHash && this.currentScreen === 'map') {
        await this.bridge.updateImageRawData(
          new ImageRawDataUpdate({
            containerID: 1,
            containerName: 'map-top',
            imageData: frames.topPng,
          }),
        )
        this.lastTopHash = frames.topHash
      }
      if (frames.bottomHash !== this.lastBottomHash && this.currentScreen === 'map') {
        await this.bridge.updateImageRawData(
          new ImageRawDataUpdate({
            containerID: 2,
            containerName: 'map-bottom',
            imageData: frames.bottomPng,
          }),
        )
        this.lastBottomHash = frames.bottomHash
      }
      this.lastImagePushedAt = Date.now()
    } catch (error) {
      console.warn('updateImageRawData failed', error)
    } finally {
      this.imagePushInFlight = false
      if (this.queuedFrames && this.currentScreen === 'map') {
        void this.drainImageQueue()
      }
    }
  }
}

/** マップ画面（左 288×288 地図 + 右 278×288 ターンバイターン）のコンテナ構成を返す。 */
export function buildMapPagePayload(texts: MapHudTexts) {
  return {
    containerTotalNum: 5,
    imageObject: [
      new ImageContainerProperty({
        xPosition: 0,
        yPosition: 0,
        width: 288,
        height: 144,
        containerID: 1,
        containerName: 'map-top',
        zOrderIndex: 1,
      }),
      new ImageContainerProperty({
        xPosition: 0,
        yPosition: 144,
        width: 288,
        height: 144,
        containerID: 2,
        containerName: 'map-bottom',
        zOrderIndex: 2,
      }),
    ],
    textObject: [
      new TextContainerProperty({
        xPosition: 298,
        yPosition: 0,
        width: 278,
        height: 42,
        paddingLength: 2,
        containerID: 3,
        containerName: 'nav-header',
        content: texts.header || ' ',
        textColor: 3,
        zOrderIndex: 3,
        isEventCapture: 0,
      }),
      new TextContainerProperty({
        xPosition: 298,
        yPosition: 44,
        width: 278,
        height: 158,
        paddingLength: 2,
        containerID: 4,
        containerName: 'nav-turn',
        content: texts.turn || ' ',
        textColor: 4,
        zOrderIndex: 4,
        isEventCapture: 1,
      }),
      new TextContainerProperty({
        xPosition: 298,
        yPosition: 206,
        width: 278,
        height: 82,
        paddingLength: 2,
        containerID: 5,
        containerName: 'nav-footer',
        content: texts.footer || ' ',
        textColor: 2,
        zOrderIndex: 5,
        isEventCapture: 0,
      }),
    ],
    menuObject: new MenuContainerProperty({
      menuItems: [
        new MenuItemProperty({ itemID: G2_MENU_ID.OPEN_TALK, itemName: 'トーク画面' }),
        new MenuItemProperty({ itemID: G2_MENU_ID.MODE_WALKING, itemName: '移動: 徒歩' }),
        new MenuItemProperty({ itemID: G2_MENU_ID.MODE_DRIVING, itemName: '移動: 車' }),
        new MenuItemProperty({ itemID: G2_MENU_ID.MODE_CYCLING, itemName: '移動: 自転車' }),
        new MenuItemProperty({ itemID: G2_MENU_ID.MODE_TRANSIT, itemName: '移動: 公共交通' }),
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
        new MenuItemProperty({ itemID: G2_MENU_ID.MODE_WALKING, itemName: '移動: 徒歩' }),
        new MenuItemProperty({ itemID: G2_MENU_ID.MODE_DRIVING, itemName: '移動: 車' }),
        new MenuItemProperty({ itemID: G2_MENU_ID.MODE_CYCLING, itemName: '移動: 自転車' }),
        new MenuItemProperty({ itemID: G2_MENU_ID.MODE_TRANSIT, itemName: '移動: 公共交通' }),
        new MenuItemProperty({ itemID: G2_MENU_ID.CLEAR_CHAT, itemName: '会話クリア' }),
      ],
    }),
  }
}
