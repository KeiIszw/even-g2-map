/**
 * OSM / Google Maps ルートレスポンス変換とプロバイダ選択（src/maps*.ts）の単体テスト。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createDefaultConfig } from '../src/config.ts'
import { parseGoogleRoutesResponse } from '../src/maps-google.ts'
import { parseOsrmRouteResponse, reverseGeocodeOsm } from '../src/maps-osm.ts'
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
