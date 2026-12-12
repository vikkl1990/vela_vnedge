import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_BANDS,
  ageLabel,
  densityBand,
  densityBase,
  emptyAges,
  formatOverrides,
  orderKey,
  parseOverrides,
  roundness,
  updateAges,
} from '../src/chart/densities.ts'
import type { Density } from '../src/chart/liveMarket.ts'

const T0 = Date.UTC(2026, 11, 12, 16, 0, 0)
const d = (symbol: string, price: number, venue: Density['venue'] = 'delta'): Density => ({
  symbol,
  venue,
  side: 'bid',
  price,
  value: 1e6,
  distPct: 0.5,
  x: 3,
  minutes: 2,
})

test('the base is minutes of volume, a fixed value, or a per-coin override', () => {
  assert.equal(densityBase('BTCUSD', 1440e6, DEFAULT_BANDS), 1e6, 'one minute of $1.44B a day')
  assert.equal(densityBase('BTCUSD', null, DEFAULT_BANDS), null, 'auto without a volume has no base')
  assert.equal(densityBase('BTCUSD', null, { ...DEFAULT_BANDS, mode: 'manual' }), 300_000)
  assert.equal(densityBase('BTCUSD', 1440e6, { ...DEFAULT_BANDS, overrides: { BTCUSD: 5e6 } }), 5e6)
})

test('bands follow the multiples of the base, as in the 300K example: 600K, 1.05M, 1.5M', () => {
  const m = DEFAULT_BANDS.multipliers
  assert.equal(densityBand(599_999, 300_000, m), null)
  assert.equal(densityBand(600_000, 300_000, m), 'small')
  assert.equal(densityBand(1_050_000, 300_000, m), 'medium')
  assert.equal(densityBand(1_500_000, 300_000, m), 'large')
  assert.equal(densityBand(1e9, null, m), null)
})

test('round prices: two significant digits, or the half step between them', () => {
  assert.equal(roundness(97_000), 'round')
  assert.equal(roundness(97_500), 'half')
  assert.equal(roundness(97_100), null)
  assert.equal(roundness(3_400), 'round')
  assert.equal(roundness(3_450), 'half')
  assert.equal(roundness(2.1), 'round')
  assert.equal(roundness(2.15), 'half')
  assert.equal(roundness(2.13), null)
  assert.equal(roundness(0.0821), null)
  assert.equal(roundness(0.082), 'round')
  assert.equal(roundness(100_000), 'round')
  assert.equal(roundness(0), null)
})

test('per-coin overrides read with K, M and B, and skip what does not read', () => {
  const o = parseOverrides('btcusd=5M, ETHUSD: 800k; SOLUSD=$1.5m, junk, XRPUSD=-3')
  assert.deepEqual(o, { BTCUSD: 5e6, ETHUSD: 8e5, SOLUSD: 1.5e6 })
  assert.equal(formatOverrides(o), 'BTCUSD=5M, ETHUSD=800K, SOLUSD=1.5M')
})

test('ages: an order present at the first read is at least as old; a new one dates from its first read', () => {
  const read = ['delta|BTCUSD']
  let s = updateAges(emptyAges(), read, [d('BTCUSD', 97_000)], T0, 45_000)
  assert.equal(s.orders[orderKey(d('BTCUSD', 97_000))].atStart, true)
  s = updateAges(s, read, [d('BTCUSD', 97_000), d('BTCUSD', 96_500)], T0 + 15_000, 45_000)
  const fresh = s.orders[orderKey(d('BTCUSD', 96_500))]
  assert.deepEqual(fresh, { first: T0 + 15_000, last: T0 + 15_000, atStart: false })
  assert.equal(ageLabel(s.orders[orderKey(d('BTCUSD', 97_000))], T0 + 5 * 60_000), '≥ 5 min')
  assert.equal(ageLabel(fresh, T0 + 15_000 + 65 * 60_000), '1 h 05')
})

test('ages: a short gap keeps an order; a long one forgets it; a failed read forgets nothing', () => {
  const read = ['delta|BTCUSD']
  const k = orderKey(d('BTCUSD', 97_000))
  let s = updateAges(emptyAges(), read, [d('BTCUSD', 97_000)], T0, 45_000)
  s = updateAges(s, read, [], T0 + 15_000, 45_000)
  assert.ok(s.orders[k], 'missing once, within the grace')
  s = updateAges(s, read, [d('BTCUSD', 97_000)], T0 + 30_000, 45_000)
  assert.equal(s.orders[k].first, T0, 'came back: the same order')
  s = updateAges(s, [], [], T0 + 60_000, 45_000)
  assert.ok(s.orders[k], 'a read that left this market out does not drop it')
  s = updateAges(s, read, [], T0 + 80_000, 45_000)
  assert.equal(s.orders[k], undefined, 'gone for 50 s: pulled')
  // the market unread for longer than the grace starts afresh
  s = updateAges(s, read, [d('BTCUSD', 97_000)], T0 + 200_000, 45_000)
  assert.equal(s.orders[k].atStart, true)
  assert.equal(s.orders[k].first, T0 + 200_000)
})

test('ages: venues and markets are tracked apart', () => {
  let s = updateAges(emptyAges(), ['delta|BTCUSD'], [d('BTCUSD', 97_000)], T0, 45_000)
  s = updateAges(s, ['binance|BTCUSD'], [d('BTCUSD', 97_000, 'binance')], T0 + 15_000, 45_000)
  assert.equal(s.orders[orderKey(d('BTCUSD', 97_000))].first, T0)
  assert.equal(s.orders[orderKey(d('BTCUSD', 97_000, 'binance'))].first, T0 + 15_000)
})

test('ages: an order missing from reads that keep coming is dropped once past the grace', () => {
  const read = ['delta|ETHUSD']
  const k = orderKey(d('ETHUSD', 3_400))
  let s = updateAges(emptyAges(), read, [d('ETHUSD', 3_400)], T0, 45_000)
  for (const t of [15_000, 30_000, 45_000]) s = updateAges(s, read, [], T0 + t, 45_000)
  assert.ok(s.orders[k], 'exactly at the grace: kept')
  s = updateAges(s, read, [], T0 + 60_000, 45_000)
  assert.equal(s.orders[k], undefined)
  assert.equal(s.markets['delta|ETHUSD'].since, T0, 'the market itself kept being read')
})
