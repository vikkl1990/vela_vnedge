import { test } from 'node:test'
import assert from 'node:assert/strict'
import { densityOverlayOutput, type DensityOverlayPayload } from '../src/chart/densityOverlay.ts'

const MIN = 60_000
const bars = Array.from({ length: 10 }, (_, i) => ({ time: 1_000 * MIN + i * MIN }))
const ctx = { id: 'dn', symbol: 'delta:BTCUSD', bars: () => bars } as unknown as Parameters<
  typeof densityOverlayOutput
>[0]
const line = (
  o: Partial<DensityOverlayPayload['lines'][number]> = {},
): DensityOverlayPayload['lines'][number] => ({
  key: 'k',
  venue: 'delta',
  side: 'bid',
  price: 100,
  value: 3_600_000,
  band: 'medium',
  first: 1_004 * MIN + 30_000,
  age: '20 min',
  ...o,
})

test('a density line starts at the bar it was first seen in and runs right', () => {
  const out = densityOverlayOutput(ctx, { symbol: 'BTCUSD', lines: [line()] })
  assert.equal(out.lines!.length, 1)
  const l = out.lines![0]
  assert.equal(l.x1, 1_004 * MIN)
  assert.equal(l.x2, 1_010 * MIN)
  assert.equal(l.extend, 'right')
  assert.equal(l.style, 'solid')
  assert.equal(l.width, 2)
  assert.match(out.labels![0].text, /Delta bid \$3\.60M medium · 20 min/)
})

test('binance lines are dashed and translucent; an order older than the history starts at the first bar', () => {
  const out = densityOverlayOutput(ctx, {
    symbol: 'BTCUSD',
    lines: [line({ venue: 'binance', first: 0, band: 'large' })],
  })
  const l = out.lines![0]
  assert.equal(l.style, 'dashed')
  assert.ok(l.color.endsWith('b3'))
  assert.equal(l.x1, bars[0].time)
  assert.equal(l.width, 3)
})

test('another market, a bad price or an unknown band draws nothing', () => {
  assert.equal(densityOverlayOutput(ctx, { symbol: 'ETHUSD', lines: [line()] }).lines!.length, 0)
  const out = densityOverlayOutput(ctx, {
    symbol: 'BTCUSD',
    lines: [line({ price: 0 }), line({ band: 'huge' as never })],
  })
  assert.equal(out.lines!.length, 0)
})
