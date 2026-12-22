/**
 * STT 実効プロバイダ解決（src/stt.ts）の単体テスト。
 *
 * `auto` の優先順位（Groq → Bridge → ブラウザ音声認識 → none）と、
 * 明示指定が自動選択より優先されることを検証する。ブラウザ音声認識の可否は引数で差し替える。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createDefaultConfig } from '../src/config.ts'
import { resolveEffectiveSttProvider, startBrowserSpeech, transcribePcm } from '../src/stt.ts'

const baseConfig = () => createDefaultConfig({})

test('auto prefers Groq key, then bridge URL, then browser speech, then none', () => {
  const cfg = baseConfig()
  assert.equal(cfg.sttProvider, 'auto')

  const both = { ...cfg, groqApiKey: 'gsk_x', bridgeSttUrl: 'http://bridge' }
  assert.equal(resolveEffectiveSttProvider(both, true), 'groq')

  const bridgeOnly = { ...cfg, bridgeSttUrl: 'http://bridge' }
  assert.equal(resolveEffectiveSttProvider(bridgeOnly, true), 'bridge')

  assert.equal(resolveEffectiveSttProvider(cfg, true), 'browser')
  assert.equal(resolveEffectiveSttProvider(cfg, false), 'none')
})

test('explicit providers are respected regardless of other credentials', () => {
  const cfg = { ...baseConfig(), groqApiKey: 'gsk_x', bridgeSttUrl: 'http://bridge' }
  assert.equal(resolveEffectiveSttProvider({ ...cfg, sttProvider: 'bridge' }, true), 'bridge')
  assert.equal(resolveEffectiveSttProvider({ ...cfg, sttProvider: 'groq' }, false), 'groq')
  assert.equal(resolveEffectiveSttProvider({ ...cfg, sttProvider: 'browser' }, true), 'browser')
  assert.equal(resolveEffectiveSttProvider({ ...cfg, sttProvider: 'browser' }, false), 'none')
})

test('transcribePcm explains how to configure STT when nothing is usable', async () => {
  // Node にはブラウザ音声認識が無いため、auto・キー未設定は none になる
  const pcm = new Uint8Array(16000 * 2) // 1 秒分の無音 PCM
  await assert.rejects(() => transcribePcm(pcm, baseConfig()), /STT未設定.*Groq API キー/)
})

/** 通知を自動では一切送らない音声認識。テストから必要な通知だけを発生させる。 */
class SilentRecognition {
  static last: SilentRecognition
  lang = ''
  interimResults = false
  maxAlternatives = 0
  onstart: (() => void) | null = null
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null = null
  onerror: ((event: { error?: string }) => void) | null = null
  onend: (() => void) | null = null
  stopped = 0
  aborted = 0
  constructor() {
    SilentRecognition.last = this
  }
  start() {}
  stop() {
    this.stopped += 1
  }
  abort() {
    this.aborted += 1
  }
}
const FAST = { startMs: 20, firstWordMs: 20, silenceMs: 20, totalMs: 200, stopMs: 20 }

test('browser speech never hangs when the engine sends no events', async () => {
  const session = startBrowserSpeech('ja', undefined, FAST, SilentRecognition)
  await assert.rejects(session.result, /始まりませんでした.*Groq/)
  assert.equal(SilentRecognition.last.aborted, 1)

  const started = startBrowserSpeech('ja', undefined, FAST, SilentRecognition)
  SilentRecognition.last.onstart?.()
  await assert.rejects(started.result, /聞き取れませんでした/)
})

test('browser speech settles with interim text when no end event arrives', async () => {
  const partials: string[] = []
  const session = startBrowserSpeech('ja', (t) => partials.push(t), FAST, SilentRecognition)
  SilentRecognition.last.onstart?.()
  SilentRecognition.last.onresult?.({ results: [[{ transcript: '東京駅' }]] })
  SilentRecognition.last.onresult?.({ results: [[{ transcript: '東京駅まで' }], [{ transcript: '車で' }]] })
  assert.equal(await session.result, '東京駅まで車で')
  assert.deepEqual(partials, ['東京駅', '東京駅まで車で'])
  assert.equal(SilentRecognition.last.stopped, 1)
})

test('browser speech can be stopped manually and reports permission errors', async () => {
  const slow = { ...FAST, startMs: 5000, firstWordMs: 5000, silenceMs: 5000, totalMs: 5000 }
  const session = startBrowserSpeech('ja', undefined, slow, SilentRecognition)
  SilentRecognition.last.onresult?.({ results: [[{ transcript: '横浜駅' }]] })
  session.stop()
  assert.equal(await session.result, '横浜駅')

  const denied = startBrowserSpeech('ja', undefined, slow, SilentRecognition)
  SilentRecognition.last.onerror?.({ error: 'not-allowed' })
  await assert.rejects(denied.result, /許可されていません/)
})
