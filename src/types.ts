/**
 * G2 Map Nav の共通型定義モジュール。
 *
 * 設定・地理座標・移動手段・ルート案内ステップ・AI 会話履歴など、
 * 全モジュール間で共有するデータ契約を定義する。副作用は持たない。
 */

/** 移動手段の種類。車・徒歩・自転車・公共交通機関をサポートする。 */
export type TravelMode = 'walking' | 'driving' | 'cycling' | 'transit'

/** 地図・ルート検索に使用するプロバイダ。既定は API キー不要の OpenStreetMap。 */
export type MapProvider = 'osm' | 'google'

/** AI 会話バックエンドのプロファイル識別子。 */
export type BackendPreset = 'xangi' | 'muse' | 'custom'

/**
 * 音声認識（STT）プロバイダ。既定は `auto`（設定済みの認証情報から自動選択）。
 * `auto` は Groq キー → Bridge URL → ブラウザ音声認識の順に使える手段を選ぶ。
 */
export type SttProvider = 'auto' | 'groq' | 'bridge' | 'browser'

/** 音声入力に使用するマイク種別。 */
export type MicSource = 'glasses' | 'phone'

/** 地図の向き。進行方向上向き（純正 Navigate 風）または北上固定。 */
export type MapOrientation = 'heading-up' | 'north-up'

/**
 * G2 側の表示画面モード。
 * `mode-select` は移動方法の選択リスト、`route-select` は候補ルートの文字一覧画面。
 */
export type ScreenMode = 'map' | 'talk' | 'mode-select' | 'route-select' | 'place-select' | 'settings'

/** 車ルートの道路種別オプション（高速道路・有料道路を避けるか）。 */
export interface RouteOptions {
  /** true なら高速道路を避ける（既定 false = 高速あり）。 */
  avoidHighways: boolean
  /** true なら有料道路を避ける（既定 false = 有料道路あり）。 */
  avoidTolls: boolean
}

/** 単一のバックエンド接続設定（OpenAI 互換 /v1/chat/completions 契約）。 */
export interface BackendProfile {
  /** チャット補完エンドポイント URL（例: https://.../v1/chat/completions）。 */
  endpointUrl: string
  /** Authorization: Bearer に渡すトークンまたは API キー。 */
  apiKey: string
  /** OpenAI 互換リクエストの model フィールド。空文字時は省略可。 */
  model: string
  /**
   * xangi-even-g2 bridge のように system ロールを読まず最終 user メッセージのみを見る
   * エンドポイント向けに、ナビ指示コンテキストを user 本文へ前置するかどうか。
   */
  inlineSystemContext: boolean
}

/** アプリ全体の設定値（localStorage および Even App localStorage へ永続化）。 */
export interface AppConfig {
  activeBackend: BackendPreset
  backends: Record<BackendPreset, BackendProfile>
  sttProvider: SttProvider
  groqApiKey: string
  groqSttModel: string
  sttLanguage: string
  bridgeSttUrl: string
  bridgeSttToken: string
  micSource: MicSource
  mapProvider: MapProvider
  googleMapsApiKey: string
  /** Google Maps 選択時に背景タイルにも Static Maps を使うか（false なら無料 OSM ダークタイルで節約）。 */
  useGoogleStaticMapTiles: boolean
  travelMode: TravelMode
  orientation: MapOrientation
  /** AI が目的地コマンドを返したときに自動でナビを開始するか。 */
  autoStartNavigationFromTalk: boolean
  /** 地図ズームレベル（13〜18）。 */
  zoom: number
  /** 車ルートで高速道路を避けるか（既定 false = 高速あり）。 */
  avoidHighways: boolean
  /** 車ルートで有料道路を避けるか（既定 false = 有料道路あり）。 */
  avoidTolls: boolean
  /** G2 の地図画面に目的地名を出すか（既定 false）。 */
  showDestinationName: boolean
}

/** 緯度・経度の基本座標。 */
export interface LatLng {
  lat: number
  lng: number
}

/** 現在地の位置・方位・速度情報。 */
export interface GeoFix extends LatLng {
  accuracy?: number
  /** 進行方向（北を 0 度として時計回り 0〜360）。未取得時は undefined。 */
  heading?: number
  /** 移動速度（m/s）。 */
  speed?: number
  timestamp: number
}

/** ジオコーディング / 場所検索の候補結果。 */
export interface PlaceResult {
  name: string
  address: string
  location: LatLng
  provider: MapProvider
}

/** 曲がり角の矢印種別。G2 HUD 上の矢印記号とアイコン描画に使う。 */
export type ManeuverType =
  | 'depart'
  | 'arrive'
  | 'straight'
  | 'slight-left'
  | 'left'
  | 'sharp-left'
  | 'slight-right'
  | 'right'
  | 'sharp-right'
  | 'uturn'
  | 'roundabout'
  | 'transit'

/** 公共交通機関ステップの補足情報（路線・乗降駅・時刻）。 */
export interface TransitDetails {
  lineName: string
  vehicleType?: string
  departureStop?: string
  arrivalStop?: string
  departureTime?: string
  stopCount?: number
}

/** ターンバイターン案内の 1 ステップ。 */
export interface RouteStep {
  instruction: string
  roadName?: string
  maneuver: ManeuverType
  distanceMeters: number
  durationSeconds: number
  startLocation: LatLng
  endLocation: LatLng
  /** このステップ区間に対応するポリライン点列（区間強調や公共交通破線描画に使用）。 */
  polyline?: LatLng[]
  transit?: TransitDetails
}

/** ルート検索結果の統合モデル（OSM・Google Maps 共通）。 */
export interface RoutePlan {
  provider: MapProvider
  mode: TravelMode
  origin: LatLng
  destination: PlaceResult
  distanceMeters: number
  durationSeconds: number
  /** ルート全体の座標列。 */
  polyline: LatLng[]
  steps: RouteStep[]
  /** OSM で公共交通機関を選択した場合などの補足注意文。 */
  notice?: string
  /** ルートの特徴を示す短い要約（主要道路名や Google の description）。 */
  summary?: string
  /** 高速道路を含むか（プロバイダが判定できた場合のみ）。 */
  hasHighway?: boolean
  /** 有料道路を含むか（プロバイダが判定できた場合のみ）。 */
  hasToll?: boolean
}

/** 現在地に対するルート進行状態。 */
export interface NavProgress {
  currentStepIndex: number
  distanceToNextManeuverMeters: number
  remainingDistanceMeters: number
  remainingDurationSeconds: number
  /** ルート線から大きく外れているか（リルート目安）。 */
  offRoute: boolean
  arrived: boolean
}

/** AI とのトーク履歴の 1 メッセージ。 */
export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  timestamp: number
  /** AI が抽出したナビ指示（存在する場合）。 */
  navIntent?: NavIntent
}

/** 音声・AI 応答から抽出されるナビゲーション操作コマンド。 */
export interface NavIntent {
  action: 'navigate' | 'change_mode' | 'stop'
  destination?: string
  mode?: TravelMode
  /** 「高速なしで」等の指定。true=避ける / false=使う / 未指定=設定を変えない。 */
  avoidHighways?: boolean
  /** 「有料道路を使わずに」等の指定。true=避ける / false=使う / 未指定=設定を変えない。 */
  avoidTolls?: boolean
}
