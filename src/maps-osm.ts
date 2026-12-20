/**
 * OpenStreetMap（既定プロバイダ・API キー不要）向け場所検索＆ルート案内クライアント。
 *
 * - 場所検索: Photon API（現在地バイアス対応・CORS `*`）を優先し、失敗・0 件時は
 *   Nominatim へフォールバックする。
 * - ルート検索: 第 1 優先は `valhalla1.openstreetmap.de`（POST JSON）。高速・有料道路の
 *   回避オプションと代替ルート（alternates）に対応する。Valhalla が失敗した場合のみ
 *   `routing.openstreetmap.de` のモード別 OSRM（`routed-car` / `routed-foot` /
 *   `routed-bike`）、さらに `router.project-osrm.org` へフォールバックする
 *   （OSRM は高速・有料の回避指定を受け付けない）。
 * - 公共交通機関（transit）: OSM 公開サーバーには時刻表乗換 API が存在しないため、
 *   徒歩ルートを代替案内しつつ Google Maps API 切替を促す注意文を返す。
 *
 * 副作用: 上記公開 HTTP API へ GET / POST リクエストを送る。
 */
import { decodePolyline } from './geo.ts'
import type {
  LatLng,
  ManeuverType,
  PlaceResult,
  RouteOptions,
  RoutePlan,
  RouteStep,
  TravelMode,
} from './types.ts'

/** Valhalla 公開サーバーのルート API（2026-12-20 実測で CORS `*` を確認）。 */
const VALHALLA_ROUTE_URL = 'https://valhalla1.openstreetmap.de/route'

/** Valhalla の shape は polyline6（精度 1e6）。Google の 1e5 と異なる点に注意。 */
const VALHALLA_POLYLINE_PRECISION = 1e6

/** 取得・表示する候補ルート数の上限（本線 1 + alternates 2）。 */
export const MAX_ROUTE_CANDIDATES = 3

/** OSRM フォールバック時に要求する代替ルート数。 */
const OSRM_ALTERNATIVES = 3

/** ルート要約に使う主要道路名の最大数。長いと G2 の 1 行表示に収まらないため 2 本まで。 */
const SUMMARY_MAX_STREETS = 2

/** 高速・有料回避が OSRM では反映できないことを示す注意文。 */
const OSRM_AVOID_UNSUPPORTED_NOTICE =
  '代替サーバー(OSRM)使用中のため高速・有料回避は未反映'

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

/** TravelMode を Valhalla の costing 名へ対応付ける（公共交通は徒歩で代替）。 */
function toValhallaCosting(mode: TravelMode): 'auto' | 'bicycle' | 'pedestrian' {
  if (mode === 'driving') return 'auto'
  if (mode === 'cycling') return 'bicycle'
  return 'pedestrian'
}

/**
 * Valhalla へ POST してルート候補（本線＋代替）を取得する。
 *
 * @throws HTTP エラー・ルート 0 件のとき（呼び出し側が OSRM へフォールバックする）
 */
async function fetchValhallaRoutes(
  origin: LatLng,
  destination: PlaceResult,
  mode: TravelMode,
  options: RouteOptions,
  fetchImpl: typeof fetch,
): Promise<RoutePlan[]> {
  const body: Record<string, unknown> = {
    locations: [
      { lat: origin.lat, lon: origin.lng },
      { lat: destination.location.lat, lon: destination.location.lng },
    ],
    costing: toValhallaCosting(mode),
    alternates: MAX_ROUTE_CANDIDATES - 1,
    language: 'ja-JP',
    units: 'kilometers',
  }
  // use_highways / use_tolls は 0〜1 の好み度。0 で「極力使わない」、1 で「使ってよい」。
  if (mode === 'driving') {
    body.costing_options = {
      auto: {
        use_highways: options.avoidHighways ? 0 : 1,
        use_tolls: options.avoidTolls ? 0 : 1,
      },
    }
  }
  const res = await fetchImpl(VALHALLA_ROUTE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    throw new Error(`Valhalla ルート検索エラー (HTTP ${res.status})`)
  }
  const plans = parseValhallaRouteResponse(
    (await res.json()) as ValhallaResponse,
    origin,
    destination,
    mode,
  )
  if (plans.length === 0) throw new Error('Valhalla ルート未検出')
  return plans
}

/**
 * OSRM（routing.openstreetmap.de → router.project-osrm.org）で候補ルートを取得する。
 * Valhalla が使えないときの代替であり、高速・有料の回避は指定できない。
 */
async function fetchOsrmRoutes(
  origin: LatLng,
  destination: PlaceResult,
  mode: TravelMode,
  fetchImpl: typeof fetch,
): Promise<RoutePlan[]> {
  const effectiveMode: 'driving' | 'walking' | 'cycling' =
    mode === 'transit' ? 'walking' : mode
  const coords = `${origin.lng.toFixed(6)},${origin.lat.toFixed(6)};${destination.location.lng.toFixed(6)},${destination.location.lat.toFixed(6)}`
  const query = `overview=full&geometries=geojson&steps=true&alternatives=${OSRM_ALTERNATIVES}`

  const primaryUrl = `${OSRM_DE_ENDPOINTS[effectiveMode]}/${coords}?${query}`
  const fallbackUrl = `https://router.project-osrm.org/route/v1/${effectiveMode === 'cycling' ? 'bike' : effectiveMode}/${coords}?${query}`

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
        return parseOsrmRouteResponseList(json, origin, destination, mode)
      }
      lastError = new Error(`OSRM ルート未検出: ${json.message ?? json.code ?? 'no route'}`)
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
    }
  }
  throw lastError ?? new Error('OSM ルートを取得できませんでした。')
}

/**
 * OpenStreetMap で出発地から目的地までの候補ルート（最大 3 本）を検索する。
 *
 * Valhalla を優先し、失敗した場合のみ OSRM にフォールバックする。車モードで高速・有料の
 * 回避を指定したのに OSRM になった場合は、各ルートの `notice` で未反映を明示する
 * （黙って高速を含むルートを見せると、ユーザーが回避済みと誤解するため）。
 *
 * @param origin 出発地座標
 * @param destination 目的地
 * @param mode 移動手段
 * @param options 高速・有料道路の回避指定（車モードのみ有効）
 * @param fetchImpl テスト差し替え用 fetch
 * @returns 候補ルート（先頭が推奨ルート）
 */
export async function computeRoutesOsm(
  origin: LatLng,
  destination: PlaceResult,
  mode: TravelMode,
  options: RouteOptions,
  fetchImpl: typeof fetch = fetch,
): Promise<RoutePlan[]> {
  try {
    return await fetchValhallaRoutes(origin, destination, mode, options, fetchImpl)
  } catch {
    // Valhalla 障害時のみ OSRM へ進む
  }
  const plans = await fetchOsrmRoutes(origin, destination, mode, fetchImpl)
  if (mode === 'driving' && (options.avoidHighways || options.avoidTolls)) {
    return plans.map((plan) => ({
      ...plan,
      notice: plan.notice ? `${plan.notice} / ${OSRM_AVOID_UNSUPPORTED_NOTICE}` : OSRM_AVOID_UNSUPPORTED_NOTICE,
    }))
  }
  return plans
}

/**
 * 先頭（推奨）ルート 1 件だけを返す互換ラッパー。回避オプションは指定なし（高速・有料あり）。
 */
export async function computeRouteOsm(
  origin: LatLng,
  destination: PlaceResult,
  mode: TravelMode,
  fetchImpl: typeof fetch = fetch,
): Promise<RoutePlan> {
  const plans = await computeRoutesOsm(
    origin,
    destination,
    mode,
    { avoidHighways: false, avoidTolls: false },
    fetchImpl,
  )
  return plans[0]!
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
  const plans = parseOsrmRouteResponseList(response, origin, destination, requestedMode)
  if (plans.length === 0) {
    throw new Error('ルートが見つかりませんでした。')
  }
  return plans[0]!
}

/** OSRM の `routes` 全件（最大 3 本）を `RoutePlan[]` へ変換する。 */
export function parseOsrmRouteResponseList(
  response: OsrmResponse,
  origin: LatLng,
  destination: PlaceResult,
  requestedMode: TravelMode,
): RoutePlan[] {
  return (response.routes ?? [])
    .slice(0, MAX_ROUTE_CANDIDATES)
    .map((route) => convertOsrmRoute(route, origin, destination, requestedMode))
}

/** OSRM の 1 ルートを `RoutePlan` へ変換する。 */
function convertOsrmRoute(
  route: NonNullable<OsrmResponse['routes']>[number],
  origin: LatLng,
  destination: PlaceResult,
  requestedMode: TravelMode,
): RoutePlan {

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
    summary: summarizeByStreets(steps.map((step) => ({ name: step.roadName, meters: step.distanceMeters }))),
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

/**
 * 道路名ごとの走行距離を集計し、長い順に上位 {@link SUMMARY_MAX_STREETS} 本から
 * `"丸の内室町線 経由"` のような要約を作る。道路名が 1 つも無ければ空文字を返す。
 */
function summarizeByStreets(segments: Array<{ name?: string; meters: number }>): string {
  const totals = new Map<string, number>()
  for (const { name, meters } of segments) {
    const key = name?.trim()
    if (!key) continue
    totals.set(key, (totals.get(key) ?? 0) + meters)
  }
  const top = [...totals.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, SUMMARY_MAX_STREETS)
    .map(([name]) => name)
  return top.length > 0 ? `${top.join('・')} 経由` : ''
}

/**
 * Valhalla の maneuver type 番号をアプリ共通の ManeuverType へ変換する。
 * 番号は Valhalla API リファレンスの TripDirections.Maneuver.Type に従う。
 */
function mapValhallaManeuver(type?: number): ManeuverType {
  switch (type) {
    case 1:
    case 2:
    case 3:
      return 'depart'
    case 4:
    case 5:
    case 6:
      return 'arrive'
    case 9:
    case 18: // ramp_right
    case 20: // exit_right
    case 23: // stay_right
    case 38: // merge_right
      return 'slight-right'
    case 10:
      return 'right'
    case 11:
      return 'sharp-right'
    case 12:
    case 13:
      return 'uturn'
    case 14:
      return 'sharp-left'
    case 15:
      return 'left'
    case 16:
    case 19: // ramp_left
    case 21: // exit_left
    case 24: // stay_left
    case 37: // merge_left
      return 'slight-left'
    case 26:
    case 27:
      return 'roundabout'
    default:
      // 7=becomes, 8=continue, 17=ramp_straight, 22=stay_straight, 25=merge など
      return 'straight'
  }
}

/** shape 上の index 範囲から区間ポリラインを切り出す（範囲外・不正は空配列）。 */
function sliceShape(shape: LatLng[], begin?: number, end?: number): LatLng[] {
  if (typeof begin !== 'number' || typeof end !== 'number') return []
  return shape.slice(Math.max(0, begin), Math.min(shape.length, end + 1))
}

/** Valhalla の 1 trip（本線または alternate）を `RoutePlan` へ変換する。 */
function convertValhallaTrip(
  trip: ValhallaTrip,
  origin: LatLng,
  destination: PlaceResult,
  requestedMode: TravelMode,
): RoutePlan | null {
  const legs = trip.legs ?? []
  if (legs.length === 0) return null

  const polyline: LatLng[] = []
  const steps: RouteStep[] = []
  for (const leg of legs) {
    const shape = leg.shape ? decodePolyline(leg.shape, VALHALLA_POLYLINE_PRECISION) : []
    polyline.push(...shape)
    for (const m of leg.maneuvers ?? []) {
      const stepPoints = sliceShape(shape, m.begin_shape_index, m.end_shape_index)
      const maneuver = mapValhallaManeuver(m.type)
      const roadName = m.street_names?.[0]?.trim() || undefined
      steps.push({
        instruction: m.instruction?.trim() || formatOsrmInstruction(maneuver, roadName),
        roadName,
        maneuver,
        distanceMeters: Math.round((m.length ?? 0) * 1000),
        durationSeconds: Math.round(m.time ?? 0),
        startLocation: stepPoints[0] ?? shape[0] ?? origin,
        endLocation: stepPoints[stepPoints.length - 1] ?? shape[shape.length - 1] ?? destination.location,
        polyline: stepPoints.length > 0 ? stepPoints : undefined,
      })
    }
  }

  const hasHighway = trip.summary?.has_highway
  const streetSummary = summarizeByStreets(
    steps.map((step) => ({ name: step.roadName, meters: step.distanceMeters })),
  )
  const notice =
    requestedMode === 'transit'
      ? 'OSMでは公共交通の時刻表案内が非対応のため徒歩ルートを表示中（設定でGoogle Maps APIにすると電車・バス案内に対応）'
      : undefined

  return {
    provider: 'osm',
    mode: requestedMode,
    origin,
    destination,
    distanceMeters: Math.round((trip.summary?.length ?? 0) * 1000),
    durationSeconds: Math.round(trip.summary?.time ?? 0),
    polyline: polyline.length > 0 ? polyline : [origin, destination.location],
    steps,
    notice,
    summary: streetSummary || (hasHighway === false ? '一般道' : ''),
    hasHighway,
    hasToll: trip.summary?.has_toll,
  }
}

/**
 * Valhalla JSON（`trip` + `alternates[].trip`）を `RoutePlan[]` へ変換する。
 * 本線が先頭、続いて代替ルート。最大 {@link MAX_ROUTE_CANDIDATES} 本。
 * 単体テストから直接検証できるよう公開している。
 */
export function parseValhallaRouteResponse(
  response: ValhallaResponse,
  origin: LatLng,
  destination: PlaceResult,
  requestedMode: TravelMode,
): RoutePlan[] {
  const trips: ValhallaTrip[] = []
  if (response.trip) trips.push(response.trip)
  for (const alt of response.alternates ?? []) {
    if (alt.trip) trips.push(alt.trip)
  }
  return trips
    .slice(0, MAX_ROUTE_CANDIDATES)
    .map((trip) => convertValhallaTrip(trip, origin, destination, requestedMode))
    .filter((plan): plan is RoutePlan => plan !== null)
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

/** Valhalla `/route` レスポンスのうち、このアプリが読む部分だけの型。 */
export interface ValhallaResponse {
  trip?: ValhallaTrip
  alternates?: Array<{ trip?: ValhallaTrip }>
}

interface ValhallaTrip {
  summary?: {
    /** 距離（units=kilometers 指定のため km）。 */
    length?: number
    /** 所要時間（秒）。 */
    time?: number
    has_highway?: boolean
    has_toll?: boolean
  }
  legs?: Array<{
    /** polyline6 でエンコードされた経路形状。 */
    shape?: string
    maneuvers?: Array<{
      type?: number
      instruction?: string
      street_names?: string[]
      /** 区間距離（km）。 */
      length?: number
      /** 区間所要時間（秒）。 */
      time?: number
      begin_shape_index?: number
      end_shape_index?: number
    }>
  }>
}
