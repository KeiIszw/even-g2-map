/**
 * OpenStreetMap（既定プロバイダ・API キー不要）向け場所検索＆ルート案内クライアント。
 *
 * - 場所検索: Photon API（現在地バイアス対応・CORS `*`）を優先し、失敗・0 件時は
 *   Nominatim へフォールバックする。
 * - ルート検索: `routing.openstreetmap.de` のモード別 OSRM エンドポイント
 *   （`routed-car` / `routed-foot` / `routed-bike`）を使用する。障害時は
 *   `router.project-osrm.org` へフォールバックする。
 * - 公共交通機関（transit）: OSM 公開サーバーには時刻表乗換 API が存在しないため、
 *   徒歩ルートを代替案内しつつ Google Maps API 切替を促す注意文を返す。
 *
 * 副作用: 上記公開 HTTP API へ GET リクエストを送る。
 */
import type { LatLng, ManeuverType, PlaceResult, RoutePlan, RouteStep, TravelMode } from './types.ts'

/** モード別の OSM 公式系 OSRM ベース URL。 */
const OSRM_DE_ENDPOINTS: Record<'driving' | 'walking' | 'cycling', string> = {
  driving: 'https://routing.openstreetmap.de/routed-car/route/v1/driving',
  walking: 'https://routing.openstreetmap.de/routed-foot/route/v1/foot',
  cycling: 'https://routing.openstreetmap.de/routed-bike/route/v1/bike',
}

/**
 * OpenStreetMap 系 API（Photon -> Nominatim）で場所・住所を検索する。
 *
 * @param query 検索クエリ（駅名・施設名・住所）
 * @param near 現在地（周辺優先バイアスに使用、省略可）
 * @param fetchImpl テスト差し替え用 fetch
 * @returns 候補地点一覧（最大 5 件）
 */
export async function searchPlacesOsm(
  query: string,
  near: LatLng | null,
  fetchImpl: typeof fetch = fetch,
): Promise<PlaceResult[]> {
  const trimmed = query.trim()
  if (!trimmed) return []

  // 1. Photon API（現在地バイアスが効き、日本語クエリでも高速）
  try {
    const params = new URLSearchParams({ q: trimmed, limit: '5' })
    if (near) {
      params.set('lat', near.lat.toFixed(6))
      params.set('lon', near.lng.toFixed(6))
    }
    const res = await fetchImpl(`https://photon.komoot.io/api/?${params.toString()}`)
    if (res.ok) {
      const json = (await res.json()) as { features?: PhotonFeature[] }
      const places = parsePhotonFeatures(json.features ?? [])
      if (places.length > 0) return places
    }
  } catch {
    // Nominatim フォールバックへ進む
  }

  // 2. Nominatim API フォールバック
  const nomParams = new URLSearchParams({
    q: trimmed,
    format: 'jsonv2',
    limit: '5',
    'accept-language': 'ja',
  })
  const res = await fetchImpl(
    `https://nominatim.openstreetmap.org/search?${nomParams.toString()}`,
  )
  if (!res.ok) {
    throw new Error(`OSM 場所検索エラー (HTTP ${res.status})`)
  }
  const items = (await res.json()) as NominatimItem[]
  return items
    .map((item): PlaceResult | null => {
      const lat = Number(item.lat)
      const lng = Number(item.lon)
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null
      const display = (item.display_name ?? trimmed).trim()
      const shortName = (item.name ?? display.split(',')[0] ?? trimmed).trim()
      return {
        name: shortName,
        address: display,
        location: { lat, lng },
        provider: 'osm',
      }
    })
    .filter((v): v is PlaceResult => v !== null)
}

/**
 * Nominatim の逆ジオコーディングで、地図上の 1 点を目的地候補（施設名/住所）へ変換する。
 *
 * 長押し選択は「必ず目的地として使える」ことが重要なため、通信失敗・名称なし・不正な
 * レスポンスでも例外にせず座標表記のフォールバック地点を返す。
 *
 * @param coord 逆引きする座標
 * @param fetchImpl テスト差し替え用 fetch
 * @returns 地点（名称が取れなければ「指定地点」＋座標文字列）
 */
export async function reverseGeocodeOsm(
  coord: LatLng,
  fetchImpl: typeof fetch = fetch,
): Promise<PlaceResult> {
  const coordLabel = `${coord.lat.toFixed(5)}, ${coord.lng.toFixed(5)}`
  const fallback: PlaceResult = {
    name: '指定地点',
    address: coordLabel,
    location: coord,
    provider: 'osm',
  }
  try {
    const params = new URLSearchParams({
      lat: coord.lat.toFixed(6),
      lon: coord.lng.toFixed(6),
      format: 'jsonv2',
      'accept-language': 'ja',
    })
    const res = await fetchImpl(`https://nominatim.openstreetmap.org/reverse?${params.toString()}`)
    if (!res.ok) return fallback
    const item = (await res.json()) as NominatimItem
    const display = (item.display_name ?? '').trim()
    // name は施設名。道路・住所のみの地点では空なので display_name の先頭要素で補う。
    const name = (item.name ?? '').trim() || display.split(',')[0]?.trim() || ''
    if (!name) return fallback
    return { name, address: display || coordLabel, location: coord, provider: 'osm' }
  } catch {
    return fallback
  }
}

/**
 * OpenStreetMap（OSRM）で出発地から目的地までのルートを検索する。
 *
 * @param origin 出発地座標
 * @param destination 目的地
 * @param mode 移動手段
 * @param fetchImpl テスト差し替え用 fetch
 * @returns 統一フォーマットのルート計画
 */
export async function computeRouteOsm(
  origin: LatLng,
  destination: PlaceResult,
  mode: TravelMode,
  fetchImpl: typeof fetch = fetch,
): Promise<RoutePlan> {
  const effectiveMode: 'driving' | 'walking' | 'cycling' =
    mode === 'transit' ? 'walking' : mode
  const coords = `${origin.lng.toFixed(6)},${origin.lat.toFixed(6)};${destination.location.lng.toFixed(6)},${destination.location.lat.toFixed(6)}`
  const query = 'overview=full&geometries=geojson&steps=true'

  const primaryUrl = `${OSRM_DE_ENDPOINTS[effectiveMode]}/${coords}?${query}`
  const fallbackUrl = `https://router.project-osrm.org/route/v1/${effectiveMode === 'cycling' ? 'bike' : effectiveMode}/${coords}?${query}`

  let payload: OsrmResponse | null = null
  let lastError: Error | null = null

  for (const url of [primaryUrl, fallbackUrl]) {
    try {
      const res = await fetchImpl(url)
      if (!res.ok) {
        lastError = new Error(`OSRM ルート検索エラー (HTTP ${res.status})`)
        continue
      }
      const json = (await res.json()) as OsrmResponse
      if (json.code === 'Ok' && json.routes?.length) {
        payload = json
        break
      }
      lastError = new Error(`OSRM ルート未検出: ${json.message ?? json.code ?? 'no route'}`)
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
    }
  }

  if (!payload) {
    throw lastError ?? new Error('OSM ルートを取得できませんでした。')
  }

  return parseOsrmRouteResponse(payload, origin, destination, mode)
}

/**
 * OSRM JSON レスポンスをアプリ共通の `RoutePlan` へ変換する。
 * 単体テストから直接検証できるよう公開している。
 */
export function parseOsrmRouteResponse(
  response: OsrmResponse,
  origin: LatLng,
  destination: PlaceResult,
  requestedMode: TravelMode,
): RoutePlan {
  const route = response.routes?.[0]
  if (!route) {
    throw new Error('ルートが見つかりませんでした。')
  }

  const polyline = geoJsonCoordsToLatLng(route.geometry?.coordinates ?? [])
  const rawSteps = route.legs?.flatMap((leg) => leg.steps ?? []) ?? []

  const steps: RouteStep[] = rawSteps.map((step, index) => {
    const stepPoints = geoJsonCoordsToLatLng(step.geometry?.coordinates ?? [])
    const loc = step.maneuver?.location
    const startLocation: LatLng =
      loc && loc.length >= 2
        ? { lat: loc[1], lng: loc[0] }
        : stepPoints[0] ?? origin
    const nextStep = rawSteps[index + 1]
    const nextLoc = nextStep?.maneuver?.location
    const endLocation: LatLng =
      nextLoc && nextLoc.length >= 2
        ? { lat: nextLoc[1], lng: nextLoc[0] }
        : stepPoints[stepPoints.length - 1] ?? destination.location

    const maneuver = mapOsrmManeuver(step.maneuver?.type, step.maneuver?.modifier)
    const roadName = (step.name ?? '').trim() || undefined
    return {
      instruction: formatOsrmInstruction(maneuver, roadName),
      roadName,
      maneuver,
      distanceMeters: Math.round(step.distance ?? 0),
      durationSeconds: Math.round(step.duration ?? 0),
      startLocation,
      endLocation,
      polyline: stepPoints.length > 0 ? stepPoints : undefined,
    }
  })

  const notice =
    requestedMode === 'transit'
      ? 'OSMでは公共交通の時刻表案内が非対応のため徒歩ルートを表示中（設定でGoogle Maps APIにすると電車・バス案内に対応）'
      : undefined

  return {
    provider: 'osm',
    mode: requestedMode,
    origin,
    destination,
    distanceMeters: Math.round(route.distance ?? 0),
    durationSeconds: Math.round(route.duration ?? 0),
    polyline,
    steps,
    notice,
  }
}

/** OSRM の maneuver type/modifier をアプリ共通の ManeuverType へ変換する。 */
function mapOsrmManeuver(type?: string, modifier?: string): ManeuverType {
  if (type === 'arrive') return 'arrive'
  if (type === 'depart') return 'depart'
  if (type === 'roundabout' || type === 'rotary') return 'roundabout'

  switch (modifier) {
    case 'uturn':
      return 'uturn'
    case 'sharp left':
      return 'sharp-left'
    case 'left':
      return 'left'
    case 'slight left':
      return 'slight-left'
    case 'slight right':
      return 'slight-right'
    case 'right':
      return 'right'
    case 'sharp right':
      return 'sharp-right'
    default:
      return 'straight'
  }
}

/** ManeuverType と道路名から G2 画面向けの短い日本語案内文を作る。 */
function formatOsrmInstruction(maneuver: ManeuverType, roadName?: string): string {
  const roadPrefix = roadName ? `${roadName} を` : ''
  switch (maneuver) {
    case 'depart':
      return roadName ? `${roadName} へ出発` : 'ルートに沿って出発'
    case 'arrive':
      return '目的地に到着'
    case 'left':
      return roadName ? `左折して ${roadName}` : '左折'
    case 'slight-left':
      return roadName ? `斜め左へ ${roadName}` : '斜め左方向'
    case 'sharp-left':
      return roadName ? `大きく左折 ${roadName}` : '大きく左折'
    case 'right':
      return roadName ? `右折して ${roadName}` : '右折'
    case 'slight-right':
      return roadName ? `斜め右へ ${roadName}` : '斜め右方向'
    case 'sharp-right':
      return roadName ? `大きく右折 ${roadName}` : '大きく右折'
    case 'uturn':
      return 'Uターン'
    case 'roundabout':
      return 'ロータリーを進行'
    case 'straight':
    default:
      return `${roadPrefix}直進`
  }
}

/** GeoJSON `[lng, lat]` 配列を `{ lat, lng }` 配列へ変換する。 */
function geoJsonCoordsToLatLng(coords: Array<[number, number]>): LatLng[] {
  return coords
    .filter((pair) => Array.isArray(pair) && pair.length >= 2)
    .map(([lng, lat]) => ({ lat, lng }))
}

/** Photon GeoJSON features を PlaceResult 配列へ整形する。 */
function parsePhotonFeatures(features: PhotonFeature[]): PlaceResult[] {
  return features
    .map((f): PlaceResult | null => {
      const coords = f.geometry?.coordinates
      if (!coords || coords.length < 2) return null
      const [lng, lat] = coords
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null
      const p = f.properties ?? {}
      const parts = [p.state, p.city, p.district, p.street].filter(
        (s): s is string => typeof s === 'string' && s.trim().length > 0,
      )
      const name = (p.name || parts[parts.length - 1] || '地点').trim()
      const address = parts.length > 0 ? parts.join(' ') : name
      return {
        name,
        address,
        location: { lat, lng },
        provider: 'osm',
      }
    })
    .filter((v): v is PlaceResult => v !== null)
}

// ---- API レスポンス型定義 ----------------------------------------------------

interface PhotonFeature {
  geometry?: { coordinates?: [number, number] }
  properties?: {
    name?: string
    country?: string
    state?: string
    city?: string
    district?: string
    street?: string
  }
}

interface NominatimItem {
  lat?: string
  lon?: string
  name?: string
  display_name?: string
}

export interface OsrmResponse {
  code?: string
  message?: string
  routes?: Array<{
    distance?: number
    duration?: number
    geometry?: { coordinates?: Array<[number, number]> }
    legs?: Array<{
      steps?: Array<{
        distance?: number
        duration?: number
        name?: string
        geometry?: { coordinates?: Array<[number, number]> }
        maneuver?: {
          type?: string
          modifier?: string
          location?: [number, number]
        }
      }>
    }>
  }>
}
