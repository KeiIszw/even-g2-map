/**
 * Google Maps Platform（Places API New + Routes API v2）向け場所検索＆ルート案内クライアント。
 *
 * 2026-12-20 実測で `routes.googleapis.com/directions/v2:computeRoutes` と
 * `places.googleapis.com/v1/places:searchText` の両方がブラウザ Origin に対する CORS
 * プリフライト（`content-type,x-goog-api-key,x-goog-fieldmask`）を許可することを確認済み。
 * そのため中継サーバーなしで Even App WebView から直接車・徒歩・自転車・公共交通機関の
 * ルート案内と場所検索を行える。
 *
 * 副作用: Google Maps API へ HTTPS POST を送信する（ユーザー自身の API キーを使用）。
 */
import { decodePolyline } from './geo.ts'
import type {
  LatLng,
  ManeuverType,
  PlaceResult,
  RouteOptions,
  RoutePlan,
  RouteStep,
  TransitDetails,
  TravelMode,
} from './types.ts'

const GOOGLE_PLACES_TEXT_SEARCH_URL = 'https://places.googleapis.com/v1/places:searchText'
const GOOGLE_ROUTES_COMPUTE_URL = 'https://routes.googleapis.com/directions/v2:computeRoutes'

/** TravelMode を Google Routes API v2 の travelMode 列挙子へ対応付ける。 */
function toGoogleTravelMode(mode: TravelMode): 'WALK' | 'DRIVE' | 'BICYCLE' | 'TRANSIT' {
  switch (mode) {
    case 'driving':
      return 'DRIVE'
    case 'cycling':
      return 'BICYCLE'
    case 'transit':
      return 'TRANSIT'
    case 'walking':
    default:
      return 'WALK'
  }
}

/**
 * Google Places API (New) で施設・駅・住所を検索する。
 *
 * @param query 検索語
 * @param near 現在地（半径 15km の locationBias を付与）
 * @param apiKey Google Maps API キー
 * @param fetchImpl テスト差し替え用 fetch
 * @returns 候補地点一覧
 */
export async function searchPlacesGoogle(
  query: string,
  near: LatLng | null,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<PlaceResult[]> {
  const key = apiKey.trim()
  if (!key) {
    throw new Error('Google Maps API キーが未設定です。')
  }

  const body: Record<string, unknown> = {
    textQuery: query.trim(),
    languageCode: 'ja',
    maxResultCount: 5,
  }
  if (near) {
    body.locationBias = {
      circle: {
        center: { latitude: near.lat, longitude: near.lng },
        radius: 15_000,
      },
    }
  }

  const res = await fetchImpl(GOOGLE_PLACES_TEXT_SEARCH_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': key,
      'X-Goog-FieldMask': 'places.displayName,places.formattedAddress,places.location',
    },
    body: JSON.stringify(body),
  })

  if (!res.ok) {
    const detail = await res.text().catch(() => res.statusText)
    throw new Error(`Google Places エラー (HTTP ${res.status}): ${detail.slice(0, 140)}`)
  }

  const data = (await res.json()) as {
    places?: Array<{
      displayName?: { text?: string }
      formattedAddress?: string
      location?: { latitude?: number; longitude?: number }
    }>
  }

  return (data.places ?? [])
    .map((p): PlaceResult | null => {
      const lat = p.location?.latitude
      const lng = p.location?.longitude
      if (typeof lat !== 'number' || typeof lng !== 'number') return null
      return {
        name: p.displayName?.text?.trim() || query.trim(),
        address: p.formattedAddress?.trim() || '',
        location: { lat, lng },
        provider: 'google',
      }
    })
    .filter((v): v is PlaceResult => v !== null)
}

/**
 * Google Routes API v2 で候補ルート（車・徒歩・自転車・公共交通機関）を検索する。
 *
 * 代替ルート（`computeAlternativeRoutes`）を要求し、車モードのときだけ高速・有料の
 * 回避指定（`routeModifiers`）を付ける。他モードでは API が拒否するため送らない。
 *
 * @param origin 出発地座標
 * @param destination 目的地
 * @param mode 移動手段
 * @param options 高速・有料道路の回避指定（車モードのみ有効）
 * @param apiKey Google Maps API キー
 * @param fetchImpl テスト差し替え用 fetch
 * @returns 候補ルート（先頭が推奨ルート）
 */
export async function computeRoutesGoogle(
  origin: LatLng,
  destination: PlaceResult,
  mode: TravelMode,
  options: RouteOptions,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RoutePlan[]> {
  const key = apiKey.trim()
  if (!key) {
    throw new Error('Google Maps API キーが未設定です。')
  }

  const googleMode = toGoogleTravelMode(mode)
  const body: Record<string, unknown> = {
    origin: {
      location: { latLng: { latitude: origin.lat, longitude: origin.lng } },
    },
    destination: {
      location: {
        latLng: {
          latitude: destination.location.lat,
          longitude: destination.location.lng,
        },
      },
    },
    travelMode: googleMode,
    languageCode: 'ja',
    units: 'METRIC',
    computeAlternativeRoutes: true,
    // 既定の概略線は実際の道路からずれ、ルート上でも逸脱と誤判定し得るため、詳細な線を求める
    polylineQuality: 'HIGH_QUALITY',
  }

  // DRIVE 時は交通状況を考慮したルーティングを有効化（TRANSIT/WALK/BICYCLE では指定不可）。
  // routeModifiers の回避指定も DRIVE 系のみ有効なため同じ条件で付ける。
  if (googleMode === 'DRIVE') {
    body.routingPreference = 'TRAFFIC_AWARE'
    body.routeModifiers = {
      avoidHighways: options.avoidHighways,
      avoidTolls: options.avoidTolls,
    }
  }

  const fieldMask = [
    'routes.distanceMeters',
    'routes.duration',
    'routes.polyline.encodedPolyline',
    'routes.legs.steps.distanceMeters',
    'routes.legs.steps.staticDuration',
    'routes.legs.steps.navigationInstruction',
    'routes.legs.steps.startLocation',
    'routes.legs.steps.endLocation',
    'routes.legs.steps.polyline.encodedPolyline',
    'routes.legs.steps.transitDetails',
    'routes.description',
    'routes.travelAdvisory.tollInfo',
  ].join(',')

  const res = await fetchImpl(GOOGLE_ROUTES_COMPUTE_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': key,
      'X-Goog-FieldMask': fieldMask,
    },
    body: JSON.stringify(body),
  })

  if (!res.ok) {
    const detail = await res.text().catch(() => res.statusText)
    throw new Error(`Google Routes エラー (HTTP ${res.status}): ${detail.slice(0, 140)}`)
  }

  const data = (await res.json()) as GoogleRoutesResponse
  return parseGoogleRoutesResponseList(data, origin, destination, mode)
}

/** 先頭（推奨）ルート 1 件だけを返す互換ラッパー。回避オプションは指定なし。 */
export async function computeRouteGoogle(
  origin: LatLng,
  destination: PlaceResult,
  mode: TravelMode,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RoutePlan> {
  const plans = await computeRoutesGoogle(
    origin,
    destination,
    mode,
    { avoidHighways: false, avoidTolls: false },
    apiKey,
    fetchImpl,
  )
  return plans[0]!
}

/**
 * Google Routes API v2 の JSON レスポンスを `RoutePlan` へ変換する。
 * 単体テストから直接検証できるよう公開している。
 */
export function parseGoogleRoutesResponse(
  response: GoogleRoutesResponse,
  origin: LatLng,
  destination: PlaceResult,
  mode: TravelMode,
): RoutePlan {
  const plans = parseGoogleRoutesResponseList(response, origin, destination, mode)
  if (plans.length === 0) {
    throw new Error('Google Maps でルートが見つかりませんでした。')
  }
  return plans[0]!
}

/** `response.routes` 全件を `RoutePlan[]` へ変換する（0 件なら空配列）。 */
export function parseGoogleRoutesResponseList(
  response: GoogleRoutesResponse,
  origin: LatLng,
  destination: PlaceResult,
  mode: TravelMode,
): RoutePlan[] {
  return (response.routes ?? []).map((route) => convertGoogleRoute(route, origin, destination, mode))
}

/**
 * ルート名か案内文に高速道路の名前が出てくるかを返す。
 * Routes API は高速道路の有無を返さないため、見つかった時だけ「あり」と判断し、
 * 見つからない時は「なし」と断定しない。一致例: `首都高速都心環状線` / `東名高速道路` / `圏央自動車道`
 */
function mentionsHighway(route: NonNullable<GoogleRoutesResponse['routes']>[number]): boolean {
  const instructions =
    route.legs?.flatMap((leg) => leg.steps ?? []).map((s) => s.navigationInstruction?.instructions) ?? []
  return [route.description, ...instructions].some((text) => /高速|自動車道|首都高/.test(text ?? ''))
}

/** Google の 1 ルートを `RoutePlan` へ変換する。 */
function convertGoogleRoute(
  route: NonNullable<GoogleRoutesResponse['routes']>[number],
  origin: LatLng,
  destination: PlaceResult,
  mode: TravelMode,
): RoutePlan {

  const polyline = route.polyline?.encodedPolyline
    ? decodePolyline(route.polyline.encodedPolyline)
    : [origin, destination.location]

  const rawSteps = route.legs?.flatMap((leg) => leg.steps ?? []) ?? []
  const steps: RouteStep[] = rawSteps.map((step) => {
    const startLocation = toLatLng(step.startLocation?.latLng) ?? origin
    const endLocation = toLatLng(step.endLocation?.latLng) ?? destination.location
    const stepPolyline = step.polyline?.encodedPolyline
      ? decodePolyline(step.polyline.encodedPolyline)
      : undefined

    const transit = extractTransitDetails(step.transitDetails)
    const maneuver = transit
      ? 'transit'
      : mapGoogleManeuver(step.navigationInstruction?.maneuver)
    const baseInstruction = step.navigationInstruction?.instructions?.trim()
    const instruction = transit
      ? formatTransitInstruction(transit, baseInstruction)
      : baseInstruction || 'ルートに沿って進む'

    return {
      instruction,
      maneuver,
      distanceMeters: Math.round(step.distanceMeters ?? 0),
      durationSeconds: parseDurationSeconds(step.staticDuration),
      startLocation,
      endLocation,
      polyline: stepPolyline,
      transit,
    }
  })

  return {
    provider: 'google',
    mode,
    origin,
    destination,
    distanceMeters: Math.round(route.distanceMeters ?? 0),
    durationSeconds: parseDurationSeconds(route.duration),
    polyline,
    steps,
    summary: route.description?.trim() || undefined,
    hasHighway: mentionsHighway(route) ? true : undefined,
    // 料金情報が返ったルートだけ有料と断定できる。返らない場合は不明（undefined）のままにする。
    hasToll: (route.travelAdvisory?.tollInfo?.estimatedPrice?.length ?? 0) > 0 ? true : undefined,
  }
}

/** Google Static Maps のダーク＆ラベル非表示 URL を生成する（背景地図タイル用）。 */
export function buildGoogleStaticMapUrl(
  center: LatLng,
  zoom: number,
  sizePx: number,
  apiKey: string,
): string {
  const styles = [
    'element:geometry|color:0x000000',
    'element:labels|visibility:off',
    'feature:road|element:geometry.fill|color:0x555555',
    'feature:road.arterial|element:geometry.fill|color:0x777777',
    'feature:road.highway|element:geometry.fill|color:0x999999',
    'feature:water|element:geometry|color:0x181818',
    'feature:transit.line|element:geometry|color:0x666666',
  ]
  const params = new URLSearchParams({
    center: `${center.lat.toFixed(6)},${center.lng.toFixed(6)}`,
    zoom: String(zoom),
    size: `${sizePx}x${sizePx}`,
    scale: '1',
    format: 'png',
    key: apiKey.trim(),
  })
  const styleQuery = styles.map((s) => `style=${encodeURIComponent(s)}`).join('&')
  return `https://maps.googleapis.com/maps/api/staticmap?${params.toString()}&${styleQuery}`
}

/** Protobuf Duration 文字列（例: `"842s"`）を秒数に変換する。 */
function parseDurationSeconds(value?: string): number {
  if (!value) return 0
  const m = value.match(/^([\d.]+)s$/)
  return m ? Math.round(Number(m[1])) : 0
}

function toLatLng(raw?: { latitude?: number; longitude?: number }): LatLng | null {
  if (typeof raw?.latitude === 'number' && typeof raw?.longitude === 'number') {
    return { lat: raw.latitude, lng: raw.longitude }
  }
  return null
}

function extractTransitDetails(raw?: GoogleTransitDetails): TransitDetails | undefined {
  if (!raw) return undefined
  const lineName =
    raw.transitLine?.nameShort ||
    raw.transitLine?.name ||
    raw.headsign ||
    '公共交通'
  return {
    lineName,
    vehicleType: raw.transitLine?.vehicle?.type,
    departureStop: raw.stopDetails?.departureStop?.name,
    arrivalStop: raw.stopDetails?.arrivalStop?.name,
    departureTime: raw.localizedValues?.departureTime?.time?.text,
    stopCount: raw.stopCount,
  }
}

function formatTransitInstruction(transit: TransitDetails, fallback?: string): string {
  const from = transit.departureStop ?? ''
  const to = transit.arrivalStop ?? ''
  const time = transit.departureTime ? `${transit.departureTime}発 ` : ''
  if (from && to) {
    return `${time}${transit.lineName} (${from}→${to})`
  }
  return fallback || `${time}${transit.lineName}に乗車`
}

function mapGoogleManeuver(raw?: string): ManeuverType {
  switch (raw) {
    case 'DEPART':
      return 'depart'
    case 'TURN_LEFT':
      return 'left'
    case 'TURN_SLIGHT_LEFT':
    case 'RAMP_LEFT':
    case 'FORK_LEFT':
      return 'slight-left'
    case 'TURN_SHARP_LEFT':
      return 'sharp-left'
    case 'TURN_RIGHT':
      return 'right'
    case 'TURN_SLIGHT_RIGHT':
    case 'RAMP_RIGHT':
    case 'FORK_RIGHT':
      return 'slight-right'
    case 'TURN_SHARP_RIGHT':
      return 'sharp-right'
    case 'UTURN_LEFT':
    case 'UTURN_RIGHT':
      return 'uturn'
    case 'ROUNDABOUT_LEFT':
    case 'ROUNDABOUT_RIGHT':
      return 'roundabout'
    default:
      return 'straight'
  }
}

// ---- Google Routes API v2 レスポンス型定義 -----------------------------------

interface GoogleTransitDetails {
  headsign?: string
  stopCount?: number
  transitLine?: {
    name?: string
    nameShort?: string
    vehicle?: { type?: string }
  }
  stopDetails?: {
    departureStop?: { name?: string }
    arrivalStop?: { name?: string }
  }
  localizedValues?: {
    departureTime?: { time?: { text?: string } }
  }
}

export interface GoogleRoutesResponse {
  routes?: Array<{
    distanceMeters?: number
    duration?: string
    description?: string
    travelAdvisory?: { tollInfo?: { estimatedPrice?: unknown[] } }
    polyline?: { encodedPolyline?: string }
    legs?: Array<{
      steps?: Array<{
        distanceMeters?: number
        staticDuration?: string
        navigationInstruction?: {
          maneuver?: string
          instructions?: string
        }
        startLocation?: { latLng?: { latitude?: number; longitude?: number } }
        endLocation?: { latLng?: { latitude?: number; longitude?: number } }
        polyline?: { encodedPolyline?: string }
        transitDetails?: GoogleTransitDetails
      }>
    }>
  }>
}
