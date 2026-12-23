/** G2 設定画面の項目（src/g2-settings.ts）のテスト。 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { validateEvenHubPageContainer } from '@evenrealities/even_hub_sdk'
import { createDefaultConfig, mergeConfig } from '../src/config.ts'
import { buildG2SettingsTexts, G2_SETTING_ITEMS } from '../src/g2-settings.ts'
import { buildCursorListPagePayload } from '../src/g2-ui.ts'

test('every setting shows its new value after a toggle and returns after a second one', () => {
  const config = createDefaultConfig({})
  for (const item of G2_SETTING_ITEMS) {
    const once = { ...config, ...item.toggle(config) }
    assert.notEqual(item.label(once), item.label(config))
    assert.deepEqual({ ...once, ...item.toggle(once) }, config)
  }
})

test('settings screen marks the cursor, fits the body, and passes SDK validation', () => {
  const texts = buildG2SettingsTexts(createDefaultConfig({}), 1)
  const lines = texts.body.split('\n')
  assert.ok(lines.length <= 6)
  assert.equal(lines[0], '　目的地名: 非表示')
  assert.equal(lines[1], '▶高速: 使う')
  assert.equal(texts.footer, '車ルートの高速道路')
  assert.equal(buildG2SettingsTexts(createDefaultConfig({}), 1, 'お知らせ').footer, 'お知らせ')
  assert.deepEqual(validateEvenHubPageContainer(buildCursorListPagePayload(texts)), { valid: true })
})

test('destination name setting is off by default and survives saving', () => {
  assert.equal(mergeConfig({}).showDestinationName, false)
  assert.equal(mergeConfig({ showDestinationName: true }).showDestinationName, true)
})
