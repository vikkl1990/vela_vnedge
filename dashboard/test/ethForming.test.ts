import test from 'node:test'
import assert from 'node:assert/strict'
import { currentPreview, previewWindow, formingAlert } from '../src/lib/ethForming.ts'

const time = 1797356700000,
  tf = '1m',
  scannerId = 'live-eth'
const bar = { time, open: 1400, high: 1402, low: 1399, close: 1401, volume: 5 }
const at = time + 1200
const p = { scannerId, tf, time, at, price: bar.close, message: 'candidate' }
test('forming alerts are scoped, expire between ticks and cannot cross the close', () => {
  assert.ok(currentPreview(p, tf, [scannerId], at + 1000))
  assert.ok(!currentPreview(p, tf, [], at))
  assert.ok(!currentPreview(p, '5m', [scannerId], at))
  assert.ok(!currentPreview(p, tf, [scannerId], at + 15000))
  assert.ok(!currentPreview(p, tf, [scannerId], at - 1))
  assert.ok(!currentPreview({ ...p, at: time + 59000 }, tf, [scannerId], time + 60000))
})
test('a 1000 bar preview requires continuous history and an actual current bar', () => {
  const bars = Array.from({ length: 999 }, (_, i) => ({ ...bar, time: time - (999 - i) * 60000 }))
  const o = { scannerId, at, bar, tf }
  assert.equal(previewWindow(bars, o)?.at(-1), bar)
  assert.equal(previewWindow(bars.slice(1), o), null)
  assert.equal(previewWindow(bars, { ...o, at: time + 60000 }), null)
  bars[42].time += 60000
  assert.equal(previewWindow(bars, o), null)
})
test('old alerts, duplicate titles and missing information never produce a new setup', () => {
  const old = { bar_index: 998, message: 'Old short' }
  const info = { bar_index: 999, title: { title: 'Context only' } }
  assert.equal(formingAlert([old], 999), null)
  assert.equal(formingAlert([old, info, info], 999), 'Context only')
})

import { fourBarFrames } from '../src/lib/ethForming.ts'
test('derived Synapse frames align to UTC and never pad a partial bucket or skip a gap', () => {
  const bars = Array.from({ length: 8 }, (_, i) => ({
    ...bar,
    time: (i + 2) * 60000,
    high: 1402 + i,
    volume: i + 1,
  }))
  const result = fourBarFrames(bars, 60000)
  assert.deepEqual(
    result.map((b) => [b.time, b.high, b.volume]),
    [
      [240000, 1407, 18],
      [480000, 1409, 15],
    ],
  )
  assert.equal(bars[2].high, 1404)
  assert.throws(() =>
    fourBarFrames(
      bars.filter((_, i) => i !== 4),
      60000,
    ),
  )
})
import { contextFrames, contextStart } from '../src/lib/ethForming.ts'
test('Delta ETH context builds UTC hours, days, Monday weeks and calendar quarters from 30m', () => {
  const at = Date.UTC(2026, 11, 16, 14, 14)
  const from = contextStart('3M', at)
  assert.equal(from, Date.UTC(2026, 6, 1))
  const rows = Array.from({ length: 1 + Math.floor((at - from) / 1800000) }, (_, i) => ({
    ...bar,
    time: from + 1800000 * i,
    volume: 1,
  }))
  assert.deepEqual(
    contextFrames('3M', rows, at).map((c) => c.time),
    [from, Date.UTC(2026, 9, 1)],
  )
  assert.equal(contextFrames('1M', rows, at).at(-1)?.time, Date.UTC(2026, 11, 1))
  assert.equal(contextFrames('1w', rows, at).at(-1)?.time, Date.UTC(2026, 11, 14))
  assert.equal(contextFrames('1d', rows, at).at(-2)?.volume, 48)
  assert.equal(contextFrames('4h', rows, at).at(-1)?.volume, 5)
  assert.throws(() => contextFrames('4h', rows.slice(0, -1), at))
  assert.throws(() =>
    contextFrames(
      '1h',
      rows.filter((_, i) => i !== 33),
      at,
    ),
  )
})
