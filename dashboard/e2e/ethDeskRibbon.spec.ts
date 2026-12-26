import { test, expect } from './fixtures'

test('the desk ribbon shows the wallet, the all-time drawdown and loss-limit use, and tiles name their frame', async ({
  page,
  faults,
  isMobile,
}) => {
  void faults
  if (isMobile) await page.setViewportSize({ width: 390, height: 844 })
  await page.route('**/api/config', (route) =>
    route.fulfill({
      json: {
        runtimeProfile: 'eth-scalping',
        symbols: ['ETHUSD'],
        timeframes: ['1m', '3m', '5m', '15m', '30m', '1h', '4h'],
        execution: { mode: 'paper' },
        paper: {},
        scanners: {},
        ethScannerPaper: { minMarginUsd: 50 },
      },
    }),
  )
  const at = Date.now()
  await page.route('**/api/risk', (route) =>
    route.fulfill({
      json: {
        at,
        enabled: true,
        halted: false,
        haltReason: null,
        manualHalt: null,
        drawdownLock: {
          limitPct: 15,
          peak: 544.56,
          anchoredAt: at - 3_600_000,
          drawdownPct: 5.02,
          locked: null,
        },
        equity: 517.21,
        peakEquity: 1167.54,
        drawdownPct: 55.7,
        leverageMult: 1,
        day: {
          start: at,
          startEquity: 556.4,
          pnl: -39.19,
          pnlPct: -7.04,
          limitPct: 30,
          tripped: false,
          trippedAt: null,
        },
        week: {
          start: at,
          startEquity: 792.78,
          pnl: -275.57,
          pnlPct: -34.76,
          limitPct: 45,
          tripped: false,
          trippedAt: null,
        },
        ethPortfolio: {
          independentSides: true,
          wallet: 519.41,
          openMargin: 456.33,
          pendingMargin: 0,
          pendingFees: 0,
          available: 60.87,
          gross: 2281.66,
          net: 1752.9,
          long: 2017.28,
          short: 264.38,
        },
        positions: {
          open: 9,
          pending: 0,
          max: null,
          bySymbol: {},
          byScanner: {},
          maxPerSymbol: null,
          maxPerScanner: null,
        },
        scanners: {},
        rejections: [],
      },
    }),
  )
  await page.goto('/eth-scalping?tf=5m')
  const ribbon = page.getByRole('link', { name: 'Account risk and readiness' })
  await expect(ribbon).toContainText('Wallet $519.41')
  await expect(ribbon).toContainText('Drawdown lock 5.0% of 15%')
  // The lock's high restarted at $544; the account's own high did not.
  await expect(ribbon).toContainText('Below all-time high 55.7%')
  await expect(ribbon).toContainText('Loss limits · day 7.0% of 30% · week 34.8% of 45%')
  // The week has used more than two thirds of its limit: marked, in words and colour.
  await expect(ribbon.locator('b.loss', { hasText: '34.8% of 45%' })).toBeVisible()
  await expect(ribbon.locator('b.loss', { hasText: '7.0% of 30%' })).toHaveCount(0)
  const stats = page
    .getByRole('group', { name: 'Paper performance' })
    .or(page.locator('dl[aria-label="Paper performance"]'))
  for (const label of [
    'Net after fees · 5m · 24h',
    'Closed · 5m · 24h',
    'Win rate · 5m · 24h',
    'Fees · 5m · closed 24h',
  ])
    await expect(stats.first()).toContainText(label, { ignoreCase: true })
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: test.info().outputPath('ribbon.png') })
})
