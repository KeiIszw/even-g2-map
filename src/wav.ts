/**
 * 生 PCM 音声データを RIFF WAVE (WAV) バイト列へ変換するエンコーダ。
 *
 * Even Hub SDK の `audioEvent.audioPcm` は 16kHz / 16-bit signed little-endian / mono の
 * 生 PCM として届く。Groq Whisper API はコンテナ付き音声ファイル（wav 等）を要求するため、
 * 44 バイトの標準 WAV ヘッダを先頭へ付与する。外部依存・副作用なし。
 */

/** Even G2 マイクの標準サンプルレート（Hz）。 */
export const G2_AUDIO_SAMPLE_RATE = 16_000
/** Even G2 マイクのチャネル数（モノラル）。 */
export const G2_AUDIO_CHANNELS = 1
/** Even G2 マイクの量子化ビット数（16-bit signed little-endian）。 */
export const G2_AUDIO_BITS_PER_SAMPLE = 16
/** 標準 PCM WAV ヘッダサイズ（バイト）。 */
const WAV_HEADER_BYTES = 44

/**
 * 複数の PCM チャンクを 1 つの連続した Uint8Array に結合する。
 *
 * @param chunks 録音中に蓄積した PCM チャンク配列
 * @returns 結合済み PCM バイト列
 */
export function concatPcmChunks(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const chunk of chunks) total += chunk.length
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }
  return merged
}

/**
 * 16-bit signed LE PCM バイト列に 44 バイトの WAV ヘッダを付けて返す。
 *
 * @param pcmData 生 PCM バイト列（s16le）
 * @param sampleRate サンプリング周波数（既定 16000 Hz）
 * @param numChannels チャネル数（既定 1）
 * @param bitsPerSample ビット深度（既定 16）
 * @returns WAV ファイル全体のバイト列
 */
export function encodePcmToWav(
  pcmData: Uint8Array,
  sampleRate = G2_AUDIO_SAMPLE_RATE,
  numChannels = G2_AUDIO_CHANNELS,
  bitsPerSample = G2_AUDIO_BITS_PER_SAMPLE,
): Uint8Array {
  const dataSize = pcmData.byteLength
  const buffer = new ArrayBuffer(WAV_HEADER_BYTES + dataSize)
  const view = new DataView(buffer)

  const blockAlign = (numChannels * bitsPerSample) / 8
  const byteRate = sampleRate * blockAlign

  // RIFF チャンク記述子
  writeAscii(view, 0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeAscii(view, 8, 'WAVE')

  // fmt サブチャンク（PCM = format 1）
  writeAscii(view, 12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, numChannels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, byteRate, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, bitsPerSample, true)

  // data サブチャンク
  writeAscii(view, 36, 'data')
  view.setUint32(40, dataSize, true)

  const output = new Uint8Array(buffer)
  output.set(pcmData, WAV_HEADER_BYTES)
  return output
}

/**
 * 録音 PCM の再生時間（秒）を見積もる。短すぎる誤タップ録音の除外に使う。
 *
 * @param byteLength PCM バイト数
 * @param sampleRate サンプリング周波数
 * @returns 録音秒数
 */
export function estimatePcmDurationSeconds(
  byteLength: number,
  sampleRate = G2_AUDIO_SAMPLE_RATE,
): number {
  const bytesPerSecond = sampleRate * G2_AUDIO_CHANNELS * (G2_AUDIO_BITS_PER_SAMPLE / 8)
  return byteLength / bytesPerSecond
}

/** DataView の指定オフセットへ ASCII 文字列を書き込む。 */
function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i))
  }
}
