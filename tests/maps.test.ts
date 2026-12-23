/**
 * OSM / Google Maps ルートレスポンス変換とプロバイダ選択（src/maps*.ts）の単体テスト。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createDefaultConfig } from '../src/config.ts'
import { computeRoutesGoogle, parseGoogleRoutesResponse, parseGoogleRoutesResponseList } from '../src/maps-google.ts'
import {
  computeRoutesOsm,
  parseOsrmRouteResponse,
  parseValhallaRouteResponse,
  reverseGeocodeOsm,
} from '../src/maps-osm.ts'
import { resolveEffectiveMapProvider } from '../src/maps.ts'

test('resolveEffectiveMapProvider defaults to osm and falls back to osm when google key is empty', () => {
  const cfg = createDefaultConfig()
  assert.equal(resolveEffectiveMapProvider(cfg), 'osm')

  cfg.mapProvider = 'google'
  cfg.googleMapsApiKey = ''
  assert.equal(resolveEffectiveMapProvider(cfg), 'osm')

  cfg.googleMapsApiKey = 'AIza-demo'
  assert.equal(resolveEffectiveMapProvider(cfg), 'google')
})

test('parseOsrmRouteResponse converts geometry, maneuvers, and adds transit notice', () => {
  const dest = {
    name: '東京駅',
    address: '東京都千代田区',
    location: { lat: 35.6812, lng: 139.7671 },
    provider: 'osm' as const,
  }
  const plan = parseOsrmRouteResponse(
    {
      code: 'Ok',
      routes: [
        {
          distance: 420,
          duration: 310,
          geometry: {
            coordinates: [
              [139.765, 35.68],
              [139.7671, 35.6812],
            ],
          },
          legs: [
            {
              steps: [
                {
                  distance: 200,
                  duration: 150,
                  name: '丸の内仲通り',
                  maneuver: { type: 'turn', modifier: 'right', location: [139.765, 35.68] },
                  geometry: { coordinates: [[139.765, 35.68], [139.766, 35.681]] },
                },
                {
                  distance: 0,
                  duration: 0,
                  name: '',
                  maneuver: { type: 'arrive', location: [139.7671, 35.6812] },
                  geometry: { coordinates: [[139.7671, 35.6812]] },
                },
              ],
            },
          ],
        },
      ],
    },
    { lat: 35.68, lng: 139.765 },
    dest,
    'transit',
  )

  assert.equal(plan.provider, 'osm')
  assert.equal(plan.steps[0].maneuver, 'right')
  assert.match(plan.steps[0].instruction, /右折.*丸の内仲通り/)
  assert.ok(plan.notice && plan.notice.includes('Google Maps API'))
})

test('parseGoogleRoutesResponse extracts TRANSIT line and stop details', () => {
  const dest = {
    name: '渋谷駅',
    address: '東京都渋谷区',
    location: { lat: 35.658, lng: 139.7016 },
    provider: 'google' as const,
  }
  const plan = parseGoogleRoutesResponse(
    {
      routes: [
        {
          distanceMeters: 6800,
          duration: '1200s',
          polyline: { encodedPolyline: '_p~iF~ps|U_ulLnnqC' },
          legs: [
            {
              steps: [
                {
                  distanceMeters: 6200,
                  staticDuration: '900s',
                  startLocation: { latLng: { latitude: 35.6812, longitude: 139.7671 } },
                  endLocation: { latLng: { latitude: 35.658, longitude: 139.7016 } },
                  transitDetails: {
                    stopCount: 7,
                    transitLine: {
                      name: '山手線',
                      nameShort: 'JY',
                      vehicle: { type: 'HEAVY_RAIL' },
                    },
                    stopDetails: {
                      departureStop: { name: '東京' },
                      arrivalStop: { name: '渋谷' },
                    },
                    localizedValues: {
                      departureTime: { time: { text: '12:15' } },
                    },
                  },
                },
              ],
            },
          ],
        },
      ],
    },
    { lat: 35.6812, lng: 139.7671 },
    dest,
    'transit',
  )

  assert.equal(plan.provider, 'google')
  assert.equal(plan.durationSeconds, 1200)
  assert.equal(plan.steps[0].maneuver, 'transit')
  assert.equal(plan.steps[0].transit?.departureStop, '東京')
  assert.equal(plan.steps[0].transit?.arrivalStop, '渋谷')
  assert.match(plan.steps[0].instruction, /12:15発 JY \(東京→渋谷\)/)
})

test('reverseGeocodeOsm extracts the place name and falls back to coordinates on failure', async () => {
  const coord = { lat: 35.6812, lng: 139.7671 }
  let requestedUrl = ''
  const ok = (async (url: string) => {
    requestedUrl = url
    return new Response(
      JSON.stringify({ name: '東京駅', display_name: '東京駅, 千代田区, 東京都, 日本' }),
      { status: 200 },
    )
  }) as unknown as typeof fetch
  const place = await reverseGeocodeOsm(coord, ok)
  assert.equal(place.name, '東京駅')
  assert.equal(place.address, '東京駅, 千代田区, 東京都, 日本')
  assert.deepEqual(place.location, coord)
  assert.match(requestedUrl, /nominatim\.openstreetmap\.org\/reverse\?.*format=jsonv2/)

  const fallbackName = (async () =>
    new Response(JSON.stringify({ name: '', display_name: '' }), { status: 200 })) as unknown as typeof fetch
  const failing = (async () => {
    throw new Error('offline')
  }) as unknown as typeof fetch
  for (const impl of [fallbackName, failing]) {
    const fallback = await reverseGeocodeOsm(coord, impl)
    assert.deepEqual(fallback, {
      name: '指定地点',
      address: '35.68120, 139.76710',
      location: coord,
      provider: 'osm',
    })
  }
})

/** テスト用: 座標列を polyline6（精度 1e6）へエンコードする（Valhalla の shape 再現用）。 */
function encodePolyline6(points: Array<{ lat: number; lng: number }>): string {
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
    const lat = Math.round(p.lat * 1e6)
    const lng = Math.round(p.lng * 1e6)
    result += encodeValue(lat - prevLat) + encodeValue(lng - prevLng)
    prevLat = lat
    prevLng = lng
  }
  return result
}

const ORIGIN = { lat: 35.68, lng: 139.76 }
const DEST = {
  name: '横浜駅',
  address: '神奈川県横浜市',
  location: { lat: 35.466, lng: 139.622 },
  provider: 'osm' as const,
}

/** Valhalla の 1 trip を模したテストデータ（3 点の shape / 3 maneuver）。 */
function valhallaTrip(options: { hasHighway: boolean; hasToll: boolean; street: string; km: number }) {
  const shape = encodePolyline6([
    { lat: 35.68, lng: 139.76 },
    { lat: 35.6, lng: 139.7 },
    { lat: 35.466, lng: 139.622 },
  ])
  return {
    summary: { length: options.km, time: 2580, has_highway: options.hasHighway, has_toll: options.hasToll },
    legs: [
      {
        shape,
        maneuvers: [
          { type: 1, instruction: '東へ進む', street_names: ['短い道'], length: 0.5, time: 60, begin_shape_index: 0, end_shape_index: 1 },
          { type: 15, instruction: '左折して進む', street_names: [options.street], length: options.km - 1, time: 2400, begin_shape_index: 1, end_shape_index: 2 },
          { type: 4, instruction: '目的地に到着', length: 0.5, time: 120, begin_shape_index: 2, end_shape_index: 2 },
        ],
      },
    ],
  }
}

test('parseValhallaRouteResponse converts main + alternates with flags, summary and Japanese steps', () => {
  const plans = parseValhallaRouteResponse(
    {
      trip: valhallaTrip({ hasHighway: true, hasToll: true, street: '首都高速', km: 41.9 }),
      alternates: [
        { trip: valhallaTrip({ hasHighway: false, hasToll: false, street: '環状線', km: 36 }) },
        { trip: valhallaTrip({ hasHighway: false, hasToll: false, street: '国道1号', km: 38 }) },
      ],
    },
    ORIGIN,
    DEST,
    'driving',
  )

  assert.equal(plans.length, 3)
  const [main, alt] = plans
  assert.equal(main.provider, 'osm')
  assert.equal(main.distanceMeters, 41_900)
  assert.equal(main.durationSeconds, 2580)
  assert.equal(main.hasHighway, true)
  assert.equal(main.hasToll, true)
  assert.match(main.summary ?? '', /^首都高速/)
  assert.match(main.summary ?? '', /経由$/)
  assert.equal(alt.hasHighway, false)
  assert.equal(alt.hasToll, false)

  // polyline6 を 1e6 でデコードできている（座標が 1e5 の 10 倍ずれていない）
  assert.equal(main.polyline.length, 3)
  assert.ok(Math.abs(main.polyline[0].lat - 35.68) < 1e-6)
  assert.ok(Math.abs(main.polyline[2].lng - 139.622) < 1e-6)

  // maneuver → RouteStep（日本語 instruction・km→m・shape index によるポリライン切り出し）
  assert.equal(main.steps.length, 3)
  assert.equal(main.steps[0].maneuver, 'depart')
  assert.equal(main.steps[0].instruction, '東へ進む')
  assert.equal(main.steps[0].distanceMeters, 500)
  assert.equal(main.steps[0].polyline?.length, 2)
  assert.equal(main.steps[1].maneuver, 'left')
  assert.equal(main.steps[1].roadName, '首都高速')
  assert.equal(main.steps[2].maneuver, 'arrive')
})

test('parseValhallaRouteResponse caps at 3 routes and returns [] when no trip', () => {
  const trip = valhallaTrip({ hasHighway: false, hasToll: false, street: 'A', km: 10 })
  const many = parseValhallaRouteResponse(
    { trip, alternates: [{ trip }, { trip }, { trip }] },
    ORIGIN,
    DEST,
    'driving',
  )
  assert.equal(many.length, 3)
  assert.deepEqual(parseValhallaRouteResponse({}, ORIGIN, DEST, 'driving'), [])
})

test('computeRoutesOsm posts Valhalla costing options and falls back to OSRM with a notice', async () => {
  const calls: Array<{ url: string; body?: Record<string, unknown> }> = []
  const valhallaOk = (async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined })
    return new Response(
      JSON.stringify({ trip: valhallaTrip({ hasHighway: false, hasToll: false, street: '環状線', km: 36 }) }),
      { status: 200 },
    )
  }) as unknown as typeof fetch

  const plans = await computeRoutesOsm(
    ORIGIN,
    DEST,
    'driving',
    { avoidHighways: true, avoidTolls: false },
    valhallaOk,
  )
  assert.equal(plans.length, 1)
  assert.equal(calls[0].url, 'https://valhalla1.openstreetmap.de/route')
  assert.equal(calls[0].body?.costing, 'auto')
  assert.equal(calls[0].body?.alternates, 2)
  assert.equal(calls[0].body?.language, 'ja-JP')
  assert.deepEqual(calls[0].body?.costing_options, { auto: { use_highways: 0, use_tolls: 1 } })
  assert.deepEqual(calls[0].body?.locations, [
    { lat: 35.68, lon: 139.76 },
    { lat: 35.466, lon: 139.622 },
  ])

  // 徒歩では costing_options を送らず pedestrian を使う
  calls.length = 0
  await computeRoutesOsm(ORIGIN, DEST, 'walking', { avoidHighways: true, avoidTolls: true }, valhallaOk)
  assert.equal(calls[0].body?.costing, 'pedestrian')
  assert.equal('costing_options' in (calls[0].body ?? {}), false)

  // Valhalla 失敗時のみ OSRM（alternatives 付き）。回避指定ありなら未反映の注意文が付く
  const osrmUrls: string[] = []
  const valhallaDown = (async (url: string) => {
    if (url.includes('valhalla')) return new Response('down', { status: 503 })
    osrmUrls.push(url)
    return new Response(
      JSON.stringify({
        code: 'Ok',
        routes: [
          { distance: 1000, duration: 100, geometry: { coordinates: [[139.76, 35.68], [139.62, 35.46]] }, legs: [{ steps: [] }] },
          { distance: 1200, duration: 130, geometry: { coordinates: [[139.76, 35.68], [139.62, 35.46]] }, legs: [{ steps: [] }] },
        ],
      }),
      { status: 200 },
    )
  }) as unknown as typeof fetch
  const fallback = await computeRoutesOsm(
    ORIGIN,
    DEST,
    'driving',
    { avoidHighways: true, avoidTolls: false },
    valhallaDown,
  )
  assert.equal(fallback.length, 2)
  assert.match(osrmUrls[0], /alternatives=3/)
  assert.match(fallback[0].notice ?? '', /OSRM.*高速・有料回避は未反映/)

  // 回避指定なしなら注意文は付けない
  const noAvoid = await computeRoutesOsm(
    ORIGIN,
    DEST,
    'driving',
    { avoidHighways: false, avoidTolls: false },
    valhallaDown,
  )
  assert.equal(noAvoid[0].notice, undefined)
})

test('parseGoogleRoutesResponseList converts every route with description and toll flag', () => {
  const plans = parseGoogleRoutesResponseList(
    {
      routes: [
        {
          distanceMeters: 41_900,
          duration: '2580s',
          description: '首都高速',
          travelAdvisory: { tollInfo: { estimatedPrice: [{ currencyCode: 'JPY', units: '1300' }] } },
        },
        { distanceMeters: 36_000, duration: '2340s', description: '環状線', travelAdvisory: { tollInfo: {} } },
      ],
    },
    ORIGIN,
    { ...DEST, provider: 'google' },
    'driving',
  )
  assert.equal(plans.length, 2)
  assert.equal(plans[0].summary, '首都高速')
  assert.equal(plans[0].hasToll, true)
  assert.equal(plans[1].summary, '環状線')
  assert.equal(plans[1].hasToll, undefined)
  // 先頭 1 件版は既存互換
  assert.equal(parseGoogleRoutesResponse({ routes: [{ distanceMeters: 1, duration: '1s' }] }, ORIGIN, DEST, 'driving').distanceMeters, 1)
})

test('computeRoutesGoogle sends routeModifiers only for driving and returns multiple routes', async () => {
  const bodies: Array<Record<string, unknown>> = []
  const headers: Array<Record<string, string>> = []
  const impl = (async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)))
    headers.push(init?.headers as Record<string, string>)
    return new Response(
      JSON.stringify({
        routes: [
          { distanceMeters: 1000, duration: '100s', description: 'A' },
          { distanceMeters: 1200, duration: '130s', description: 'B' },
        ],
      }),
      { status: 200 },
    )
  }) as unknown as typeof fetch

  const driving = await computeRoutesGoogle(
    ORIGIN,
    DEST,
    'driving',
    { avoidHighways: true, avoidTolls: true },
    'AIza-demo',
    impl,
  )
  assert.equal(driving.length, 2)
  assert.equal(bodies[0].computeAlternativeRoutes, true)
  assert.equal(bodies[0].polylineQuality, 'HIGH_QUALITY')
  assert.deepEqual(bodies[0].routeModifiers, { avoidHighways: true, avoidTolls: true })
  assert.match(headers[0]['X-Goog-FieldMask'], /routes\.description/)
  assert.match(headers[0]['X-Goog-FieldMask'], /routes\.travelAdvisory\.tollInfo/)

  await computeRoutesGoogle(ORIGIN, DEST, 'walking', { avoidHighways: true, avoidTolls: true }, 'AIza-demo', impl)
  assert.equal(bodies[1].computeAlternativeRoutes, true)
  assert.equal('routeModifiers' in bodies[1], false)
})
