/**
 * STT 実効プロバイダ解決（src/stt.ts）の単体テスト。
 *
 * `auto` の優先順位（Groq → Bridge → ブラウザ音声認識 → none）と、
 * 明示指定が自動選択より優先されることを検証する。ブラウザ音声認識の可否は引数で差し替える。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createDefaultConfig } from '../src/config.ts'
import { resolveEffectiveSttProvider, transcribePcm } from '../src/stt.ts'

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
