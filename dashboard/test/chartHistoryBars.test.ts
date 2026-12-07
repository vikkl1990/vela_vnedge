import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chartHistoryBars, DEFAULT_CHART_BARS } from '../src/chart/historyBars.ts'

test("a chart loads the bot's configured history, never Vela's shorter default", () => {
  assert.equal(chartHistoryBars(1000), 1000)
  assert.equal(chartHistoryBars(2000), 2000)
  assert.equal(chartHistoryBars(200), 200)
  assert.equal(chartHistoryBars(4000), 4000)
  assert.equal(chartHistoryBars(1500.7), 1500)
})

test('a missing or out-of-bounds value falls back to the bot default', () => {
  assert.equal(DEFAULT_CHART_BARS, 1000)
  for (const bad of [undefined, null, '1000', NaN, Infinity, 0, 199, 4001, -5])
    assert.equal(chartHistoryBars(bad), DEFAULT_CHART_BARS, String(bad))
})
