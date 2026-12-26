import { test } from 'node:test'
import assert from 'node:assert/strict'
import { belowHigh, lossUse } from '../src/lib/deskRibbon.ts'

test('loss-limit use is the loss against its limit, and warns from two thirds', () => {
  assert.deepEqual(lossUse({ pnlPct: -7.04, limitPct: 30, tripped: false }), {
    text: '7.0% of 30%',
    warn: false,
  })
  assert.deepEqual(lossUse({ pnlPct: -34.76, limitPct: 45, tripped: false }), {
    text: '34.8% of 45%',
    warn: true,
  })
  assert.deepEqual(lossUse({ pnlPct: -29.9, limitPct: 45, tripped: false })!.warn, false)
  assert.deepEqual(lossUse({ pnlPct: 3.2, limitPct: 30, tripped: false }), {
    text: '0.0% of 30%',
    warn: false,
  })
  assert.deepEqual(lossUse({ pnlPct: -31, limitPct: 30, tripped: true }), {
    text: 'Limit reached',
    warn: true,
  })
})

test('no limit, or no reading, shows nothing', () => {
  assert.equal(lossUse(undefined), null)
  assert.equal(lossUse({ pnlPct: -5, limitPct: 0, tripped: false }), null)
  assert.equal(lossUse({ pnlPct: NaN, limitPct: 30, tripped: false }), null)
})

test('the account is measured against its all-time high, never above it', () => {
  assert.equal(belowHigh(517.21, 1167.54)!.toFixed(1), '55.7')
  assert.equal(belowHigh(1200, 1167.54), 0)
  assert.equal(belowHigh(undefined, 1167.54), null)
  assert.equal(belowHigh(517, 0), null)
})
