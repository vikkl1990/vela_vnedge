import { test } from 'node:test'
import assert from 'node:assert/strict'
import { binanceFor, parseBinanceDay, pct, sortRows, type ScreenerRow } from '../src/chart/screener.ts'

const row = (symbol: string, o: Partial<ScreenerRow> = {}): ScreenerRow => ({
  symbol,
  price: 1,
  ch5: null,
  ch15: null,
  ch60: null,
  change24hPct: 0,
  turnover24h: 0,
  tracked: false,
  tape5m: null,
  ...o,
})

test('moves rank by size whichever way they point, and unknown values sort last in both directions', () => {
  const rows = [row('AUSD', { ch5: 0.2 }), row('BUSD', { ch5: -1.5 }), row('CUSD'), row('DUSD', { ch5: 0.9 })]
  assert.deepEqual(
    sortRows(rows, 'ch5', true).map((r) => r.symbol),
    ['BUSD', 'DUSD', 'AUSD', 'CUSD'],
  )
  assert.deepEqual(
    sortRows(rows, 'ch5', false).map((r) => r.symbol),
    ['AUSD', 'DUSD', 'BUSD', 'CUSD'],
  )
  assert.deepEqual(
    sortRows(rows, 'symbol', false).map((r) => r.symbol),
    ['AUSD', 'BUSD', 'CUSD', 'DUSD'],
  )
})

test('tape columns use the five-minute window; Binance volume is matched through the USDT symbol', () => {
  const binance = parseBinanceDay([
    { symbol: 'BTCUSDT', quoteVolume: '7000000000', priceChangePercent: '3.2' },
    { symbol: 'ETHUSDT', quoteVolume: '900000000', priceChangePercent: '-1.1' },
    { symbol: 'BROKEN', quoteVolume: 'x', priceChangePercent: '1' },
    null,
  ])
  assert.equal(binance.size, 2)
  assert.deepEqual(binanceFor('BTCUSD', binance), { quoteVolume: 7e9, changePct: 3.2 })
  assert.equal(binanceFor('NOSUCHUSD', binance), null)
  const rows = [
    row('ETHUSD', { tracked: true, tape5m: { buy: 500, sell: 100, trades: 9, rangePct: 0.4 } }),
    row('BTCUSD', { tracked: true, tape5m: { buy: 100, sell: 100, trades: 30, rangePct: 0.1 } }),
    row('NEWUSD', { turnover24h: 5 }),
  ]
  assert.deepEqual(
    sortRows(rows, 'tapeVolume', true).map((r) => r.symbol),
    ['ETHUSD', 'BTCUSD', 'NEWUSD'],
  )
  assert.deepEqual(
    sortRows(rows, 'tapeTrades', true).map((r) => r.symbol),
    ['BTCUSD', 'ETHUSD', 'NEWUSD'],
  )
  assert.deepEqual(
    sortRows(rows, 'binance', true, binance).map((r) => r.symbol),
    ['BTCUSD', 'ETHUSD', 'NEWUSD'],
  )
  assert.equal(parseBinanceDay({ code: -1 }).size, 0, 'an error body is not a list')
})

test('percent labels carry their sign', () => {
  assert.equal(pct(1.238), '+1.24%')
  assert.equal(pct(-0.3), '−0.30%')
  assert.equal(pct(0), '0.00%')
  assert.equal(pct(null), '—')
})
