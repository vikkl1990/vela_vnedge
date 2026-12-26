import { test } from 'node:test'
import assert from 'node:assert/strict'
import { trendDistance, trendState } from '../src/lib/trendDesk.ts'

const levels = { day: 0, n: 2, entryHigh: 110, entryLow: 90, exitHigh: 105, exitLow: 95 }
const row = (bid: number, blocked: string | null = null) => ({
  symbol: 'ETHUSD',
  bid,
  ask: bid + 0.1,
  quoteAt: 0,
  levels,
  blocked,
})

test('distance is measured to the nearer 55-day level on the side an order would fill', () => {
  const up = trendDistance(row(108))!
  assert.deepEqual([up.side, +up.pct.toFixed(2)], ['long', 1.76])
  const down = trendDistance(row(92))!
  assert.deepEqual([down.side, +down.pct.toFixed(2)], ['short', 2.17])
  assert.equal(trendDistance(row(111))!.pct, 0, 'past the level reads as zero, never negative')
  assert.equal(trendDistance({ ...row(100), levels: null }), null)
  assert.equal(trendDistance({ ...row(100), bid: null }), null)
})

test('a coin reads as held, blocked with its reason, or waiting', () => {
  assert.deepEqual(trendState(row(100), [{ symbol: 'ETHUSD', side: 'short' }]), {
    label: 'Short',
    tone: 'danger',
  })
  assert.deepEqual(trendState(row(100, 'No fresh quote'), []), { label: 'No fresh quote', tone: 'warn' })
  assert.deepEqual(trendState(row(100), [{ symbol: 'BTCUSD', side: 'long' }]), {
    label: 'Waiting inside the range',
    tone: 'muted',
  })
})
