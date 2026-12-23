/**
 * ルートから外れた時に、自動で再検索してよいかを判断するモジュール。
 *
 * ルート検索 API は 1 日の回数上限や料金があるため、GPS のぶれや検索の失敗で
 * 連続して呼び出さないようにする。通信や画面表示は行わない。
 *
 * 使い方: 案内ごとに `RerouteGate` を使い、位置を更新するたびに `shouldReroute()` を呼ぶ。
 * 新しい目的地で案内を始めたら `reset()` を呼ぶ。
 */

/** 外れた状態がこの時間続いたら再検索する（ミリ秒）。GPS の一時的なぶれを除くため。 */
const OFF_ROUTE_CONFIRM_MS = 10_000

/** 再検索後、次の再検索まで最低限空ける時間（ミリ秒）。続けて再検索するたびに 2 倍にする。 */
const MIN_INTERVAL_MS = 30_000

/** 間隔の上限（ミリ秒）。外れたままでも 1 時間に十数回で収まり、復帰も遅くなりすぎない値。 */
const MAX_INTERVAL_MS = 300_000

/**
 * ルート上をこの時間走り続けたら、間隔を最初の値へ戻す（ミリ秒）。
 * 再検索の直後は必ずルート上に戻るため、すぐに戻すと間隔が延びなくなる。
 */
const STABLE_ON_ROUTE_MS = 120_000

/** 自動再検索の回数を抑える判定器。時刻は呼び出し側が渡す（単位はミリ秒）。 */
export class RerouteGate {
  private offRouteSince: number | null = null
  private onRouteSince: number | null = null
  private nextAllowedAt = 0
  private intervalMs = MIN_INTERVAL_MS

  /** 新しい案内を始める時に、待ち時間の記録を消す。 */
  reset(): void {
    this.offRouteSince = null
    this.onRouteSince = null
    this.nextAllowedAt = 0
    this.intervalMs = MIN_INTERVAL_MS
  }

  /**
   * 今の位置で再検索してよいかを返す。
   * true を返した時点で 1 回分として数え、検索の成否にかかわらず次の間隔を延ばす。
   *
   * @param offRoute ルートから外れているか
   * @param nowMs 現在時刻（ミリ秒）
   */
  shouldReroute(offRoute: boolean, nowMs: number): boolean {
    if (!offRoute) {
      this.offRouteSince = null
      this.onRouteSince ??= nowMs
      if (nowMs - this.onRouteSince >= STABLE_ON_ROUTE_MS) this.intervalMs = MIN_INTERVAL_MS
      return false
    }

    this.onRouteSince = null
    this.offRouteSince ??= nowMs
    if (nowMs - this.offRouteSince < OFF_ROUTE_CONFIRM_MS || nowMs < this.nextAllowedAt) return false

    this.offRouteSince = null
    this.nextAllowedAt = nowMs + this.intervalMs
    this.intervalMs = Math.min(this.intervalMs * 2, MAX_INTERVAL_MS)
    return true
  }
}
