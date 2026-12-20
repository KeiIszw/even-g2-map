/**
 * 電子コンパスの純粋関数（src/compass.ts）の単体テスト。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { angularDiffDegrees, extractCompassHeading, smoothHeadingDegrees } from '../src/compass.ts'

test('angularDiffDegrees returns the shortest signed difference across 0/360', () => {
  assert.equal(angularDiffDegrees(355, 5), 10)
  assert.equal(angularDiffDegrees(5, 355), -10)
  assert.equal(angularDiffDegrees(90, 90), 0)
  assert.equal(angularDiffDegrees(0, 180), 180)
})

test('smoothHeadingDegrees smooths across the 0/360 boundary', () => {
  const up = smoothHeadingDegrees(350, 10, 0.5)
  assert.ok(Math.abs(up - 0) < 1e-9 || Math.abs(up - 360) < 1e-9)
  const down = smoothHeadingDegrees(10, 350, 0.5)
  assert.ok(Math.abs(down - 0) < 1e-9 || Math.abs(down - 360) < 1e-9)
  // 既定係数でも 350→10 は大回りせず 350 より大きい側（0 付近）へ進む
  const next = smoothHeadingDegrees(350, 10)
  assert.ok(next > 350 || next < 10)
})

test('extractCompassHeading handles iOS webkitCompassHeading', () => {
  assert.equal(extractCompassHeading({ webkitCompassHeading: 90, webkitCompassAccuracy: 10 }), 90)
  assert.equal(extractCompassHeading({ webkitCompassHeading: 350 }, 90), 80)
  assert.equal(extractCompassHeading({ webkitCompassHeading: 90, webkitCompassAccuracy: -1 }), null)
})

test('extractCompassHeading handles Android absolute alpha with screen rotation', () => {
  assert.equal(extractCompassHeading({ absolute: true, alpha: 270 }), 90)
  assert.equal(extractCompassHeading({ absolute: true, alpha: 0 }), 0)
  assert.equal(extractCompassHeading({ absolute: true, alpha: 270 }, 90), 180)
})

test('extractCompassHeading rejects relative orientation events', () => {
  assert.equal(extractCompassHeading({ absolute: false, alpha: 123 }), null)
  assert.equal(extractCompassHeading({ alpha: 123 }), null)
  assert.equal(extractCompassHeading({ absolute: true, alpha: null }), null)
})
