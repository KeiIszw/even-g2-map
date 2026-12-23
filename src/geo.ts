/**
 * 地理計算・Web Mercator 投影・ポリラインデコード・ナビ進行判定モジュール。
 *
 * 地図レンダリング、OSM / Google ルートの解析、ターンバイターン進行更新の
 * すべてで使用する純粋関数群。外部通信や DOM 依存は持たない。
 */
import type { GeoFix, LatLng, ManeuverType, NavProgress, RoutePlan } from './types.ts'

/** 地球平均半径（メートル、WGS84 球面近似）。 */
const EARTH_RADIUS_M = 6_371_000

/** Web Mercator 1 タイルあたりのピクセルサイズ。 */
export const TILE_SIZE = 256

/** 目的地到達とみなす距離閾値（メートル）。 */
const ARRIVAL_THRESHOLD_M = 25

/** ルートから逸脱したとみなす横ずれ距離閾値（メートル）。 */
const OFF_ROUTE_THRESHOLD_M = 60

/**
 * 2 地点間の測地距離をメートルで返す（Haversine 公式）。
 *
 * @param a 始点座標
 * @param b 終点座標
 * @returns 2 地点間の距離（m）
 */
export function distanceMeters(a: LatLng, b: LatLng): number {
  const rad = Math.PI / 180
  const dLat = (b.lat - a.lat) * rad
  const dLng = (b.lng - a.lng) * rad
  const lat1 = a.lat * rad
  const lat2 = b.lat * rad
  const sinDLat = Math.sin(dLat / 2)
  const sinDLng = Math.sin(dLng / 2)
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)))
}

/**
 * 始点から終点への初期方位角を返す（北 = 0°、時計回り 0〜360°）。
 *
 * GPS の heading が未取得または停止中で不安定な場合に、移動軌跡やルート先方向から
 * ヘディングアップ角度を求めるためにも使用する。
 *
 * @param from 始点
 * @param to 終点
 * @returns 方位角（度、0 <= deg < 360）
 */
export function bearingDegrees(from: LatLng, to: LatLng): number {
  const rad = Math.PI / 180
  const lat1 = from.lat * rad
  const lat2 = to.lat * rad
  const dLng = (to.lng - from.lng) * rad
  const y = Math.sin(dLng) * Math.cos(lat2)
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng)
  const deg = (Math.atan2(y, x) * 180) / Math.PI
  return (deg + 360) % 360
}

/**
 * Encoded Polyline Algorithm Format を座標列へデコードする。
 *
 * Google Routes API v2 の `polyline.encodedPolyline`（精度 1e5）と、
 * Valhalla の `shape`（polyline6 = 精度 1e6）の両方に使う。
 *
 * @param encoded エンコード済みポリライン文字列
 * @param precision 座標の整数化倍率。Google は 1e5（既定）、Valhalla は 1e6
 * @returns 緯度・経度の配列
 */
export function decodePolyline(encoded: string, precision = 1e5): LatLng[] {
  const points: LatLng[] = []
  let index = 0
  let lat = 0
  let lng = 0

  while (index < encoded.length) {
    let shift = 0
    let result = 0
    let byte = 0
    do {
      byte = encoded.charCodeAt(index++) - 63
      result |= (byte & 0x1f) << shift
      shift += 5
    } while (byte >= 0x20 && index < encoded.length)
    lat += result & 1 ? ~(result >> 1) : result >> 1

    shift = 0
    result = 0
    do {
      byte = encoded.charCodeAt(index++) - 63
      result |= (byte & 0x1f) << shift
      shift += 5
    } while (byte >= 0x20 && index < encoded.length)
    lng += result & 1 ? ~(result >> 1) : result >> 1

    points.push({ lat: lat / precision, lng: lng / precision })
  }
  return points
}

/**
 * 緯度・経度を指定ズームの Web Mercator グローバルピクセル座標へ変換する。
 *
 * @param coord 緯度・経度
 * @param zoom ズームレベル
 * @returns ワールドピクセル座標 `{ x, y }`
 */
export function latLngToWorldPixel(coord: LatLng, zoom: number): { x: number; y: number } {
  const scale = TILE_SIZE * Math.pow(2, zoom)
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, coord.lat))
  const sinLat = Math.sin((clampedLat * Math.PI) / 180)
  const x = ((coord.lng + 180) / 360) * scale
  const y = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale
  return { x, y }
}

/**
 * 指定緯度・ズームにおける 1 ピクセルあたりの地上距離（メートル）を返す。
 * 地図のスケールバー描画に使用する。
 */
export function metersPerPixel(lat: number, zoom: number): number {
  const equatorCircumference = 2 * Math.PI * EARTH_RADIUS_M
  return (equatorCircumference * Math.cos((lat * Math.PI) / 180)) / (TILE_SIZE * Math.pow(2, zoom))
}

/**
 * 地点から折れ線までの最短距離（メートル）を返す。
 *
 * 直線道路では頂点の間隔が数百 m 空くため、頂点ではなく線分までの距離を測る。
 * 地点の周辺を平面とみなす近似なので、遠い線分ほど誤差が増える（逸脱判定の距離では無視できる）。
 *
 * @param line 1 点以上の折れ線。1 点だけならその点までの距離、空なら Infinity
 */
export function distanceToPolylineMeters(point: LatLng, line: LatLng[]): number {
  const metersPerDegree = (EARTH_RADIUS_M * Math.PI) / 180
  const lngScale = metersPerDegree * Math.cos((point.lat * Math.PI) / 180)
  // 地点を原点とした平面座標（x: 東、y: 北、単位 m）
  const local = line.map((p) => ({
    x: (p.lng - point.lng) * lngScale,
    y: (p.lat - point.lat) * metersPerDegree,
  }))
  if (local.length === 1) return Math.hypot(local[0].x, local[0].y)

  let nearest = Infinity
  for (let i = 0; i + 1 < local.length; i += 1) {
    const start = local[i]
    const dx = local[i + 1].x - start.x
    const dy = local[i + 1].y - start.y
    const lengthSquared = dx * dx + dy * dy
    // 線分上で原点に最も近い位置（0 = 始点、1 = 終点）
    const t =
      lengthSquared > 0 ? Math.max(0, Math.min(1, -(start.x * dx + start.y * dy) / lengthSquared)) : 0
    nearest = Math.min(nearest, Math.hypot(start.x + t * dx, start.y + t * dy))
  }
  return nearest
}

/**
 * 現在地とルート計画から、現在の案内ステップ・次ターン距離・残り時間・逸脱有無を計算する。
 *
 * @param fix 現在地（緯度・経度）
 * @param route 案内中のルート計画
 * @returns 現在のナビ進行状態
 */
export function computeNavProgress(fix: Pick<GeoFix, 'lat' | 'lng'>, route: RoutePlan): NavProgress {
  const destDist = distanceMeters(fix, route.destination.location)
  if (destDist <= ARRIVAL_THRESHOLD_M || route.steps.length === 0) {
    return {
      currentStepIndex: Math.max(0, route.steps.length - 1),
      distanceToNextManeuverMeters: Math.round(destDist),
      remainingDistanceMeters: Math.round(destDist),
      remainingDurationSeconds: 0,
      offRoute: false,
      arrived: destDist <= ARRIVAL_THRESHOLD_M,
    }
  }

  // 1. 経路の線までの最短距離から、ルート逸脱を判定する
  const distanceToRoute = route.polyline.length > 0 ? distanceToPolylineMeters(fix, route.polyline) : 0

  // 2. 各ステップの終点（＝次の曲がり角位置）との距離および区間中点から最適ステップを選ぶ
  let bestIndex = 0
  let bestScore = Infinity
  for (let i = 0; i < route.steps.length; i += 1) {
    const step = route.steps[i]
    const toStart = distanceMeters(fix, step.startLocation)
    const toEnd = distanceMeters(fix, step.endLocation)
    const mid: LatLng = {
      lat: (step.startLocation.lat + step.endLocation.lat) / 2,
      lng: (step.startLocation.lng + step.endLocation.lng) / 2,
    }
    const score = Math.min(toStart, toEnd, distanceMeters(fix, mid))
    if (score < bestScore) {
      bestScore = score
      bestIndex = i
    }
  }

  // 選択ステップの終点（次の曲がり角）まで 15m 未満なら次のステップを先読み表示する
  const chosen = route.steps[bestIndex]
  let distToTurn = distanceMeters(fix, chosen.endLocation)
  if (distToTurn < 15 && bestIndex + 1 < route.steps.length) {
    bestIndex += 1
    distToTurn = distanceMeters(fix, route.steps[bestIndex].endLocation)
  }

  // 3. 残り距離・残り所要時間を現在ステップの残りと後続ステップの合算で見積もる
  const currentStep = route.steps[bestIndex]
  const currentStepRatio =
    currentStep.distanceMeters > 0
      ? Math.min(1, distToTurn / currentStep.distanceMeters)
      : 0
  let remainingDistance = distToTurn
  let remainingDuration = currentStep.durationSeconds * currentStepRatio
  for (let i = bestIndex + 1; i < route.steps.length; i += 1) {
    remainingDistance += route.steps[i].distanceMeters
    remainingDuration += route.steps[i].durationSeconds
  }

  return {
    currentStepIndex: bestIndex,
    distanceToNextManeuverMeters: Math.round(distToTurn),
    remainingDistanceMeters: Math.round(remainingDistance),
    remainingDurationSeconds: Math.round(remainingDuration),
    offRoute: distanceToRoute > OFF_ROUTE_THRESHOLD_M,
    arrived: false,
  }
}

/** 距離（メートル）を HUD 向けの短い日本語表記へ整形する（例: `85m`, `1.4km`）。 */
export function formatDistance(meters: number): string {
  const safe = Math.max(0, meters)
  if (safe < 1000) {
    const rounded = safe < 100 ? Math.round(safe / 5) * 5 : Math.round(safe / 10) * 10
    return `${rounded}m`
  }
  const km = safe / 1000
  return km >= 10 ? `${Math.round(km)}km` : `${(Math.round(km * 10) / 10).toFixed(1)}km`
}

/** 所要時間（秒）を短い日本語表記へ整形する（例: `12分`, `1時間20分`）。 */
export function formatDuration(seconds: number): string {
  const totalMin = Math.max(1, Math.round(seconds / 60))
  if (totalMin < 60) return `${totalMin}分`
  const hours = Math.floor(totalMin / 60)
  const mins = totalMin % 60
  return mins === 0 ? `${hours}時間` : `${hours}時間${mins}分`
}

/** 現在時刻と残り秒数から到着予定時刻（`HH:MM`）を返す。 */
export function formatEta(remainingSeconds: number, now = new Date()): string {
  const eta = new Date(now.getTime() + Math.max(0, remainingSeconds) * 1000)
  const hh = String(eta.getHours()).padStart(2, '0')
  const mm = String(eta.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

/** ManeuverType を G2 の等幅・日本語フォントで視認しやすい矢印記号へ変換する。 */
export function maneuverArrow(maneuver: ManeuverType): string {
  switch (maneuver) {
    case 'straight':
    case 'depart':
      return '↑'
    case 'slight-left':
      return '↖'
    case 'left':
    case 'sharp-left':
      return '←'
    case 'slight-right':
      return '↗'
    case 'right':
    case 'sharp-right':
      return '→'
    case 'uturn':
      return '↺'
    case 'roundabout':
      return '⟳'
    case 'transit':
      return '■'
    case 'arrive':
      return '◎'
  }
}
