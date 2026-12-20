/**
 * 音声認識（STT）クライアント。
 *
 * Even G2 / Phone マイクから録音した PCM データを文字起こしする。
 * 既定の Groq Whisper API（CORS 対応・サーバー不要）に加え、
 * 既存の xangi-even-g2 bridge (`/stt`) へ送るモードも選択できる。
 *
 * 副作用: 設定された外部 STT API へ HTTP POST を送信する。
 */
import type { AppConfig } from './types.ts'
import { encodePcmToWav, estimatePcmDurationSeconds } from './wav.ts'

/** Groq OpenAI 互換 Audio Transcriptions エンドポイント。 */
export const GROQ_STT_ENDPOINT = 'https://api.groq.com/openai/v1/audio/transcriptions'

/** 誤タップによる極短ノイズの送信を防ぐ最小録音時間（秒）。 */
export const MIN_RECORDING_SECONDS = 0.3

/**
 * 録音した PCM バイト列を設定済みプロバイダで文字起こしする。
 *
 * @param pcm 16kHz s16le mono の生 PCM データ
 * @param config アプリ設定（STT プロバイダ・API キー・言語）
 * @param fetchImpl テスト差し替え用の fetch 実装
 * @returns 文字起こしテキスト（前後空白除去済み）
 * @throws API キー未設定・録音時間不足・HTTP エラー時に Error を送出
 */
export async function transcribePcm(
  pcm: Uint8Array,
  config: AppConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  if (pcm.byteLength === 0 || estimatePcmDurationSeconds(pcm.byteLength) < MIN_RECORDING_SECONDS) {
    throw new Error('録音が短すぎます。もう少し長く話してください。')
  }

  if (config.sttProvider === 'bridge') {
    return transcribeViaBridge(pcm, config, fetchImpl)
  }
  return transcribeViaGroq(pcm, config, fetchImpl)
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
