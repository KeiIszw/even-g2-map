/**
 * 設定正規化・既定値・プロファイルマージ（src/config.ts）の単体テスト。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createDefaultConfig,
  mergeConfig,
  nextTravelMode,
  normalizeChatEndpointUrl,
} from '../src/config.ts'

test('createDefaultConfig uses OSM map and Groq Whisper STT by default', () => {
  const cfg = createDefaultConfig({})
  assert.equal(cfg.mapProvider, 'osm')
  assert.equal(cfg.sttProvider, 'groq')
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
