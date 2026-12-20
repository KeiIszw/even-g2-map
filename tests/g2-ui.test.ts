/**
 * Even Hub SDK ページコンテナ定義（src/g2-ui.ts）の単体テスト。
 *
 * `@evenrealities/even_hub_sdk` 本体の `validateEvenHubPageContainer` を使い、
 * マップ画面・トーク画面の zOrderIndex / textColor / menuObject（UTF-8 32バイト制限等）と
 * 画像コンテナサイズ上限（幅 20〜288、高さ 20〜144）を満たしていることを検証する。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { validateEvenHubPageContainer } from '@evenrealities/even_hub_sdk'
import { buildMapPagePayload, buildTalkPagePayload } from '../src/g2-ui.ts'

test('map page container passes Even Hub SDK validation and image dimension limits', () => {
  const payload = buildMapPagePayload({
    header: '12:00 [徒歩] OSM GPS',
    turn: '→ 120m\n丸の内仲通りを右折',
    footer: '残 1.2km ・ 15分',
  })

  const validation = validateEvenHubPageContainer(payload)
  assert.deepEqual(validation, { valid: true })
  assert.equal(payload.imageObject.length, 2)
  for (const img of payload.imageObject) {
    assert.ok((img.width ?? 0) >= 20 && (img.width ?? 0) <= 288)
    assert.ok((img.height ?? 0) >= 20 && (img.height ?? 0) <= 144)
  }
  const eventCaptures = payload.textObject.filter((t) => t.isEventCapture === 1)
  assert.equal(eventCaptures.length, 1)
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
