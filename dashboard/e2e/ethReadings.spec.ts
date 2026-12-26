import { test, expect } from './fixtures'

test('market readings come from the engine, and the removed Binance terminal makes no outside request', async ({
  page,
  faults,
  writes,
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
      },
    }),
  )
  const at = Date.now()
  await page.route('**/api/paper/eth/readings', (route) =>
    route.fulfill({
      json: {
        at,
        closedAt: at - 20_000,
        price: 1554.9,
        rangePct: { m5: 0.31, m15: 0.58, h1: 1.6, h3: null },
        volume15m: 113400,
        volumeGrowthPct: 160.79,
        natrPct: { m1: 0.17, m5: 0.32 },
        day: { toHighPct: 4.61, toLowPct: 0.22, changePct: -0.59 },
        funding: { ratePct: 0.00564, predictedRatePct: null, nextAt: at + 90 * 60_000, at },
        book: null,
      },
    }),
  )
  const outside: string[] = []
  page.on('request', (r) => {
    if (/binance/i.test(r.url())) outside.push(r.url())
  })
  // The old terminal address now opens the Delta market scanner.
  await page.goto('/eth-scalping/control')
  const panel = page.getByRole('region', { name: 'ETHUSD market readings' })
  await expect(panel).toContainText('Delta India')
  const value = (name: string) =>
    panel.locator('div', { has: page.getByText(name, { exact: true }) }).locator('dd')
  await expect(value('Range 15m')).toHaveText('0.58%')
  await expect(value('Range 3h')).toHaveText('–') // a window with a gap is not estimated
  await expect(value('Volume growth')).toHaveText('+160.8%')
  await expect(value('Change 24h')).toHaveText('−0.59%')
  await expect(value('Funding · 8h')).toContainText('next in 90 min')
  await expect(value('Spread')).toHaveText('–')
  await expect(
    page.getByRole('navigation', { name: 'ETH workspace' }).getByRole('link', { name: 'Live terminal' }),
  ).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  expect(outside).toEqual([])
  expect(writes).toEqual([])
})
