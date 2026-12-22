/**
 * スマホのソフトウェアキーボードを開閉したときの、画面の表示位置を整えるモジュール。
 *
 * - 開いた時: 入力欄がキーボードに隠れないよう、画面の上側へスクロールする。末尾の欄でも
 *   上へ動かせるよう、開いている間だけスクロール領域の下に余白を足す。
 * - 閉じた時: iOS の WebView がページ全体をずらしたまま戻さないことがあるため、0 に戻す。
 *   縦スクロールは `.app-shell`（styles.css）の中だけで行うので、ページ全体の正しい位置は常に 0。
 *
 * 使い方: 起動時に `installKeyboardViewport()` を 1 回呼ぶ。
 * 副作用: window / document へリスナーを登録し、スクロール位置と `.app-shell` の余白を書き換える。
 */

/**
 * フォーカスが外れてから位置を戻す時刻（ミリ秒）の一覧。
 * キーボードが閉じるアニメーション（約 250〜300ms）の途中と終了後の両方で戻すため、複数回行う。
 */
const RESET_DELAYS_MS = [0, 100, 350, 700] as const

/** 入力欄を見える位置へ動かす時刻（ミリ秒）。開くアニメーションの前と後の 2 回行う。 */
const REVEAL_DELAYS_MS = [50, 400] as const

/**
 * 入力欄の上端を置く位置（画面の高さに対する割合）。キーボードは画面の下 4〜5 割を覆う。
 * 欄の上に出る iOS の「ペースト」メニューの場所も残すため、最上部には寄せない。
 */
const REVEAL_TOP_RATIO = 0.2

/** キーボードが開いている間に足す余白（画面の高さに対する割合）。末尾の欄も上へ動かせる量。 */
const KEYBOARD_PADDING_RATIO = 0.7

/** キーボードを出さない input の type。これ以外の input は文字入力欄とみなす。 */
const NON_TEXT_INPUT_TYPES = new Set(['checkbox', 'radio', 'button', 'submit', 'range', 'file'])

/** 要素がソフトウェアキーボードを開く入力欄かどうかを返す。 */
export function opensSoftwareKeyboard(el: { tagName: string; type?: string } | null): boolean {
  if (!el) return false
  const tag = el.tagName.toUpperCase()
  if (tag === 'TEXTAREA') return true
  return tag === 'INPUT' && !NON_TEXT_INPUT_TYPES.has(el.type ?? 'text')
}

/** キーボードの開閉に合わせて表示位置を整える処理を登録する。 */
export function installKeyboardViewport(): void {
  // キーボードの無い PC では、クリックした欄が動くと使いにくいので何もしない
  const isTouchDevice = navigator.maxTouchPoints > 0

  const focusedTextField = (): HTMLElement | null => {
    const el = document.activeElement as HTMLInputElement | null
    return opensSoftwareKeyboard(el) ? el : null
  }
  const resetPageOffset = () => {
    window.scrollTo(0, 0)
    document.documentElement.scrollTop = 0
    document.body.scrollTop = 0
  }

  const revealFocusedField = () => {
    const field = focusedTextField()
    const shell = field?.closest<HTMLElement>('.app-shell')
    if (!field || !shell) return
    shell.style.paddingBottom = `${Math.round(shell.clientHeight * KEYBOARD_PADDING_RATIO)}px`
    // 先にページ全体のずれを消し、.app-shell 内のスクロールだけで位置を決める
    resetPageOffset()
    const offset = field.getBoundingClientRect().top - shell.getBoundingClientRect().top
    shell.scrollTop += offset - shell.clientHeight * REVEAL_TOP_RATIO
  }

  const resetIfKeyboardClosed = () => {
    // 別の入力欄へ移っただけならキーボードは開いたままなので、位置を動かさない
    if (focusedTextField()) return
    const shell = document.querySelector<HTMLElement>('.app-shell')
    if (shell) shell.style.paddingBottom = ''
    resetPageOffset()
  }
  const scheduleReset = () => {
    for (const delay of RESET_DELAYS_MS) window.setTimeout(resetIfKeyboardClosed, delay)
  }

  if (isTouchDevice) {
    document.addEventListener('focusin', () => {
      if (!focusedTextField()) return
      for (const delay of REVEAL_DELAYS_MS) window.setTimeout(revealFocusedField, delay)
    })
  }
  document.addEventListener('focusout', scheduleReset)
  // キーボードの「閉じる」操作では focusout が遅れる端末があるため、表示領域の変化でも戻す
  window.visualViewport?.addEventListener('resize', scheduleReset)
}
