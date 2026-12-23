/** 自動再検索の間隔制御（src/reroute.ts）のテスト。1 秒ごとに位置が更新される想定で確かめる。 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { RerouteGate } from '../src/reroute.ts'

/** 1 秒ごとに判定し、再検索が許可された時刻（秒）を返す。 */
function runGate(gate: RerouteGate, seconds: number, isOffRoute: (second: number) => boolean): number[] {
  const allowed: number[] = []
  for (let s = 0; s < seconds; s += 1) {
    if (gate.shouldReroute(isOffRoute(s), s * 1000)) allowed.push(s)
  }
  return allowed
}

test('a short GPS glitch does not trigger a reroute', () => {
  assert.deepEqual(runGate(new RerouteGate(), 60, (s) => s >= 20 && s < 28), [])
})

test('staying off route backs off instead of requesting continuously', () => {
  const allowed = runGate(new RerouteGate(), 3600, () => true)
  assert.deepEqual(allowed.slice(0, 5), [10, 40, 100, 220, 460])
  assert.ok(allowed.length <= 16, `1 時間に ${allowed.length} 回`)
})

test('the interval returns to the minimum after driving on route', () => {
  const allowed = runGate(new RerouteGate(), 660, (s) => s < 300 || s >= 600)
  assert.deepEqual(allowed, [10, 40, 100, 220, 610, 640])
})

test('reset allows a reroute for a new destination without the old wait', () => {
  const gate = new RerouteGate()
  runGate(gate, 230, () => true)
  gate.reset()
  assert.equal(gate.shouldReroute(true, 230_000), false)
  assert.equal(gate.shouldReroute(true, 240_000), true)
})
