import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  TapeBuckets,
  binanceSymbol,
  buildLadder,
  buyShare,
  compact,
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
