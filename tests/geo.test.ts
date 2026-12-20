/**
 * 地理計算・ポリラインデコード・ナビ進行判定（src/geo.ts）の単体テスト。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  bearingDegrees,
  computeNavProgress,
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

test('formatDistance and formatDuration produce compact Japanese labels', () => {
  assert.equal(formatDistance(83), '85m')
  assert.equal(formatDistance(1450), '1.5km')
  assert.equal(formatDuration(900), '15分')
  assert.equal(formatDuration(4500), '1時間15分')
})
