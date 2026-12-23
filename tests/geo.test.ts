/**
 * 地理計算・ポリラインデコード・ナビ進行判定（src/geo.ts）の単体テスト。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  bearingDegrees,
  computeNavProgress,
  distanceToPolylineMeters,
  decodePolyline,
  distanceMeters,
  formatDistance,
  formatDuration,
  latLngToWorldPixel,
} from '../src/geo.ts'
import type { RoutePlan } from '../src/types.ts'

test('distanceMeters computes approximate Tokyo Station to Imperial Palace distance', () => {
  const tokyo = { lat: 35.681236, lng: 139.767125 }
  const palace = { lat: 35.685175, lng: 139.7528 }
  const d = distanceMeters(tokyo, palace)
  assert.ok(d > 1300 && d < 1450, `unexpected distance: ${d}`)
})

test('bearingDegrees returns ~0 for north and ~90 for east', () => {
  const origin = { lat: 35.0, lng: 139.0 }
  const north = { lat: 35.01, lng: 139.0 }
  const east = { lat: 35.0, lng: 139.01 }
  assert.ok(bearingDegrees(origin, north) < 1 || bearingDegrees(origin, north) > 359)
  const eastDeg = bearingDegrees(origin, east)
  assert.ok(eastDeg > 89 && eastDeg < 91, `unexpected east bearing: ${eastDeg}`)
})

test('decodePolyline decodes Google reference example', () => {
  const pts = decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@')
  assert.equal(pts.length, 3)
  assert.ok(Math.abs(pts[0].lat - 38.5) < 1e-4)
  assert.ok(Math.abs(pts[0].lng - -120.2) < 1e-4)
  assert.ok(Math.abs(pts[2].lat - 43.252) < 1e-4)
  assert.ok(Math.abs(pts[2].lng - -126.453) < 1e-4)
})

/** テスト用: 座標列を任意精度の Encoded Polyline 文字列へエンコードする（Valhalla の polyline6 再現用）。 */
function encodePolyline(points: Array<{ lat: number; lng: number }>, precision: number): string {
  const encodeValue = (value: number): string => {
    let v = value < 0 ? ~(value << 1) : value << 1
    let out = ''
    while (v >= 0x20) {
      out += String.fromCharCode((0x20 | (v & 0x1f)) + 63)
      v >>= 5
    }
    return out + String.fromCharCode(v + 63)
  }
  let prevLat = 0
  let prevLng = 0
  let result = ''
  for (const p of points) {
    const lat = Math.round(p.lat * precision)
    const lng = Math.round(p.lng * precision)
    result += encodeValue(lat - prevLat) + encodeValue(lng - prevLng)
    prevLat = lat
    prevLng = lng
  }
  return result
}

test('decodePolyline supports polyline6 (precision 1e6) used by Valhalla', () => {
  const original = [
    { lat: 35.681236, lng: 139.767125 },
    { lat: 35.690921, lng: 139.700258 },
  ]
  const decoded = decodePolyline(encodePolyline(original, 1e6), 1e6)
  assert.equal(decoded.length, 2)
  for (let i = 0; i < original.length; i += 1) {
    assert.ok(Math.abs(decoded[i].lat - original[i].lat) < 1e-7)
    assert.ok(Math.abs(decoded[i].lng - original[i].lng) < 1e-7)
  }
  // 精度を取り違えると座標が 10 倍ずれる（既定 1e5 で polyline6 を読んだ場合）
  const wrong = decodePolyline(encodePolyline(original, 1e6))
  assert.ok(Math.abs(wrong[0].lat - original[0].lat * 10) < 1e-4)
})

test('latLngToWorldPixel maps equator/prime meridian to center of world', () => {
  const pt = latLngToWorldPixel({ lat: 0, lng: 0 }, 0)
  assert.equal(pt.x, 128)
  assert.ok(Math.abs(pt.y - 128) < 1e-6)
})

test('computeNavProgress detects arrival and off-route states', () => {
  const route: RoutePlan = {
    provider: 'osm',
    mode: 'walking',
    origin: { lat: 35.68, lng: 139.76 },
    destination: {
      name: '目的地',
      address: '',
      location: { lat: 35.682, lng: 139.76 },
      provider: 'osm',
    },
    distanceMeters: 222,
    durationSeconds: 180,
    polyline: [
      { lat: 35.68, lng: 139.76 },
      { lat: 35.681, lng: 139.76 },
      { lat: 35.682, lng: 139.76 },
    ],
    steps: [
      {
        instruction: '直進',
        maneuver: 'straight',
        distanceMeters: 222,
        durationSeconds: 180,
        startLocation: { lat: 35.68, lng: 139.76 },
        endLocation: { lat: 35.682, lng: 139.76 },
      },
    ],
  }

  const onRoute = computeNavProgress({ lat: 35.681, lng: 139.76 }, route)
  assert.equal(onRoute.offRoute, false)
  assert.equal(onRoute.arrived, false)

  const arrived = computeNavProgress({ lat: 35.68205, lng: 139.76 }, route)
  assert.equal(arrived.arrived, true)

  const offRoute = computeNavProgress({ lat: 35.681, lng: 139.763 }, route)
  assert.equal(offRoute.offRoute, true)
})

test('distanceToPolylineMeters measures to the segment, not only its vertices', () => {
  // 約 1.1km 離れた 2 頂点の中間。頂点までは 500m 以上あるが、線の上にいる
  const line = [
    { lat: 35.68, lng: 139.76 },
    { lat: 35.69, lng: 139.76 },
  ]
  assert.ok(distanceToPolylineMeters({ lat: 35.685, lng: 139.76 }, line) < 1)
  const side = distanceToPolylineMeters({ lat: 35.685, lng: 139.761 }, line)
  assert.ok(Math.abs(side - 90) < 2)
  // 線の端より先では、端の点までの距離になる
  const beyond = distanceToPolylineMeters({ lat: 35.691, lng: 139.76 }, line)
  assert.ok(Math.abs(beyond - 111) < 2)
  assert.ok(distanceToPolylineMeters({ lat: 35.681, lng: 139.76 }, [line[0]]) > 100)
})

test('formatDistance and formatDuration produce compact Japanese labels', () => {
  assert.equal(formatDistance(83), '85m')
  assert.equal(formatDistance(1450), '1.5km')
  assert.equal(formatDuration(900), '15分')
  assert.equal(formatDuration(4500), '1時間15分')
})
