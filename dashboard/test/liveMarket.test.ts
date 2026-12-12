import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  TapeBuckets,
  binanceSymbol,
  buildLadder,
  buyShare,
  compact,
  findDensities,
  markLargePrints,
  gapBps,
  spreadBps,
  windowLabel,
} from '../src/chart/liveMarket.ts'

const NOW = Date.UTC(2026, 11, 12, 16, 0, 0)

test('tape rows sum aggressor volume inside each window and drop what has aged out', () => {
  const t = new TapeBuckets()
  t.add(NOW - 2000, 'buy', 1000, NOW)
  t.add(NOW - 3000, 'sell', 400, NOW)
  t.add(NOW - 20_000, 'buy', 500, NOW)
  t.add(NOW - 100_000, 'sell', 700, NOW)
  t.add(NOW - 400_000, 'buy', 9999, NOW)
  const r = Object.fromEntries(t.rows(NOW).map((x) => [x.seconds, x]))
  assert.deepEqual([r[5].buy, r[5].sell, r[5].buyTrades, r[5].sellTrades], [1000, 400, 1, 1])
  assert.deepEqual([r[30].buy, r[30].sell], [1500, 400])
  assert.deepEqual([r[120].buy, r[120].sell], [1500, 1100])
  assert.equal(r[300].buy, 1500, 'a print older than five minutes is not kept')
  assert.equal(t.rows(NOW + 10_000)[0].buy, 0)
  assert.equal(buyShare(r[5]), 1000 / 1400)
  assert.equal(buyShare({ buy: 0, sell: 0 }), null)
})

test('the ladder is in quote currency, best level first, and marks a resting order far above its side', () => {
  // Delta: contracts of 0.001 BTC; one bid holds ten times its neighbours
  const bids: Array<[number, number]> = [
    [99, 100],
    [100, 100],
    [98, 1000],
    [97, 100],
    [96, 0],
  ]
  const asks: Array<[number, number]> = [
    [103, 100],
    [101, 100],
    [102, 100],
    [104, 100],
  ]
  const l = buildLadder(bids, asks, 0.001, 12)
  assert.deepEqual(
    l.bids.map((x) => x.price),
    [100, 99, 98, 97],
  )
  assert.deepEqual(
    l.asks.map((x) => x.price),
    [101, 102, 103, 104],
  )
  assert.equal(l.bids[0].value, 10)
  assert.equal(l.bids[2].value, 98)
  assert.deepEqual(
    l.bids.map((x) => x.large),
    [false, false, true, false],
  )
  assert.ok(l.asks.every((x) => !x.large))
  assert.equal(l.bids[2].bar, 1, 'the largest level sets the bar scale for both sides')
  assert.ok(Math.abs(l.bidTotal - (10 + 9.9 + 98 + 9.7)) < 1e-9)
  assert.equal(buildLadder(bids, asks, 0.001, 2).bids.length, 2)
  // four times the median but a sliver of the side: not a large order
  const dust: Array<[number, number]> = [
    [100, 1],
    [99, 1],
    [98, 5],
    [97, 1],
    [96, 60],
    [95, 1],
  ]
  assert.deepEqual(
    buildLadder(dust, asks, 1, 12).bids.map((x) => x.large),
    [false, false, false, false, true, false],
  )
})

test('venue gap, spread, symbol mapping and labels', () => {
  assert.equal(binanceSymbol('BTCUSD'), 'BTCUSDT')
  assert.equal(binanceSymbol('1000PEPEUSD'), '1000PEPEUSDT')
  assert.equal(binanceSymbol('BTC-PERP'), null)
  const delta = { bid: 100.09, ask: 100.11 },
    binance = { bid: 99.99, ask: 100.01 }
  assert.ok(Math.abs(gapBps(delta, binance)! - 10) < 1e-6, 'Delta 10 bps above Binance')
  assert.equal(gapBps({ bid: null, ask: 1 }, binance), null)
  assert.ok(Math.abs(spreadBps(binance)! - 2) < 1e-6)
  assert.equal(compact(1_234_567), '1.23M')
  assert.equal(compact(45_300), '45.3K')
  assert.equal(compact(950), '950')
  assert.equal(compact(null), '—')
  assert.equal(windowLabel(5), '5s')
  assert.equal(windowLabel(120), '2m')
})

test('large prints stand out against both the median and the mean of the log', () => {
  const prints = Array.from({ length: 12 }, (_, i) => ({
    at: 12 - i,
    price: 100,
    value: i === 3 ? 5000 : i === 7 ? 1100 : 100,
    side: 'buy' as const,
  }))
  const marked = markLargePrints(prints)
  assert.deepEqual(
    marked.map((p) => p.large),
    prints.map((_, i) => i === 3),
    '1,100 is eleven times the median but under twice the mean (1,200) once 5,000 is in the log',
  )
  assert.equal(marked[0].at, 12)
  assert.ok(
    markLargePrints(prints.slice(0, 5)).every((p) => !p.large),
    'too few prints to judge',
  )
})

test('densities: large levels near the mid on either side, with minutes of volume, largest first', () => {
  const bids: Array<[number, number]> = [
    [99.9, 10],
    [99.8, 10],
    [99.7, 10],
    [99.6, 200],
    [99.5, 10],
    [90, 30],
  ]
  const asks: Array<[number, number]> = [
    [100.1, 10],
    [100.2, 10],
    [100.3, 80],
    [100.4, 10],
    [100.5, 10],
  ]
  const d = findDensities('XUSD', 'delta', bids, asks, 0.1, { volume24h: 144_000 })
  assert.deepEqual(
    d.map((x) => [x.side, x.price]),
    [
      ['bid', 99.6],
      ['ask', 100.3],
    ],
  )
  // the bid side's typical level: the median of all six (none is under 2% of the largest), 99.8 × 10 and 99.9 × 10
  assert.ok(Math.abs(d[0].x - (99.6 * 200) / ((99.8 * 10 + 99.9 * 10) / 2)) < 1e-9)
  assert.ok(Math.abs(d[0].value - 99.6 * 200 * 0.1) < 1e-9)
  assert.ok(Math.abs(d[0].distPct - 0.4) < 1e-9)
  assert.ok(Math.abs(d[0].minutes! - (99.6 * 200 * 0.1) / 100) < 1e-9, '144,000 a day is 100 a minute')
  assert.equal(findDensities('XUSD', 'delta', bids, asks, 0.1)[0].minutes, null)
  // a book padded with dust: the real levels are not all "large"; nor is a ladder that grows away from the price
  const ladder: Array<[number, number]> = [
    [99.9, 80],
    [99.8, 88],
    [99.7, 97],
    [99.6, 107],
    [99.5, 117],
  ]
  assert.deepEqual(
    findDensities(
      'XUSD',
      'delta',
      ladder,
      [
        [100.1, 80],
        [100.2, 88],
        [100.3, 97],
        [100.4, 107],
        [100.5, 117],
      ],
      1,
    ),
    [],
  )
  const dusty: Array<[number, number]> = [
    [99.9, 1000],
    [99.8, 1],
    [99.7, 1100],
    [99.6, 1],
    [99.5, 900],
    [99.4, 1],
  ]
  const flat: Array<[number, number]> = [
    [100.1, 10],
    [100.2, 10],
    [100.3, 10],
    [100.4, 10],
    [100.5, 10],
  ]
  assert.deepEqual(findDensities('XUSD', 'delta', dusty, flat, 1), [])
  assert.deepEqual(findDensities('XUSD', 'delta', [], asks, 1), [])
  assert.deepEqual(findDensities('XUSD', 'delta', [[101, 1]], [[100, 1]], 1), [], 'a crossed book has no mid')
})
