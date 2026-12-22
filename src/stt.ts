/**
 * 音声認識（STT）クライアント。
 *
 * Even G2 / Phone マイクから録音した PCM データを文字起こしする。
 * 既定の Groq Whisper API（CORS 対応・サーバー不要）に加え、
 * 既存の xangi-even-g2 bridge (`/stt`) へ送るモード、API キー不要のブラウザ音声認識
 * （Web Speech API）も選択できる。既定の `auto` は設定済みの手段を自動で選ぶ。
 *
 * 副作用: 設定された外部 STT API へ HTTP POST を送信する。ブラウザ音声認識はマイクを使用し、
 * ブラウザによっては音声を各社クラウドへ送る。
 */
import type { AppConfig } from './types.ts'
import { encodePcmToWav, estimatePcmDurationSeconds } from './wav.ts'

/** Groq OpenAI 互換 Audio Transcriptions エンドポイント。 */
export const GROQ_STT_ENDPOINT = 'https://api.groq.com/openai/v1/audio/transcriptions'

/** 誤タップによる極短ノイズの送信を防ぐ最小録音時間（秒）。 */
export const MIN_RECORDING_SECONDS = 0.3

/** 実際に使う STT 手段。`none` は利用できる手段が無いことを表す。 */
export type EffectiveSttProvider = 'groq' | 'bridge' | 'browser' | 'none'

/** Web Speech API の最小限の型（lib.dom に SpeechRecognition が無い環境でも型検査を通すため）。 */
export interface SpeechRecognitionLike {
  lang: string
  interimResults: boolean
  maxAlternatives: number
  onstart: (() => void) | null
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null
  onerror: ((event: { error?: string }) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  /** 古い実装には無いことがある。 */
  abort?(): void
}
export type SpeechRecognitionCtor = new () => SpeechRecognitionLike

/** `SpeechRecognition`（Chrome は `webkitSpeechRecognition`）のコンストラクタを返す。無ければ null。 */
function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor
    webkitSpeechRecognition?: SpeechRecognitionCtor
  }
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null
}

/** ブラウザ（WebView）が音声認識 API を持っているか。 */
export function isBrowserSpeechSupported(): boolean {
  return getSpeechRecognitionCtor() !== null
}

/**
 * 設定とブラウザ能力から、実際に使う STT 手段を決める。
 *
 * `auto` の優先順位は「認識精度・遅延が安定している順」: Groq キーあり → Bridge URL あり →
 * ブラウザ音声認識。明示指定（groq / bridge / browser）はそのまま尊重し、未設定エラーは
 * 呼び出し側（transcribePcm）で案内する。ただし `browser` 指定でブラウザが非対応なら `none`。
 *
 * @param config アプリ設定
 * @param browserSpeechAvailable ブラウザ音声認識が使えるか（テストで差し替える）
 * @returns 実効 STT 手段
 */
export function resolveEffectiveSttProvider(
  config: AppConfig,
  browserSpeechAvailable: boolean,
): EffectiveSttProvider {
  if (config.sttProvider === 'groq') return 'groq'
  if (config.sttProvider === 'bridge') return 'bridge'
  if (config.sttProvider === 'browser') return browserSpeechAvailable ? 'browser' : 'none'
  if (config.groqApiKey.trim()) return 'groq'
  if (config.bridgeSttUrl.trim()) return 'bridge'
  return browserSpeechAvailable ? 'browser' : 'none'
}

/** 実効 STT 手段の日本語ラベル（設定画面・HUD 表示用）。 */
export function effectiveSttLabel(provider: EffectiveSttProvider): string {
  switch (provider) {
    case 'groq':
      return 'Groq'
    case 'bridge':
      return 'Bridge'
    case 'browser':
      return 'ブラウザ'
    case 'none':
      return '未設定'
  }
}

/** ブラウザ音声認識が使えない環境で案内する代替手段。 */
const SPEECH_ALTERNATIVE_HINT = '設定タブの音声認識で Groq か Bridge を設定すると G2 のマイクで使えます。'

/** STT が使えないときにユーザーへ見せる案内文。 */
export const STT_UNAVAILABLE_MESSAGE =
  'STT未設定: 設定タブで Groq API キーを入力してください（または文字入力をご利用ください）。'

/**
 * ブラウザ音声認識の打ち切り時間（ミリ秒）。
 *
 * アプリ内 WebView の音声認識は、API があっても開始・確定・終了の通知が届かないことがある。
 * 通知だけを待つと録音中のまま止まるため、各段階に上限を設ける。
 */
export interface BrowserSpeechLimits {
  /** 開始の通知を待つ上限。初回はマイク許可の操作を挟むため長めにする。 */
  startMs: number
  /** 開始後、最初の言葉を待つ上限。 */
  firstWordMs: number
  /** 最後に言葉が増えてから、話し終わりとみなすまでの時間。 */
  silenceMs: number
  /** 開始後の聞き取り全体の上限。 */
  totalMs: number
  /** 停止を指示してから、終了の通知を待つ上限。 */
  stopMs: number
}

const DEFAULT_SPEECH_LIMITS: BrowserSpeechLimits = {
  startMs: 10_000,
  firstWordMs: 8_000,
  silenceMs: 2_000,
  totalMs: 30_000,
  stopMs: 1_500,
}

/** 進行中のブラウザ音声認識。 */
export interface BrowserSpeechSession {
  /** 認識テキスト。非対応・権限拒否・無音・応答なしの場合は Error で reject する。 */
  result: Promise<string>
  /** 聞き取りを終え、それまでに聞き取れた内容で確定する。 */
  stop: () => void
}

/**
 * ブラウザ音声認識（Web Speech API）で 1 回だけ聞き取る。
 *
 * G2 の PCM は使わず、端末（スマホ/PC）のマイクを使う。API キー不要。
 * 終了の通知が届かない環境でも、`limits` の時間で必ず `result` が確定する。
 *
 * @param language 認識言語（例: `ja`。空なら `ja-JP`）
 * @param onPartial 聞き取り途中のテキストの通知先
 * @param limits 打ち切り時間（テストで短縮する）
 * @param Ctor 音声認識の実装（テストで差し替える）
 */
export function startBrowserSpeech(
  language: string,
  onPartial: (text: string) => void = () => undefined,
  limits: BrowserSpeechLimits = DEFAULT_SPEECH_LIMITS,
  Ctor: SpeechRecognitionCtor | null = getSpeechRecognitionCtor(),
): BrowserSpeechSession {
  if (!Ctor) {
    return {
      result: Promise.reject(new Error('このブラウザは音声認識に対応していません。')),
      stop: () => undefined,
    }
  }
  const recognition = new Ctor()
  // 'ja' のような短い言語コードより地域付きの方が Chrome で安定するため補う
  recognition.lang = !language || language === 'ja' ? 'ja-JP' : language
  // 確定結果が届かない環境でも途中結果を使えるようにする
  recognition.interimResults = true
  recognition.maxAlternatives = 1

  let stop: () => void = () => undefined
  const result = new Promise<string>((resolve, reject) => {
    let transcript = ''
    let failure: string | null = null
    let started = false
    let stopping = false
    let settled = false
    /** 次の段階へ進むたびに掛け直す待ち時間。 */
    let phaseTimer: ReturnType<typeof setTimeout> | undefined
    let totalTimer: ReturnType<typeof setTimeout> | undefined

    const settle = () => {
      if (settled) return
      settled = true
      clearTimeout(phaseTimer)
      clearTimeout(totalTimer)
      if (transcript) {
        resolve(transcript)
      } else if (failure === 'not-allowed' || failure === 'service-not-allowed') {
        reject(new Error(`マイクまたは音声認識が許可されていません。${SPEECH_ALTERNATIVE_HINT}`))
      } else if (failure && failure !== 'no-speech' && failure !== 'aborted') {
        reject(new Error(`音声認識エラー: ${failure}。${SPEECH_ALTERNATIVE_HINT}`))
      } else if (!started) {
        reject(new Error(`ブラウザ音声認識が始まりませんでした。${SPEECH_ALTERNATIVE_HINT}`))
      } else {
        reject(new Error(`音声を聞き取れませんでした。続く場合は、${SPEECH_ALTERNATIVE_HINT}`))
      }
    }
    const waitAtMost = (ms: number, onTimeout: () => void) => {
      clearTimeout(phaseTimer)
      phaseTimer = setTimeout(onTimeout, ms)
    }
    /** 終了の通知が来ないまま確定する。マイクを掴んだままにしないよう中断も指示する。 */
    const giveUpWaiting = () => {
      settle()
      try {
        recognition.abort?.()
      } catch {
        // 既に終了している場合は何もしなくてよい
      }
    }
    stop = () => {
      if (settled || stopping) return
      stopping = true
      waitAtMost(limits.stopMs, giveUpWaiting)
      try {
        recognition.stop()
      } catch {
        giveUpWaiting()
      }
    }
    const markStarted = () => {
      if (started || settled) return
      started = true
      if (stopping) return
      waitAtMost(limits.firstWordMs, stop)
      totalTimer = setTimeout(stop, limits.totalMs)
    }

    recognition.onstart = markStarted
    recognition.onresult = (event) => {
      if (settled) return
      markStarted()
      const heard = Array.from(event.results, (r) => r[0]?.transcript ?? '').join('').trim()
      if (!heard || heard === transcript) return
      transcript = heard
      onPartial(heard)
      if (!stopping) waitAtMost(limits.silenceMs, stop)
    }
    recognition.onerror = (event) => {
      failure = event.error ?? 'unknown'
      // エラー後に終了の通知が来ない場合に備える
      if (!settled) waitAtMost(limits.stopMs, giveUpWaiting)
    }
    recognition.onend = settle

    waitAtMost(limits.startMs, giveUpWaiting)
    try {
      recognition.start()
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
      settle()
    }
  })
  return { result, stop: () => stop() }
}

/**
 * 録音した PCM バイト列を設定済みプロバイダで文字起こしする。
 *
 * @param pcm 16kHz s16le mono の生 PCM データ
 * @param config アプリ設定（STT プロバイダ・API キー・言語）
 * @param fetchImpl テスト差し替え用の fetch 実装
 * @returns 文字起こしテキスト（前後空白除去済み）
 * @throws API キー未設定・録音時間不足・HTTP エラー時に Error を送出。
 *   実効 STT が browser / none のときは PCM を処理できないため案内文付き Error を送出する
 */
export async function transcribePcm(
  pcm: Uint8Array,
  config: AppConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  if (pcm.byteLength === 0 || estimatePcmDurationSeconds(pcm.byteLength) < MIN_RECORDING_SECONDS) {
    throw new Error('録音が短すぎます。もう少し長く話してください。')
  }

  const provider = resolveEffectiveSttProvider(config, isBrowserSpeechSupported())
  if (provider === 'bridge') {
    return transcribeViaBridge(pcm, config, fetchImpl)
  }
  if (provider === 'groq') {
    return transcribeViaGroq(pcm, config, fetchImpl)
  }
  // browser / none は PCM を扱えない（ブラウザ音声認識は自前でマイクを開く）ため案内して止める
  throw new Error(STT_UNAVAILABLE_MESSAGE)
}

/** Groq Whisper API へ WAV ファイルを multipart/form-data で送信して文字起こしする。 */
async function transcribeViaGroq(
  pcm: Uint8Array,
  config: AppConfig,
  fetchImpl: typeof fetch,
): Promise<string> {
  const apiKey = config.groqApiKey.trim()
  if (!apiKey) {
    throw new Error('Groq API キーが未設定です。スマホ側の設定タブで入力してください。')
  }

  const wavBytes = encodePcmToWav(pcm)
  const wavCopy = new Uint8Array(wavBytes.byteLength)
  wavCopy.set(wavBytes)
  const wavBlob = new Blob([wavCopy], { type: 'audio/wav' })

  const form = new FormData()
  form.append('file', wavBlob, 'g2-voice.wav')
  form.append('model', config.groqSttModel || 'whisper-large-v3-turbo')
  if (config.sttLanguage) {
    form.append('language', config.sttLanguage)
  }
  form.append('response_format', 'json')
  // 地名や移動手段の認識精度を上げるための短いヒントプロンプト
  form.append('prompt', '目的地、駅、住所、車、徒歩、自転車、電車、バス、ナビ案内')

  const response = await fetchImpl(GROQ_STT_ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    body: form,
  })

  if (!response.ok) {
    const detail = await safeReadErrorText(response)
    throw new Error(`Groq STT エラー (HTTP ${response.status}): ${detail}`)
  }

  const data = (await response.json()) as { text?: string }
  const text = (data.text ?? '').trim()
  if (!text) {
    throw new Error('音声を認識できませんでした。')
  }
  return text
}

/** xangi-even-g2 bridge の /stt エンドポイントへ生 PCM を送って文字起こしする。 */
async function transcribeViaBridge(
  pcm: Uint8Array,
  config: AppConfig,
  fetchImpl: typeof fetch,
): Promise<string> {
  const base = config.bridgeSttUrl.trim().replace(/\/+$/, '')
  if (!base) {
    throw new Error('Bridge STT URL が未設定です。設定タブで入力してください。')
  }
  const url = base.endsWith('/stt') ? base : `${base}/stt`
  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
  }
  const token = config.bridgeSttToken.trim()
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }

  const response = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: pcm as BodyInit,
  })
  if (!response.ok) {
    const detail = await safeReadErrorText(response)
    throw new Error(`Bridge STT エラー (HTTP ${response.status}): ${detail}`)
  }

  const data = (await response.json()) as { text?: string }
  const text = (data.text ?? '').trim()
  if (!text) {
    throw new Error('音声を認識できませんでした。')
  }
  return text
}

/** HTTP エラー本文を長すぎない範囲で読み出す。 */
async function safeReadErrorText(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim()
    return text.slice(0, 160) || response.statusText
  } catch {
    return response.statusText || 'unknown error'
  }
}
