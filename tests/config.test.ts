/**
 * 設定正規化・既定値・プロファイルマージ（src/config.ts）の単体テスト。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createDefaultConfig,
  isBackendConfigured,
  mergeConfig,
  nextTravelMode,
  normalizeChatEndpointUrl,
} from '../src/config.ts'

test('createDefaultConfig uses OSM map and auto STT by default', () => {
  const cfg = createDefaultConfig({})
  assert.equal(cfg.mapProvider, 'osm')
  assert.equal(cfg.sttProvider, 'auto')
  assert.equal(cfg.groqSttModel, 'whisper-large-v3-turbo')
  assert.equal(cfg.backends.xangi.inlineSystemContext, true)
  assert.equal(cfg.backends.muse.inlineSystemContext, false)
})

test('normalizeChatEndpointUrl appends /v1/chat/completions when only base URL is supplied', () => {
  assert.equal(
    normalizeChatEndpointUrl('https://host.ts.net/api/devices/xangi-even-g2/'),
    'https://host.ts.net/api/devices/xangi-even-g2/v1/chat/completions',
  )
  assert.equal(
    normalizeChatEndpointUrl('https://api.example.com/v1'),
    'https://api.example.com/v1/chat/completions',
  )
  assert.equal(
    normalizeChatEndpointUrl('https://api.example.com/v1/chat/completions'),
    'https://api.example.com/v1/chat/completions',
  )
})

test('mergeConfig clamps zoom and sanitizes unknown enum values', () => {
  const merged = mergeConfig({
    mapProvider: 'invalid',
    zoom: 99,
    activeBackend: 'muse',
    backends: {
      muse: { endpointUrl: 'https://muse.local/v1/chat/completions', apiKey: 'k' },
    },
  })
  assert.equal(merged.mapProvider, 'osm')
  assert.equal(merged.zoom, 18)
  assert.equal(merged.activeBackend, 'muse')
  assert.equal(merged.backends.muse.endpointUrl, 'https://muse.local/v1/chat/completions')
})

test('nextTravelMode cycles walking -> driving -> cycling -> transit -> walking', () => {
  assert.equal(nextTravelMode('walking'), 'driving')
  assert.equal(nextTravelMode('driving'), 'cycling')
  assert.equal(nextTravelMode('cycling'), 'transit')
  assert.equal(nextTravelMode('transit'), 'walking')
})

test('mergeConfig accepts all SttProvider values and falls back to auto for unknown', () => {
  for (const value of ['auto', 'groq', 'bridge', 'browser'] as const) {
    assert.equal(mergeConfig({ sttProvider: value }).sttProvider, value)
  }
  assert.equal(mergeConfig({ sttProvider: 'whisper' }).sttProvider, 'auto')
})

test('isBackendConfigured is false by default and for keyless default Groq custom', () => {
  const cfg = createDefaultConfig({})
  assert.equal(isBackendConfigured(cfg), false)

  const customNoKey = { ...cfg, activeBackend: 'custom' as const }
  assert.equal(isBackendConfigured(customNoKey), false)

  const customWithKey = createDefaultConfig({ VITE_GROQ_API_KEY: 'gsk_x' })
  assert.equal(isBackendConfigured({ ...customWithKey, activeBackend: 'custom' }), true)
})

test('isBackendConfigured is true for xangi / Muse once a URL is set', () => {
  const cfg = createDefaultConfig({ VITE_XANGI_CHAT_URL: 'https://host/v1/chat/completions' })
  assert.equal(isBackendConfigured(cfg), true)
  assert.equal(isBackendConfigured({ ...cfg, activeBackend: 'muse' }), false)
})
