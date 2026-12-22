/**
 * AI バックエンド通信とナビコマンド抽出（src/llm.ts）の単体テスト。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createDefaultConfig } from '../src/config.ts'
import {
  parseDefaultNavFallback,
  parseDirectVoiceCommand,
  parseNavIntentFromReply,
  sendChatMessage,
} from '../src/llm.ts'

test('parseNavIntentFromReply extracts NAV_JSON tag and strips it from display text', () => {
  const raw =
    '新宿駅まで電車で案内します。\n[NAV_JSON]{"action":"navigate","destination":"新宿駅","mode":"transit"}[/NAV_JSON]'
  const parsed = parseNavIntentFromReply(raw)
  assert.equal(parsed.replyText, '新宿駅まで電車で案内します。')
  assert.deepEqual(parsed.navIntent, {
    action: 'navigate',
    destination: '新宿駅',
    mode: 'transit',
  })
})

test('parseNavIntentFromReply returns clean text for normal conversation without tag', () => {
  const parsed = parseNavIntentFromReply('今日は晴れで過ごしやすい天気です。')
  assert.equal(parsed.replyText, '今日は晴れで過ごしやすい天気です。')
  assert.equal(parsed.navIntent, undefined)
})

test('parseDirectVoiceCommand parses Japanese destination, mode change, and stop commands', () => {
  assert.deepEqual(parseDirectVoiceCommand('東京駅まで車で行きたい'), {
    action: 'navigate',
    destination: '東京駅',
    mode: 'driving',
  })
  assert.deepEqual(parseDirectVoiceCommand('渋谷駅に自転車で案内して'), {
    action: 'navigate',
    destination: '渋谷駅',
    mode: 'cycling',
  })
  assert.deepEqual(parseDirectVoiceCommand('徒歩に変更して'), {
    action: 'change_mode',
    mode: 'walking',
  })
  assert.deepEqual(parseDirectVoiceCommand('ナビ終了'), {
    action: 'stop',
  })
  assert.equal(parseDirectVoiceCommand('おすすめのラーメン屋はある？'), undefined)
})

test('sendChatMessage uses inline context for xangi preset and system role for muse preset', async () => {
  const capturedBodies: Array<{ url: string; body: Record<string, unknown> }> = []
  const fakeFetch: typeof fetch = async (input, init) => {
    capturedBodies.push({
      url: String(input),
      body: JSON.parse(String(init?.body ?? '{}')),
    })
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content:
                '東京タワーへ徒歩で案内します。[NAV_JSON]{"action":"navigate","destination":"東京タワー","mode":"walking"}[/NAV_JSON]',
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  }

  const config = createDefaultConfig()
  config.activeBackend = 'xangi'
  config.backends.xangi.endpointUrl = 'https://example.ts.net/api/devices/xangi-even-g2'
  config.backends.xangi.apiKey = 'tok-xangi'

  const xangiRes = await sendChatMessage(
    '東京タワーに行きたい',
    [],
    { fix: { lat: 35.68, lng: 139.76, timestamp: 1 }, route: null, travelMode: 'walking' },
    config,
    fakeFetch,
  )
  assert.equal(capturedBodies[0].url, 'https://example.ts.net/api/devices/xangi-even-g2/v1/chat/completions')
  assert.equal((capturedBodies[0].body.messages as unknown[]).length, 1)
  assert.equal(xangiRes.navIntent?.destination, '東京タワー')

  config.activeBackend = 'muse'
  config.backends.muse.endpointUrl = 'https://muse.example.com/v1/chat/completions'
  await sendChatMessage(
    '近くのカフェは？',
    [{ id: '1', role: 'user', content: 'こんにちは', timestamp: 1 }],
    { fix: null, route: null, travelMode: 'walking' },
    config,
    fakeFetch,
  )
  const museMessages = capturedBodies[1].body.messages as Array<{ role: string }>
  assert.equal(museMessages[0].role, 'system')
  assert.equal(museMessages[1].role, 'user')
  assert.equal(museMessages[2].role, 'user')
})

test('parseDefaultNavFallback treats bare place names as navigate destinations', () => {
  assert.deepEqual(parseDefaultNavFallback('東京駅'), { action: 'navigate', destination: '東京駅' })
  assert.deepEqual(parseDefaultNavFallback('渋谷駅。'), { action: 'navigate', destination: '渋谷駅' })
  assert.deepEqual(parseDefaultNavFallback('近くのコンビニ'), {
    action: 'navigate',
    destination: '近くのコンビニ',
  })
})

test('parseDefaultNavFallback prefers explicit commands from parseDirectVoiceCommand', () => {
  assert.deepEqual(parseDefaultNavFallback('東京駅まで車で行きたい'), {
    action: 'navigate',
    destination: '東京駅',
    mode: 'driving',
  })
  assert.deepEqual(parseDefaultNavFallback('ナビ終了'), { action: 'stop' })
})

test('parseDefaultNavFallback ignores questions, greetings and long chatter', () => {
  assert.equal(parseDefaultNavFallback('今日の天気は？'), undefined)
  assert.equal(parseDefaultNavFallback('おすすめのラーメン屋を教えて'), undefined)
  assert.equal(parseDefaultNavFallback('これは何ですか'), undefined)
  assert.equal(parseDefaultNavFallback('こんにちは'), undefined)
  assert.equal(parseDefaultNavFallback('はい'), undefined)
  assert.equal(parseDefaultNavFallback(''), undefined)
  assert.equal(
    parseDefaultNavFallback('昨日友達と話していたんだけど最近の仕事が忙しくて困っている'),
    undefined,
  )
})

test('parseDirectVoiceCommand extracts highway/toll preferences without polluting the destination', () => {
  assert.deepEqual(parseDirectVoiceCommand('高速なしで横浜駅まで車で行きたい'), {
    action: 'navigate',
    destination: '横浜駅',
    mode: 'driving',
    avoidHighways: true,
  })
  assert.deepEqual(parseDirectVoiceCommand('有料道路を使わずに箱根まで車で行きたい'), {
    action: 'navigate',
    destination: '箱根',
    mode: 'driving',
    avoidTolls: true,
  })
  assert.deepEqual(parseDirectVoiceCommand('高速ありで横浜駅まで車で行きたい'), {
    action: 'navigate',
    destination: '横浜駅',
    mode: 'driving',
    avoidHighways: false,
  })
  // 指定が無ければフィールド自体を付けない（設定を変えない）
  const plain = parseDirectVoiceCommand('東京駅まで車で行きたい')
  assert.equal(plain && 'avoidHighways' in plain, false)
})

test('parseNavIntentFromReply keeps avoidHighways / avoidTolls from NAV_JSON', () => {
  const parsed = parseNavIntentFromReply(
    '了解です。\n[NAV_JSON]{"action":"navigate","destination":"横浜駅","mode":"driving","avoidHighways":true,"avoidTolls":false}[/NAV_JSON]',
  )
  assert.deepEqual(parsed.navIntent, {
    action: 'navigate',
    destination: '横浜駅',
    mode: 'driving',
    avoidHighways: true,
    avoidTolls: false,
  })
})

test('parseDirectVoiceCommand accepts short phrases without a verb', () => {
  assert.deepEqual(parseDirectVoiceCommand('横浜駅まで車で'), {
    action: 'navigate',
    destination: '横浜駅',
    mode: 'driving',
  })
  assert.deepEqual(parseDirectVoiceCommand('高速なしで横浜駅まで車で'), {
    action: 'navigate',
    destination: '横浜駅',
    mode: 'driving',
    avoidHighways: true,
  })
  assert.deepEqual(parseDirectVoiceCommand('東京駅まで'), { action: 'navigate', destination: '東京駅' })
})

test('parseNavIntentFromReply hides xangi reply suggestions flattened onto one line', () => {
  const { replyText, navIntent } = parseNavIntentFromReply(
    '信州大学工学部へ車でナビを設定します。 [NAV_JSON]{"action":"navigate","destination":"信州大学工学部","mode":"driving"}[/NAV_JSON] <xangi_reply_suggestions>["歩きに変更して"]</xangi_reply_suggestions>',
  )
  assert.equal(replyText, '信州大学工学部へ車でナビを設定します。')
  assert.deepEqual(navIntent, { action: 'navigate', destination: '信州大学工学部', mode: 'driving' })
})
