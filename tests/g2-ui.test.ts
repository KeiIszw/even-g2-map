/**
 * Even Hub SDK ページコンテナ定義（src/g2-ui.ts）の単体テスト。
 *
 * `@evenrealities/even_hub_sdk` 本体の `validateEvenHubPageContainer` を使い、
 * 右下コンパクトマップ画面（4 コンテナ）とトーク画面が SDK 検証を通り、
 * 中央の前方視界領域をどのコンテナも覆わないことを検証する。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { validateEvenHubPageContainer } from '@evenrealities/even_hub_sdk'
import { buildMapPagePayload, buildTalkPagePayload } from '../src/g2-ui.ts'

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
    footer: '残1.2km 15分 12:55着\n東京駅',
  })
}

test('map page is 4 containers (mini map + 3 texts) and passes Even Hub SDK validation', () => {
  const payload = mapPayload()

  assert.deepEqual(validateEvenHubPageContainer(payload), { valid: true })
  assert.equal(payload.containerTotalNum, 4)
  assert.equal(payload.imageObject.length, 1)
  assert.equal(payload.textObject.length, 3)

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

test('map page keeps the center forward-view band free of any container', () => {
  const payload = mapPayload()
  const rects = [
    ...payload.imageObject.map((c) => ({ x: c.xPosition ?? 0, y: c.yPosition ?? 0, w: c.width ?? 0, h: c.height ?? 0 })),
    ...payload.textObject.map((c) => ({ x: c.xPosition ?? 0, y: c.yPosition ?? 0, w: c.width ?? 0, h: c.height ?? 0 })),
  ]
  // 中央の縦帯 x:260..408 は全高で空ける
  const centerBand = { x: 260, y: 0, w: 148, h: 288 }
  // 左半分の中段 y:100..236 も空ける（運転席側の視界）
  const leftMiddle = { x: 0, y: 100, w: 260, h: 136 }
  for (const rect of rects) {
    assert.equal(overlaps(rect, centerBand), false, `center band overlap: ${JSON.stringify(rect)}`)
    assert.equal(overlaps(rect, leftMiddle), false, `left middle overlap: ${JSON.stringify(rect)}`)
    assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.w <= 576 && rect.y + rect.h <= 288)
  }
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
