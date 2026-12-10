import { readFileSync } from 'node:fs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { PineTS } from 'pinets'

const fixtureDay = Date.UTC(2026, 11, 1)
const tf = 15 * 60_000
const bars = Array.from({ length: 80 }, (_, index) => {
  const openTime = fixtureDay + index * tf
  const close = 2700 + index * 0.5
  return {
    openTime,
    closeTime: openTime + tf - 1,
    open: close - 1,
    close,
    high: close + 1,
    low: close - 2,
    volume: 100,
  }
})
for (const [file, plots] of [
  ['ethTrend.pine', ['Fast EMA', 'Slow EMA']],
  ['ethAtr.pine', ['Upper ATR band', 'Lower ATR band']],
] as const) {
  test(file + ' plots two finite values on ETH 15m candles', async () => {
    const source = readFileSync(new URL('../src/chart/pine/' + file, import.meta.url), 'utf8')
    const output = await new PineTS(bars, 'ETHUSD', '15').run(source)
    for (const plot of plots) assert.ok(Number.isFinite(output.plots[plot]?.data.at(-1)?.value), plot)
  })
}
