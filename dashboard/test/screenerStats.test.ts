import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  btcCorrelation,
  candleStats,
  closedOnly,
  fetchKlines,
  natr,
  parseKlines,
  spike,
  type Kline,
} from '../src/chart/screenerStats.ts'

const M5 = 300_000
const T0 = Date.UTC(2026, 11, 12, 12, 0, 0)
/** n candles from T0 every 5 minutes; close follows `closeAt`, high and low one either side, constant volume. */
const series = (n: number, closeAt: (i: number) => number, extra: Partial<Kline> = {}): Kline[] =>
  Array.from({ length: n }, (_, i) => ({
    openTime: T0 + i * M5,
    open: closeAt(i),
    high: closeAt(i) + 1,
    low: closeAt(i) - 1,
    close: closeAt(i),
    quoteVolume: 1000,
    trades: 10,
    ...extra,
  }))

test('parseKlines reads Binance rows by position and skips what does not read', () => {
  const k = parseKlines([
    [T0 + M5, '101', '103', '100', '102', '5', T0 + 2 * M5 - 1, '510', 42],
    [T0, '100', '102', '99', '101', '5', T0 + M5 - 1, '505', 40],
    ['x'],
    [T0, '1', '0.5', '1', '1', '1', 0, '1', 1], // high under low
  ])
  assert.equal(k.length, 2)
  assert.deepEqual(k[0], {
    openTime: T0,
    open: 100,
    high: 102,
    low: 99,
    close: 101,
    quoteVolume: 505,
    trades: 40,
  })
  assert.deepEqual(parseKlines({ code: -1121 }), [])
})

test('the candle still forming is left out', () => {
  const k = series(3, () => 100)
  assert.equal(closedOnly(k, M5, T0 + 3 * M5).length, 3)
  assert.equal(closedOnly(k, M5, T0 + 3 * M5 - 1).length, 2)
})

test('NATR: a steady true range of 2 on a price of 100 is 2%', () => {
  assert.equal(
    natr(
      series(30, () => 100),
      14,
    ),
    2,
  )
  assert.equal(
    natr(
      series(14, () => 100),
      14,
    ),
    null,
    'needs period + 1 candles',
  )
  // a gap counts: the true range reaches back to the previous close
  const k = series(15, (i) => (i < 14 ? 100 : 110))
  const tr = [...Array(13).fill(2), 11] // last candle: high 111 against previous close 100
  assert.ok(Math.abs(natr(k, 14)! - (tr.reduce((s, x) => s + x, 0) / 14 / 110) * 100) < 1e-9)
})

test('range, trades, volume and spikes over the period', () => {
  const k = series(21, (i) => 100 + i, { trades: 10, quoteVolume: 1000 })
  k[20] = { ...k[20], trades: 30, quoteVolume: 5000 }
  const s = candleStats(k, null, 20, M5, T0 + 21 * M5)
  // last 20 closed: closes 101..120, lows 100..119, highs 102..121
  assert.ok(Math.abs(s.rangePct! - ((121 - 100) / 100) * 100) < 1e-9)
  assert.equal(s.trades, 19 * 10 + 30)
  assert.equal(s.volume, 19 * 1000 + 5000)
  assert.equal(s.tradeSpike, 3)
  assert.equal(s.volumeSpike, 5)
  assert.equal(s.corr, null, 'no BTC candles, no correlation')
  assert.equal(spike([1, 1, 1], 3), null, 'needs period + 1 values')
  assert.equal(spike([0, 0, 5], 2), null, 'a zero base has no ratio')
})

test('correlation: moving with BTC is 1, against it −1; too few matched candles is null', () => {
  const wave = (i: number) => 100 * (1 + 0.01 * Math.sin(i))
  const btc = series(30, wave),
    with_ = series(30, (i) => 2 * wave(i)),
    against = series(30, (i) => 100 * (1 - 0.01 * Math.sin(i)))
  assert.ok(Math.abs(btcCorrelation(with_, btc, 14, M5)! - 1) < 1e-9)
  assert.ok(btcCorrelation(against, btc, 14, M5)! < -0.99)
  // BTC candles only for the last four: fewer than half the period matches
  assert.equal(btcCorrelation(with_, btc.slice(-4), 14, M5), null)
  // a coin that did not move has no correlation
  assert.equal(
    btcCorrelation(
      series(30, () => 5),
      btc,
      14,
      M5,
    ),
    null,
  )
})

test('candleStats on short history gives nulls, not numbers from too few candles', () => {
  const s = candleStats(
    series(5, () => 100),
    series(5, () => 100),
    14,
    M5,
    T0 + 5 * M5,
  )
  assert.deepEqual(s, {
    natr: null,
    rangePct: null,
    corr: null,
    trades: null,
    tradeSpike: null,
    volume: null,
    volumeSpike: null,
  })
})

test('fetchKlines asks for each market and leaves out the ones that fail', async () => {
  const urls: string[] = []
  const got = await fetchKlines(['BTCUSDT', 'NOPEUSDT', 'ETHUSDT'], '5m', 2, async (url) => {
    urls.push(url)
    if (url.includes('NOPE')) throw new Error('HTTP 400')
    return [[T0, '1', '2', '0.5', '1.5', '1', 0, '10', 3]]
  })
  assert.deepEqual([...got.keys()].sort(), ['BTCUSDT', 'ETHUSDT'])
  assert.ok(urls[0].endsWith('symbol=BTCUSDT&interval=5m&limit=99'))
})
