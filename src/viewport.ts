/**
 * スマホのソフトウェアキーボードを閉じた後に、画面の表示位置を元へ戻すモジュール。
 *
 * iOS の WebView は入力欄を見せるためにページ全体を上へずらし、キーボードを閉じても
 * そのずれを戻さないことがある。すると画面が動いたまま、スワイプも効かなくなる。
 * このアプリの縦スクロールは `.app-shell`（styles.css）の中だけで行うため、ページ全体の
 * 正しいスクロール位置は常に 0 であり、閉じた後に 0 へ戻せば必ず正しい位置になる。
 *
 * 使い方: 起動時に `installKeyboardViewportReset()` を 1 回呼ぶ。
 * 副作用: window / document へイベントリスナーを登録し、ページのスクロール位置を書き換える。
 */

/**
 * フォーカスが外れてから位置を戻す時刻（ミリ秒）の一覧。
 * キーボードが閉じるアニメーション（約 250〜300ms）の途中と終了後の両方で戻すため、複数回行う。
 */
const RESET_DELAYS_MS = [0, 100, 350, 700] as const

/** キーボードを出さない input の type。これ以外の input は文字入力欄とみなす。 */
const NON_TEXT_INPUT_TYPES = new Set(['checkbox', 'radio', 'button', 'submit', 'range', 'file'])

/** 要素がソフトウェアキーボードを開く入力欄かどうかを返す。 */
export function opensSoftwareKeyboard(el: { tagName: string; type?: string } | null): boolean {
  if (!el) return false
  const tag = el.tagName.toUpperCase()
  if (tag === 'TEXTAREA') return true
  return tag === 'INPUT' && !NON_TEXT_INPUT_TYPES.has(el.type ?? 'text')
}

/** キーボードが閉じたら、ページ全体のずれを 0 に戻す処理を登録する。 */
export function installKeyboardViewportReset(): void {
  const resetIfKeyboardClosed = () => {
    // 別の入力欄へ移っただけならキーボードは開いたままなので、位置を動かさない
    if (opensSoftwareKeyboard(document.activeElement as HTMLInputElement | null)) return
    window.scrollTo(0, 0)
    document.documentElement.scrollTop = 0
    document.body.scrollTop = 0
  }
  const scheduleReset = () => {
    for (const delay of RESET_DELAYS_MS) window.setTimeout(resetIfKeyboardClosed, delay)
  }

  document.addEventListener('focusout', scheduleReset)
  // キーボードの「閉じる」操作では focusout が遅れる端末があるため、表示領域の変化でも戻す
  window.visualViewport?.addEventListener('resize', scheduleReset)
}
