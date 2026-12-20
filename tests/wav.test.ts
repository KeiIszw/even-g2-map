/**
 * WAV エンコーダ（src/wav.ts）の単体テスト。
 * 16kHz s16le mono PCM から正しい RIFF WAVE ヘッダとペイロードが生成されることを検証する。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { concatPcmChunks, encodePcmToWav, estimatePcmDurationSeconds } from '../src/wav.ts'

test('concatPcmChunks concatenates multiple Uint8Array chunks in order', () => {
  const merged = concatPcmChunks([new Uint8Array([1, 2]), new Uint8Array([3, 4, 5])])
  assert.deepEqual([...merged], [1, 2, 3, 4, 5])
})

test('encodePcmToWav produces valid 44-byte RIFF WAVE header for 16kHz mono s16le', () => {
  const pcm = new Uint8Array([0x10, 0x00, 0x20, 0x00, 0x30, 0x00, 0x40, 0x00])
  const wav = encodePcmToWav(pcm)
  assert.equal(wav.byteLength, 44 + pcm.byteLength)

  const ascii = (start: number, len: number) =>
    String.fromCharCode(...wav.slice(start, start + len))
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)

  assert.equal(ascii(0, 4), 'RIFF')
  assert.equal(view.getUint32(4, true), 36 + pcm.byteLength)
  assert.equal(ascii(8, 4), 'WAVE')
  assert.equal(ascii(12, 4), 'fmt ')
  assert.equal(view.getUint16(20, true), 1) // PCM
  assert.equal(view.getUint16(22, true), 1) // mono
  assert.equal(view.getUint32(24, true), 16_000) // sampleRate
  assert.equal(view.getUint32(28, true), 32_000) // byteRate
  assert.equal(view.getUint16(34, true), 16) // bitsPerSample
  assert.equal(ascii(36, 4), 'data')
  assert.equal(view.getUint32(40, true), pcm.byteLength)
  assert.deepEqual([...wav.slice(44)], [...pcm])
})

test('estimatePcmDurationSeconds calculates 1 second for 32000 bytes', () => {
  assert.equal(estimatePcmDurationSeconds(32_000), 1)
  assert.equal(estimatePcmDurationSeconds(16_000), 0.5)
})
