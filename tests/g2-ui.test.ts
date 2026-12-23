/**
 * Even Hub SDK ページコンテナ定義（src/g2-ui.ts）の単体テスト。
 *
 * `@evenrealities/even_hub_sdk` 本体の `validateEvenHubPageContainer` を使い、
 * 右下コンパクトマップ画面（5 コンテナ）とトーク画面が SDK 検証を通り、
 * 中央の前方視界領域をどのコンテナも覆わないことを検証する。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { OsEventTypeList, validateEvenHubPageContainer } from '@evenrealities/even_hub_sdk'
import {
  buildMapPagePayload,
  buildModeSelectPagePayload,
  buildCursorListPagePayload,
  buildPlaceSelectTexts,
  buildRouteSelectPagePayload,
  buildTalkPagePayload,
  formatRouteOptionLabel,
  G2_MENU_ID,
  MODE_SELECT_ORDER,
  resolveGestureEventType,
  resolveListSelectionIndex,
} from '../src/g2-ui.ts'
import { opensSoftwareKeyboard } from '../src/viewport.ts'
import type { PlaceResult, RoutePlan } from '../src/types.ts'

/** 2 つの矩形が 1px 以上重なるか。 */
function overlaps(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

function mapPayload() {
  return buildMapPagePayload({
    status: '12:00 車 OSM',
    turn: '→ 120m\n丸の内仲通り',
    footer: '残1.2km 15分 12:55着',
    destination: '東京駅',
  })
}

test('map page is 5 containers (mini map + 4 texts) and passes Even Hub SDK validation', () => {
  const payload = mapPayload()

  assert.deepEqual(validateEvenHubPageContainer(payload), { valid: true })
  assert.equal(payload.containerTotalNum, 5)
  assert.equal(payload.imageObject.length, 1)
  assert.equal(payload.textObject.length, 4)

  const map = payload.imageObject[0]
  assert.equal(map.containerName, 'map-mini')
  assert.deepEqual(
    [map.xPosition, map.yPosition, map.width, map.height],
    [408, 156, 160, 124],
  )
  // 旧 288×288 の 1/4 以下の面積であること
  assert.ok((map.width ?? 0) * (map.height ?? 0) <= (288 * 288) / 4)

  const byName = new Map(payload.textObject.map((t) => [t.containerName, t]))
  assert.equal(byName.get('nav-turn')?.containerID, 3)
  assert.equal(byName.get('nav-status')?.containerID, 2)
  assert.equal(byName.get('nav-footer')?.containerID, 4)
  assert.equal(payload.textObject.filter((t) => t.isEventCapture === 1).length, 1)
  assert.equal(byName.get('nav-turn')?.isEventCapture, 1)
})

test('map page keeps the center forward-view band free and footer tall enough for 1 line without overlap', () => {
  const payload = mapPayload()
  const mapRect = {
    x: payload.imageObject[0].xPosition ?? 0,
    y: payload.imageObject[0].yPosition ?? 0,
    w: payload.imageObject[0].width ?? 0,
    h: payload.imageObject[0].height ?? 0,
  }
  const textRects = payload.textObject.map((c) => ({
    name: c.containerName,
    x: c.xPosition ?? 0,
    y: c.yPosition ?? 0,
    w: c.width ?? 0,
    h: c.height ?? 0,
  }))
  const rects = [{ name: 'map-mini', ...mapRect }, ...textRects]

  // 前方視界の中央上〜中段 x:260..408, y:0..204 と左中段 x:0..260, y:100..204 を空ける
  const centerUpperBand = { x: 260, y: 0, w: 148, h: 204 }
  const leftMiddle = { x: 0, y: 100, w: 260, h: 104 }
  for (const rect of rects) {
    assert.equal(overlaps(rect, centerUpperBand), false, `center band overlap: ${JSON.stringify(rect)}`)
    assert.equal(overlaps(rect, leftMiddle), false, `left middle overlap: ${JSON.stringify(rect)}`)
    assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.w <= 576 && rect.y + rect.h <= 288)
  }

  // 下部フッタは画面の下端に付き、余白 2px を除いて 1 行（27px）が入り、右下マップと重ならないこと
  const footer = textRects.find((r) => r.name === 'nav-footer')
  assert.ok(footer && footer.h >= 27 + 4, `footer too short: ${JSON.stringify(footer)}`)
  assert.equal(footer.y + footer.h, 288)
  const destination = textRects.find((r) => r.name === 'nav-destination')
  assert.ok(destination && destination.h >= 27 + 4)
  assert.equal(overlaps(destination, footer), false)
  assert.equal(overlaps(destination, mapRect), false)
  assert.equal(overlaps(footer, mapRect), false, 'footer overlaps map-mini')
})

test('talk page container passes Even Hub SDK validation', () => {
  const payload = buildTalkPagePayload({
    header: '12:00 TALK [xangi] 徒歩',
    body: 'あなた: 東京駅まで行きたい',
    footer: '長押し:音声  ダブルタップ:地図へ',
  })

  const validation = validateEvenHubPageContainer(payload)
  assert.deepEqual(validation, { valid: true })
  const eventCaptures = payload.textObject.filter((t) => t.isEventCapture === 1)
  assert.equal(eventCaptures.length, 1)
})

test('map and talk menus collapse the four travel modes into one 移動方法 item', () => {
  const mapItems = mapPayload().menuObject.menuItems?.map((m) => m.itemName)
  assert.deepEqual(mapItems, [
    'トーク画面',
    '移動方法',
    'ルート一覧',
    '設定',
    '案内終了',
  ])
  assert.deepEqual(validateEvenHubPageContainer(mapPayload()), { valid: true })
  // 全ラベルが UTF-8 32B 以内
  for (const name of mapItems ?? []) {
    assert.ok(new TextEncoder().encode(name).length <= 32, `too long: ${name}`)
  }

  const talk = buildTalkPagePayload({ header: 'h', body: 'b', footer: 'f' })
  const talkItems = talk.menuObject.menuItems?.map((m) => m.itemName)
  assert.deepEqual(talkItems, ['地図に戻る', '音声 開始/停止', 'AI切替', '移動方法', '会話クリア'])

  for (const items of [mapItems, talkItems]) {
    assert.equal(items?.some((name) => name?.startsWith('移動:')), false)
  }
})

test('mode select page passes SDK validation with 4 items and marks the current mode', () => {
  const payload = buildModeSelectPagePayload('driving')
  assert.deepEqual(validateEvenHubPageContainer(payload), { valid: true })
  assert.equal(payload.containerTotalNum, 2)
  assert.deepEqual(MODE_SELECT_ORDER, ['walking', 'driving', 'cycling', 'transit'])

  const list = payload.listObject[0].itemContainer
  assert.equal(list?.itemCount, 4)
  assert.deepEqual(list?.itemName, ['徒歩', '● 車', '自転車', '公共交通'])
  assert.equal(payload.listObject[0].isEventCapture, 1)
  assert.deepEqual(
    payload.menuObject.menuItems?.map((m) => [m.itemID, m.itemName]),
    [[G2_MENU_ID.BACK_FROM_MODE, '戻る']],
  )
})

/** テスト用の候補ルートを作る。 */
function sampleRoute(overrides: Partial<RoutePlan>): RoutePlan {
  const dest = {
    name: '横浜駅',
    address: '',
    location: { lat: 35.466, lng: 139.622 },
    provider: 'osm' as const,
  }
  return {
    provider: 'osm',
    mode: 'driving',
    origin: { lat: 35.68, lng: 139.76 },
    destination: dest,
    distanceMeters: 41_900,
    durationSeconds: 43 * 60,
    polyline: [],
    steps: [],
    ...overrides,
  }
}

test('formatRouteOptionLabel renders duration, distance, tags and summary', () => {
  const highway = sampleRoute({ hasHighway: true, hasToll: true, summary: '首都高速' })
  assert.equal(formatRouteOptionLabel(highway, 0, true), '● 1: 43分 41.9km [高速あり/有料あり] 首都高速')
  const local = sampleRoute({ distanceMeters: 36_000, durationSeconds: 39 * 60, summary: '環状線' })
  assert.equal(formatRouteOptionLabel(local, 1, false), '2: 39分 36.0km [高速不明/有料不明] 環状線')
  const long = sampleRoute({ durationSeconds: 65 * 60, distanceMeters: 80_000 })
  assert.equal(formatRouteOptionLabel(long, 2, false), '3: 1時間5分 80.0km [高速不明/有料不明]')
  const walk = sampleRoute({ mode: 'walking', hasHighway: false, hasToll: false })
  assert.equal(formatRouteOptionLabel(walk, 0, false), '1: 43分 41.9km')
  const free = sampleRoute({ hasHighway: false, hasToll: false })
  assert.equal(formatRouteOptionLabel(free, 0, false), '1: 43分 41.9km [高速なし/有料なし]')
})

test('route select page passes SDK validation with multiple routes and with none', () => {
  const routes = [
    sampleRoute({ hasHighway: true, summary: '首都高速' }),
    sampleRoute({ summary: '環状線' }),
  ]
  const payload = buildRouteSelectPagePayload(routes, 0, { avoidHighways: false, avoidTolls: true })
  assert.deepEqual(validateEvenHubPageContainer(payload), { valid: true })
  assert.equal(payload.containerTotalNum, 2)
  assert.equal(payload.textObject[0].containerID, 30)
  assert.equal(payload.textObject[0].content, '高速: 使う  有料: 使わない')
  assert.equal(payload.listObject[0].containerID, 31)
  assert.equal(payload.listObject[0].isEventCapture, 1)
  assert.equal(payload.listObject[0].itemContainer?.itemCount, 2)
  assert.match(payload.listObject[0].itemContainer?.itemName?.[0] ?? '', /^● 1:/)
  assert.deepEqual(
    payload.menuObject.menuItems?.map((m) => m.itemName),
    ['戻る', '高速: 使う', '有料: 使わない'],
  )

  const empty = buildRouteSelectPagePayload([], 0, { avoidHighways: false, avoidTolls: false })
  assert.deepEqual(validateEvenHubPageContainer(empty), { valid: true })
  assert.equal(empty.textObject[0].content, 'ルート候補なし')
  assert.deepEqual(empty.listObject[0].itemContainer?.itemName, ['目的地を設定してください'])

  // 6 件以上でも一覧は 5 件まで
  const many = Array.from({ length: 7 }, () => sampleRoute({}))
  const capped = buildRouteSelectPagePayload(many, 0, { avoidHighways: false, avoidTolls: false })
  assert.equal(capped.listObject[0].itemContainer?.itemCount, 5)
})

test('talk page in confirming mode puts 送信する / 破棄する first and passes validation', () => {
  const texts = { header: '12:00 確認 [AI]', body: '認識結果の確認', footer: 'タップ:送信' }
  const confirming = buildTalkPagePayload(texts, true)
  assert.deepEqual(validateEvenHubPageContainer(confirming), { valid: true })
  const items = confirming.menuObject.menuItems ?? []
  assert.deepEqual(
    items.slice(0, 2).map((m) => [m.itemID, m.itemName]),
    [
      [G2_MENU_ID.CONFIRM_SEND, '送信する'],
      [G2_MENU_ID.DISCARD_TRANSCRIPT, '破棄する'],
    ],
  )
  // 通常時は確認項目を出さない
  const normal = buildTalkPagePayload(texts)
  assert.equal(normal.menuObject.menuItems?.some((m) => m.itemName === '送信する'), false)
})

test('resolveGestureEventType treats omitted eventType on text/sys/list envelope as CLICK_EVENT', () => {
  assert.equal(
    resolveGestureEventType({ textEvent: { containerID: 11, containerName: 'talk-body' } as never }),
    OsEventTypeList.CLICK_EVENT,
  )
  assert.equal(
    resolveGestureEventType({ sysEvent: {} as never }),
    OsEventTypeList.CLICK_EVENT,
  )
  assert.equal(
    resolveGestureEventType({ sysEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } as never }),
    OsEventTypeList.DOUBLE_CLICK_EVENT,
  )
  assert.equal(resolveGestureEventType({}), undefined)
})

const samplePlace: PlaceResult = {
  name: '東京駅',
  address: '千代田区丸の内1丁目',
  location: { lat: 35.681236, lng: 139.767125 },
  provider: 'google',
}

test('place select page marks the cursor, caps results and passes SDK validation', () => {
  const long = { ...samplePlace, name: 'あ'.repeat(80), address: '長野県'.repeat(30) }
  const many = [samplePlace, long, long, long, long, long, long]
  const texts = buildPlaceSelectTexts(many, 1, { lat: 35.69, lng: 139.767125 })
  const lines = texts.body.split('\n')
  assert.equal(lines.length, 5)
  assert.match(lines[0], /^　1: 東京駅 \d+m$/)
  assert.match(lines[1], /^▶2: あ{15}… /)
  assert.ok(texts.footer.length <= 24)

  const payload = buildCursorListPagePayload(texts)
  assert.deepEqual(validateEvenHubPageContainer(payload), { valid: true })
  assert.equal(payload.textObject.filter((t) => t.isEventCapture === 1).length, 1)
  assert.equal(buildPlaceSelectTexts([samplePlace], 0, null).body, '▶1: 東京駅')
})

test('route list rows stay within 63 UTF-8 bytes', () => {
  const plan = sampleRoute({ hasHighway: true, hasToll: true, summary: '首都高速都心環状線・東名高速道路' })
  const payload = buildRouteSelectPagePayload([plan], 0, { avoidHighways: false, avoidTolls: false })
  const row = payload.listObject[0].itemContainer?.itemName?.[0] ?? ''
  assert.ok(new TextEncoder().encode(row).length <= 63, row)
  assert.match(row, /\[高速あり\/有料あり\]/)
})

test('resolveListSelectionIndex accepts omitted proto3 defaults and ignores scrolling', () => {
  assert.equal(resolveListSelectionIndex({ listEvent: {} as never }), 0)
  assert.equal(resolveListSelectionIndex({ listEvent: { currentSelectItemIndex: 2 } as never }), 2)
  assert.equal(
    resolveListSelectionIndex({
      listEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT, currentSelectItemIndex: 1 } as never,
    }),
    undefined,
  )
  assert.equal(resolveListSelectionIndex({}), undefined)
})

test('opensSoftwareKeyboard distinguishes text fields from other controls', () => {
  assert.equal(opensSoftwareKeyboard({ tagName: 'INPUT', type: 'text' }), true)
  assert.equal(opensSoftwareKeyboard({ tagName: 'TEXTAREA' }), true)
  assert.equal(opensSoftwareKeyboard({ tagName: 'INPUT', type: 'checkbox' }), false)
  assert.equal(opensSoftwareKeyboard({ tagName: 'BUTTON', type: 'submit' }), false)
  assert.equal(opensSoftwareKeyboard(null), false)
})
