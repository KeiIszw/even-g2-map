/**
 * アプリ設定の永続化・既定値・Even App Storage 同期モジュール。
 *
 * Companion UI と G2 実行本体の両方から参照され、バックエンド接続先（xangi / Muse / カスタム）、
 * Groq STT、地図 API（OpenStreetMap 既定 / Google Maps 切替）、移動手段を管理する。
 *
 * 副作用: window.localStorage および Even App Bridge の localStorage への読み書きを行う。
 */
import type {
  AppConfig,
  BackendPreset,
  BackendProfile,
  MapOrientation,
  MapProvider,
  MicSource,
  SttProvider,
  TravelMode,
} from './types.ts'

/** 設定保存キー。スキーマ変更時はバージョンサフィックスを上げる。 */
export const CONFIG_STORAGE_KEY = 'even-g2-map-config-v1'

/** 地図ズームの下限・上限（G2 288x288 画面で道路網が視認しやすい実用範囲）。 */
export const MIN_MAP_ZOOM = 13
export const MAX_MAP_ZOOM = 18
export const DEFAULT_MAP_ZOOM = 16

/** Even App Bridge のうち永続ストレージ読み書きに必要な最小インターフェース。 */
export interface EvenStorageLike {
  getLocalStorage(key: string): Promise<string>
  setLocalStorage(key: string, value: string): Promise<boolean>
}

/** Vite のビルド時環境変数（pack:configured 用）を安全に読むための型。 */
interface BuildEnvOverrides {
  VITE_XANGI_CHAT_URL?: string
  VITE_XANGI_TOKEN?: string
  VITE_MUSE_CHAT_URL?: string
  VITE_MUSE_TOKEN?: string
  VITE_MUSE_MODEL?: string
  VITE_GROQ_API_KEY?: string
  VITE_GOOGLE_MAPS_API_KEY?: string
  VITE_BRIDGE_STT_URL?: string
  VITE_BRIDGE_STT_TOKEN?: string
}

/** ビルド時注入環境変数を取得する（Node テスト実行時は空オブジェクトを返す）。 */
function readBuildEnv(): BuildEnvOverrides {
  const meta = import.meta as unknown as { env?: BuildEnvOverrides }
  return meta.env ?? {}
}

/**
 * 既定のアプリ設定を生成する。
 *
 * - 地図 API は API キー不要で即動作する OpenStreetMap を既定とする。
 * - STT は `auto`（Groq キー → Bridge URL → ブラウザ音声認識の順に自動選択）を既定とする。
 * - AI バックエンドが未設定でもナビ専用ローカルモードで動くため、URL・キーは空のままでよい。
 * - xangi は最終 user メッセージのみ読む bridge 仕様に合わせて `inlineSystemContext: true` とする。
 *
 * @param envOverrides テストやビルド時注入の環境変数上書き
 * @returns 初期設定オブジェクト
 */
export function createDefaultConfig(envOverrides: BuildEnvOverrides = readBuildEnv()): AppConfig {
  return {
    activeBackend: 'xangi',
    backends: {
      xangi: {
        endpointUrl: (envOverrides.VITE_XANGI_CHAT_URL ?? '').trim(),
        apiKey: (envOverrides.VITE_XANGI_TOKEN ?? '').trim(),
        model: 'xangi',
        inlineSystemContext: true,
      },
      muse: {
        endpointUrl: (envOverrides.VITE_MUSE_CHAT_URL ?? '').trim(),
        apiKey: (envOverrides.VITE_MUSE_TOKEN ?? '').trim(),
        model: (envOverrides.VITE_MUSE_MODEL ?? 'muse').trim(),
        inlineSystemContext: false,
      },
      custom: {
        endpointUrl: DEFAULT_GROQ_CHAT_URL,
        apiKey: (envOverrides.VITE_GROQ_API_KEY ?? '').trim(),
        model: 'llama-3.3-70b-versatile',
        inlineSystemContext: false,
      },
    },
    sttProvider: 'auto',
    groqApiKey: (envOverrides.VITE_GROQ_API_KEY ?? '').trim(),
    groqSttModel: 'whisper-large-v3-turbo',
    sttLanguage: 'ja',
    bridgeSttUrl: (envOverrides.VITE_BRIDGE_STT_URL ?? '').trim(),
    bridgeSttToken: (envOverrides.VITE_BRIDGE_STT_TOKEN ?? '').trim(),
    micSource: 'glasses',
    mapProvider: 'osm',
    googleMapsApiKey: (envOverrides.VITE_GOOGLE_MAPS_API_KEY ?? '').trim(),
    useGoogleStaticMapTiles: false,
    travelMode: 'walking',
    orientation: 'heading-up',
    autoStartNavigationFromTalk: true,
    zoom: DEFAULT_MAP_ZOOM,
    avoidHighways: false,
    avoidTolls: false,
    showDestinationName: false,
  }
}

/**
 * ユーザーが入力したチャットエンドポイント URL を正規化する。
 *
 * xangi bridge のベース URL（例: `https://host/api/devices/xangi-even-g2`）だけ貼られた場合でも
 * OpenAI 互換の `/v1/chat/completions` を自動補完する。既に `/chat/completions` や
 * `/responses` で終わる URL はそのまま維持する。
 *
 * @param raw ユーザー入力の URL 文字列
 * @returns 正規化済みエンドポイント URL（空入力時は空文字）
 */
export function normalizeChatEndpointUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  if (/\/(chat\/completions|responses)$/i.test(trimmed)) {
    return trimmed
  }
  if (/\/v1$/i.test(trimmed)) {
    return `${trimmed}/chat/completions`
  }
  return `${trimmed}/v1/chat/completions`
}

/**
 * 任意の JSON パース結果を検証しつつ既定値とマージして安全な `AppConfig` を返す。
 *
 * @param raw 永続ストレージから読んだ未知オブジェクト
 * @param base 既定設定（省略時は `createDefaultConfig()`）
 * @returns 欠損や不正値を補完済みの設定
 */
export function mergeConfig(raw: unknown, base: AppConfig = createDefaultConfig()): AppConfig {
  if (!raw || typeof raw !== 'object') return base
  const obj = raw as Record<string, unknown>

  const mergeProfile = (key: BackendPreset): BackendProfile => {
    const fallback = base.backends[key]
    const rawBackends = obj.backends as Record<string, unknown> | undefined
    const p = (rawBackends?.[key] ?? {}) as Record<string, unknown>
    return {
      endpointUrl: typeof p.endpointUrl === 'string' ? p.endpointUrl.trim() : fallback.endpointUrl,
      apiKey: typeof p.apiKey === 'string' ? p.apiKey.trim() : fallback.apiKey,
      model: typeof p.model === 'string' ? p.model.trim() : fallback.model,
      inlineSystemContext:
        typeof p.inlineSystemContext === 'boolean'
          ? p.inlineSystemContext
          : fallback.inlineSystemContext,
    }
  }

  const activeBackend = pickEnum<BackendPreset>(
    obj.activeBackend,
    ['xangi', 'muse', 'custom'],
    base.activeBackend,
  )
  const sttProvider = pickEnum<SttProvider>(
    obj.sttProvider,
    ['auto', 'groq', 'bridge', 'browser'],
    base.sttProvider,
  )
  const micSource = pickEnum<MicSource>(obj.micSource, ['glasses', 'phone'], base.micSource)
  const mapProvider = pickEnum<MapProvider>(obj.mapProvider, ['osm', 'google'], base.mapProvider)
  const travelMode = pickEnum<TravelMode>(
    obj.travelMode,
    ['walking', 'driving', 'cycling', 'transit'],
    base.travelMode,
  )
  const orientation = pickEnum<MapOrientation>(
    obj.orientation,
    ['heading-up', 'north-up'],
    base.orientation,
  )

  const zoomRaw = typeof obj.zoom === 'number' && Number.isFinite(obj.zoom) ? obj.zoom : base.zoom
  const zoom = Math.max(MIN_MAP_ZOOM, Math.min(MAX_MAP_ZOOM, Math.round(zoomRaw)))

  return {
    activeBackend,
    backends: {
      xangi: mergeProfile('xangi'),
      muse: mergeProfile('muse'),
      custom: mergeProfile('custom'),
    },
    sttProvider,
    groqApiKey: typeof obj.groqApiKey === 'string' ? obj.groqApiKey.trim() : base.groqApiKey,
    groqSttModel:
      typeof obj.groqSttModel === 'string' && obj.groqSttModel.trim()
        ? obj.groqSttModel.trim()
        : base.groqSttModel,
    sttLanguage:
      typeof obj.sttLanguage === 'string' && obj.sttLanguage.trim()
        ? obj.sttLanguage.trim()
        : base.sttLanguage,
    bridgeSttUrl: typeof obj.bridgeSttUrl === 'string' ? obj.bridgeSttUrl.trim() : base.bridgeSttUrl,
    bridgeSttToken:
      typeof obj.bridgeSttToken === 'string' ? obj.bridgeSttToken.trim() : base.bridgeSttToken,
    micSource,
    mapProvider,
    googleMapsApiKey:
      typeof obj.googleMapsApiKey === 'string' ? obj.googleMapsApiKey.trim() : base.googleMapsApiKey,
    useGoogleStaticMapTiles:
      typeof obj.useGoogleStaticMapTiles === 'boolean'
        ? obj.useGoogleStaticMapTiles
        : base.useGoogleStaticMapTiles,
    travelMode,
    orientation,
    autoStartNavigationFromTalk:
      typeof obj.autoStartNavigationFromTalk === 'boolean'
        ? obj.autoStartNavigationFromTalk
        : base.autoStartNavigationFromTalk,
    zoom,
    avoidHighways:
      typeof obj.avoidHighways === 'boolean' ? obj.avoidHighways : base.avoidHighways,
    avoidTolls: typeof obj.avoidTolls === 'boolean' ? obj.avoidTolls : base.avoidTolls,
    showDestinationName:
      typeof obj.showDestinationName === 'boolean'
        ? obj.showDestinationName
        : base.showDestinationName,
  }
}

/** 許可された列挙値リストに含まれる場合のみ採用し、それ以外は既定値を返す。 */
function pickEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback
}

/**
 * `window.localStorage` を安全に取得する。
 *
 * 一部の WebView ではプロパティ参照だけで SecurityError が投げられるため、
 * 参照自体を try / catch で保護し、使えない場合は null を返す。
 */
function getSafeLocalStorage(): Storage | null {
  try {
    if (typeof window === 'undefined') return null
    return window.localStorage ?? null
  } catch {
    return null
  }
}

/** ブラウザ localStorage から設定を読み込む（ストレージ不可・破損時は既定値）。 */
export function loadConfig(): AppConfig {
  const base = createDefaultConfig()
  try {
    const storage = getSafeLocalStorage()
    if (!storage) return base
    const raw = storage.getItem(CONFIG_STORAGE_KEY)
    if (!raw) return base
    return mergeConfig(JSON.parse(raw), base)
  } catch {
    return base
  }
}

/**
 * ブラウザ localStorage および任意で Even App Storage へ設定を保存する。
 *
 * why: WebView の localStorage は容量・セキュリティ制約で例外になり得る。
 * そこで失敗しても Even App Storage への保存を必ず実行し、例外は投げない。
 */
export async function saveConfig(
  config: AppConfig,
  evenStorage?: EvenStorageLike | null,
): Promise<void> {
  const serialized = JSON.stringify(config)
  try {
    getSafeLocalStorage()?.setItem(CONFIG_STORAGE_KEY, serialized)
  } catch (error) {
    console.warn('window.localStorage への設定保存に失敗しました', error)
  }
  if (evenStorage) {
    try {
      await evenStorage.setLocalStorage(CONFIG_STORAGE_KEY, serialized)
    } catch (error) {
      console.warn('Even App Storage への設定保存に失敗しました', error)
    }
  }
}

/**
 * 起動時に Even App 永続ストレージから設定を復元する。
 *
 * why: window.localStorage が無効な WebView でも設定を失わないよう、取得した raw を
 * 直接マージして返す（localStorage への書き戻しは補助。失敗しても無視）。
 * raw が空・JSON 破損の場合は `loadConfig()` にフォールバックする。
 */
export async function hydrateConfigFromEvenStorage(
  evenStorage: EvenStorageLike,
): Promise<AppConfig> {
  try {
    const raw = await evenStorage.getLocalStorage(CONFIG_STORAGE_KEY)
    if (typeof raw === 'string' && raw.trim()) {
      const restored = mergeConfig(JSON.parse(raw), createDefaultConfig())
      try {
        getSafeLocalStorage()?.setItem(CONFIG_STORAGE_KEY, raw)
      } catch {
        // localStorage 不可でも restored を返すので無視してよい
      }
      return restored
    }
  } catch (error) {
    console.warn('Even App Storage からの設定復元に失敗しました', error)
  }
  return loadConfig()
}

/** 現在アクティブな AI バックエンド設定を返す。 */
export function getActiveBackendProfile(config: AppConfig): BackendProfile {
  return config.backends[config.activeBackend]
}

/** `custom` プロファイルの既定 URL（Groq の OpenAI 互換エンドポイント）。 */
export const DEFAULT_GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions'

/**
 * アクティブな AI バックエンドが実際に使える状態かを判定する。
 *
 * - `endpointUrl` が空なら未設定。
 * - `custom` が既定の Groq URL のままで `apiKey` が空なら、認証できず必ず 401 になるため未設定扱い。
 *   （xangi / Muse は Tailscale 内など無認証運用があり得るので、URL さえあれば設定済みとみなす）
 *
 * 未設定のときアプリは赤エラーにせず、ナビ専用のローカルモードで動作する。
 *
 * @param config アプリ設定
 * @returns 設定済みなら true
 */
export function isBackendConfigured(config: AppConfig): boolean {
  const profile = getActiveBackendProfile(config)
  const url = profile.endpointUrl.trim()
  if (!url) return false
  if (
    config.activeBackend === 'custom' &&
    normalizeChatEndpointUrl(url) === DEFAULT_GROQ_CHAT_URL &&
    !profile.apiKey.trim()
  ) {
    return false
  }
  return true
}

/** バックエンド種別の日本語表示名。 */
export function backendLabel(preset: BackendPreset): string {
  switch (preset) {
    case 'xangi':
      return 'xangi'
    case 'muse':
      return 'Muse'
    case 'custom':
      return 'Custom'
  }
}

/** 移動手段の日本語短縮ラベル（G2 HUD ヘッダー用）。 */
export function travelModeLabel(mode: TravelMode): string {
  switch (mode) {
    case 'walking':
      return '徒歩'
    case 'driving':
      return '車'
    case 'cycling':
      return '自転車'
    case 'transit':
      return '公共交通'
  }
}

/** 移動手段を順に切り替える（ダブルタップ操作用）。 */
export function nextTravelMode(mode: TravelMode): TravelMode {
  const order: TravelMode[] = ['walking', 'driving', 'cycling', 'transit']
  const idx = order.indexOf(mode)
  return order[(idx + 1) % order.length]
}
