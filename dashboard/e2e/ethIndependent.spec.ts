import { test, expect } from './fixtures'

test('ETH Paper shows long and short legs with gross exposure and one shared margin total', async ({
  page,
  faults,
  writes,
}) => {
  void faults
  await page.route('**/api/config', (r) =>
    r.fulfill({
      json: {
        runtimeProfile: 'eth-scalping',
        execution: { mode: 'paper' },
        risk: {},
        paper: {},
        symbols: ['ETHUSD'],
        timeframes: ['1m', '3m', '5m', '15m', '30m'],
        scanners: {},
      },
    }),
  )
  await page.route('**/api/risk', (r) =>
    r.fulfill({
      json: {
        enabled: true,
        halted: false,
        day: { tripped: false },
        week: { tripped: false },
        ethPortfolio: {
          independentSides: true,
          long: 520,
          short: 250,
          gross: 770,
          net: 270,
          openMargin: 154,
          pendingMargin: 0,
          pendingFees: 0,
          available: 846,
          wallet: 1000,
        },
      },
    }),
  )
  await page.goto('/eth-scalping/operations?tf=5m&tool=diagnostics')
  await expect(page.getByText('Independent by scanner and timeframe')).toBeVisible()
  await expect(page.getByText('Long and short', { exact: true })).toBeVisible()
  await expect(page.getByText('$770.00 / $270.00', { exact: true })).toBeVisible()
  await expect(page.getByText('$520.00 / $250.00', { exact: true }).first()).toBeVisible()
  await expect(page.getByText(/conflicts blocked/)).toHaveCount(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  expect(writes).toEqual([])
})
