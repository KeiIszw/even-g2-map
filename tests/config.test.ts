/**
 * 設定正規化・既定値・プロファイルマージ（src/config.ts）の単体テスト。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CONFIG_STORAGE_KEY,
  createDefaultConfig,
  hydrateConfigFromEvenStorage,
  isBackendConfigured,
  mergeConfig,
  nextTravelMode,
  normalizeChatEndpointUrl,
  saveConfig,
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

/** window.localStorage へのアクセスが SecurityError になる WebView を再現する。 */
function withThrowingLocalStorage<T>(run: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      get localStorage(): never {
        throw new Error('SecurityError')
      },
    },
  })
  return run().finally(() => {
    if (original) Object.defineProperty(globalThis, 'window', original)
    else delete (globalThis as { window?: unknown }).window
  })
}

test('saveConfig / hydrateConfigFromEvenStorage work when window.localStorage throws', async () => {
  const store = new Map<string, string>()
  const evenStorage = {
    getLocalStorage: async (key: string) => store.get(key) ?? '',
    setLocalStorage: async (key: string, value: string) => {
      store.set(key, value)
      return true
    },
  }
  const cfg = createDefaultConfig({})
  cfg.groqApiKey = 'gsk_test'
  cfg.googleMapsApiKey = 'AIza_test'
  cfg.backends.xangi.endpointUrl = 'https://xangi.local/v1/chat/completions'
  cfg.backends.muse.endpointUrl = 'https://muse.local/v1/chat/completions'

  await withThrowingLocalStorage(async () => {
    await saveConfig(cfg, evenStorage)
    assert.ok(store.has(CONFIG_STORAGE_KEY))
    const restored = await hydrateConfigFromEvenStorage(evenStorage)
    assert.equal(restored.groqApiKey, 'gsk_test')
    assert.equal(restored.googleMapsApiKey, 'AIza_test')
    assert.equal(restored.backends.xangi.endpointUrl, 'https://xangi.local/v1/chat/completions')
    assert.equal(restored.backends.muse.endpointUrl, 'https://muse.local/v1/chat/completions')
  })
})

test('hydrateConfigFromEvenStorage falls back to defaults on empty or corrupt data', async () => {
  const corrupt = { getLocalStorage: async () => '{not json', setLocalStorage: async () => true }
  const restored = await hydrateConfigFromEvenStorage(corrupt)
  assert.equal(restored.mapProvider, 'osm')
})

test('avoidHighways / avoidTolls default to false and merge from saved values', () => {
  const cfg = createDefaultConfig({})
  assert.equal(cfg.avoidHighways, false)
  assert.equal(cfg.avoidTolls, false)

  const merged = mergeConfig({ avoidHighways: true, avoidTolls: true })
  assert.equal(merged.avoidHighways, true)
  assert.equal(merged.avoidTolls, true)

  // 保存値が欠落・不正な型のときは既定値（高速・有料あり）へ戻す
  const invalid = mergeConfig({ avoidHighways: 'yes', avoidTolls: 1 })
  assert.equal(invalid.avoidHighways, false)
  assert.equal(invalid.avoidTolls, false)
})
