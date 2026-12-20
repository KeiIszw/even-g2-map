/**
 * スマホ電子コンパス（DeviceOrientationEvent）による進行方向補正モジュール。
 *
 * 徒歩モードで停止中・低速歩行中は GPS の heading が不安定なため、端末の絶対方位を
 * 補助的に使う。このファイルは「方位計算の純粋関数」と「イベント購読を管理する
 * `PhoneCompassController`」を提供する。どのモードで反映するかの判断は `src/main.ts` 側で行う。
 *
 * 使い方（main.ts から）:
 *   const compass = new PhoneCompassController((deg) => { headingDeg = deg })
 *   compass.startAutoIfPermitted()          // Android 等は自動開始、iOS は 'needs-permission'
 *   await compass.requestPermissionAndStart() // iOS: ボタン押下（ユーザージェスチャー）内で呼ぶ
 *
 * 副作用: window に deviceorientation / deviceorientationabsolute リスナーを登録する。
 */

/** コンパスの動作状態。 */
export type CompassState = 'idle' | 'active' | 'needs-permission' | 'unsupported'

/** `extractCompassHeading` が参照するイベントの最小形（テストで偽イベントを渡せるようにする）。 */
export interface CompassEventLike {
  /** iOS Safari 独自: 北基準の方位（度）。 */
  webkitCompassHeading?: number
  /** iOS Safari 独自: 方位の誤差（度）。負値は無効。 */
  webkitCompassAccuracy?: number
  /** 標準: Z 軸回転（度、反時計回りが正）。 */
  alpha?: number | null
  /** 標準: alpha が地球座標系（北基準）なら true。 */
  absolute?: boolean
}

/** 方位変化の通知しきい値（度）。これ未満の揺れは描画・BLE 送信を発生させない。 */
export const COMPASS_MIN_DELTA_DEG = 6
/** 通知の最小間隔（ミリ秒）。G2 への画像送信負荷を抑えるため。 */
export const COMPASS_MIN_INTERVAL_MS = 350
/** 循環指数移動平均の既定係数。小さいほど滑らかだが追従が遅い。 */
export const COMPASS_SMOOTHING_ALPHA = 0.28

/** 角度を 0 以上 360 未満へ正規化する。 */
function normalizeDegrees(deg: number): number {
  return ((deg % 360) + 360) % 360
}

/**
 * 方位 `from` から方位 `to` へ回る最短の符号付き角度（時計回りが正）を返す。
 *
 * @param from 起点の方位（度）
 * @param to 終点の方位（度）
 * @returns `-180 < diff <= 180`。例: angularDiffDegrees(355, 5) = +10 / angularDiffDegrees(5, 355) = -10
 */
export function angularDiffDegrees(from: number, to: number): number {
  let diff = normalizeDegrees(to - from)
  if (diff > 180) diff -= 360
  return diff
}

/**
 * 0/360 境界を跨いでも破綻しない循環指数移動平均。
 *
 * @param current 現在の平滑化済み方位（度）
 * @param target 新しい観測方位（度）
 * @param alpha 追従係数 0〜1（既定 0.28）
 * @returns 0 以上 360 未満の方位
 */
export function smoothHeadingDegrees(
  current: number,
  target: number,
  alpha: number = COMPASS_SMOOTHING_ALPHA,
): number {
  return normalizeDegrees(current + angularDiffDegrees(current, target) * alpha)
}

/**
 * イベントから北基準の絶対方位（端末上端が向く方位）を取り出す。
 *
 * - iOS: `webkitCompassHeading` を使う（accuracy が負なら較正前で無効）。
 * - Android / 標準: `absolute === true` の alpha のみ使う。相対 alpha は北基準でないため採用しない。
 *
 * @param event deviceorientation(absolute) イベント
 * @param screenAngleDeg 画面回転角（`screen.orientation.angle`）。端末の縦横回転の補正に使う
 * @returns 0 以上 360 未満の方位。北基準が取れないイベントは null
 */
export function extractCompassHeading(
  event: CompassEventLike,
  screenAngleDeg = 0,
): number | null {
  if (typeof event.webkitCompassHeading === 'number' && Number.isFinite(event.webkitCompassHeading)) {
    if (typeof event.webkitCompassAccuracy === 'number' && event.webkitCompassAccuracy < 0) {
      return null
    }
    return normalizeDegrees(event.webkitCompassHeading + screenAngleDeg)
  }
  if (event.absolute === true && typeof event.alpha === 'number' && Number.isFinite(event.alpha)) {
    return normalizeDegrees(360 - event.alpha + screenAngleDeg)
  }
  return null
}

/** iOS 13+ の `DeviceOrientationEvent.requestPermission` を型安全に扱うための形。 */
type OrientationEventCtor = {
  requestPermission?: () => Promise<'granted' | 'denied'>
}

/**
 * 電子コンパスの購読・平滑化・通知間引きを担うコントローラ。
 *
 * 通知は「前回通知から 6° 以上変化」かつ「350ms 以上経過」のときだけ行う（BLE 負荷・描画スパム防止）。
 */
export class PhoneCompassController {
  state: CompassState = 'idle'

  private smoothed: number | null = null
  private lastNotified: number | null = null
  private lastNotifiedAt = 0
  private listening = false

  private readonly onHeading: (deg: number) => void

  /**
   * @param onHeading 間引き済みの方位（度）を受け取るコールバック
   *（テストが Node の型除去モードで動くため、パラメータプロパティ構文は使わない）
   */
  constructor(onHeading: (deg: number) => void) {
    this.onHeading = onHeading
  }

  /** iOS のようにユーザー操作での許可取得が必要な環境か。 */
  isPermissionRequestRequired(): boolean {
    return (
      typeof DeviceOrientationEvent !== 'undefined' &&
      typeof (DeviceOrientationEvent as unknown as OrientationEventCtor).requestPermission ===
        'function'
    )
  }

  /** 許可不要な環境なら自動で購読開始し、許可が必要なら `needs-permission` にする。 */
  startAutoIfPermitted(): void {
    if (typeof window === 'undefined' || typeof DeviceOrientationEvent === 'undefined') {
      this.state = 'unsupported'
      return
    }
    if (this.isPermissionRequestRequired()) {
      if (this.state !== 'active') this.state = 'needs-permission'
      return
    }
    this.startListening()
  }

  /**
   * 許可ダイアログを出して購読を開始する。必ずボタンクリック等のユーザージェスチャー内で呼ぶ。
   *
   * @returns 許可されて購読を開始できたら true
   */
  async requestPermissionAndStart(): Promise<boolean> {
    if (typeof window === 'undefined' || typeof DeviceOrientationEvent === 'undefined') {
      this.state = 'unsupported'
      return false
    }
    if (!this.isPermissionRequestRequired()) {
      this.startListening()
      return true
    }
    try {
      const result = await (
        DeviceOrientationEvent as unknown as OrientationEventCtor
      ).requestPermission!()
      if (result === 'granted') {
        this.startListening()
        return true
      }
    } catch (error) {
      console.warn('コンパス許可の取得に失敗しました', error)
    }
    this.state = 'needs-permission'
    return false
  }

  /** リスナーを解除して idle に戻す。 */
  stop(): void {
    if (this.listening) {
      window.removeEventListener('deviceorientationabsolute', this.handleEvent as EventListener)
      window.removeEventListener('deviceorientation', this.handleEvent as EventListener)
      this.listening = false
    }
    this.state = 'idle'
    this.smoothed = null
    this.lastNotified = null
  }

  private startListening(): void {
    if (this.listening) return
    // Android Chrome は absolute 版が北基準。非対応端末向けに通常版も購読する
    window.addEventListener('deviceorientationabsolute', this.handleEvent as EventListener)
    window.addEventListener('deviceorientation', this.handleEvent as EventListener)
    this.listening = true
    this.state = 'active'
  }

  private handleEvent = (event: Event): void => {
    const screenAngle = typeof screen !== 'undefined' ? (screen.orientation?.angle ?? 0) : 0
    const raw = extractCompassHeading(event as unknown as CompassEventLike, screenAngle)
    if (raw === null) return
    this.smoothed =
      this.smoothed === null ? raw : smoothHeadingDegrees(this.smoothed, raw)

    const now = Date.now()
    const changedEnough =
      this.lastNotified === null ||
      Math.abs(angularDiffDegrees(this.lastNotified, this.smoothed)) >= COMPASS_MIN_DELTA_DEG
    if (changedEnough && now - this.lastNotifiedAt >= COMPASS_MIN_INTERVAL_MS) {
      this.lastNotified = this.smoothed
      this.lastNotifiedAt = now
      this.onHeading(this.smoothed)
    }
  }
}
