import { test, expect } from './fixtures'

test('Trend Paper shows the rule, each coin against its levels, positions and closed trades, and sends nothing', async ({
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
  const coins = [
    'ETHUSD',
    'BTCUSD',
    'SOLUSD',
    'XRPUSD',
    'DOGEUSD',
    'BNBUSD',
    'ADAUSD',
    'LINKUSD',
    'AVAXUSD',
    'LTCUSD',
  ]
  const levels = { day: 0, n: 98.8, entryHigh: 2449.6, entryLow: 1242.8, exitHigh: 1624.55, exitLow: 1303.85 }
  const position = {
    id: 2,
    symbol: 'BTCUSD',
    side: 'short',
    qty: 2,
    contractValue: 0.001,
    entryPrice: 40000,
    entryAt: at - 86_400_000,
    stop: 45800,
    n: 2900,
    fees: 0.047,
    funding: -0.01,
  }
  let fail = false
  await page.route('**/api/paper/desks/trend', (route) =>
    fail
      ? route.fulfill({ status: 503, json: { error: 'Trend Paper service unavailable or stale' } })
      : route.fulfill({
          json: {
            version: 1,
            desk: 'trend',
            mode: 'paper',
            at,
            servedAt: at,
            start: at - 7 * 86_400_000,
            initialEquity: 1000,
            balance: 998.2,
            equity: 999.4,
            rows: coins.map((symbol, i) => ({
              symbol,
              bid: i === 2 ? null : 1558.45,
              ask: i === 2 ? null : 1558.55,
              quoteAt: at,
              levels: i === 3 ? null : levels,
              blocked: i === 2 ? 'No fresh quote' : i === 3 ? 'Daily candles incomplete' : null,
            })),
            positions: [{ ...position, mark: 39400, unrealized: 1.2, exitAt: null }],
            trades: [
              {
                ...position,
                id: 1,
                symbol: 'ETHUSD',
                side: 'long',
                exitPrice: 1500,
                exitAt: at - 3_600_000,
                reason: 'stop',
                gross: -1.6,
                net: -1.8,
              },
            ],
            closed: 1,
            wins: 0,
            net: -1.8,
            errors: [],
          },
        }),
  )
  await page.goto('/desks/trend')
  await expect(page.getByRole('heading', { name: 'Trend Paper' })).toBeVisible()
  await expect(
    page.getByRole('navigation', { name: 'Trading desks' }).getByRole('link', { name: 'Trend Paper' }),
  ).toHaveAttribute('aria-current', 'page')
  await expect(page.getByText('Paper · running')).toBeVisible()
  await expect(page.getByText('not statistically proven')).toBeVisible()
  await expect(page.getByText('$998.20')).toBeVisible()
  // ETH is 20.3% above its 55-day low and 57.2% below its high: the nearer level is the low.
  await expect(page.getByText('20.3% down').first()).toBeVisible()
  await expect(page.getByText('No fresh quote')).toBeVisible()
  await expect(page.getByText('Daily candles incomplete')).toBeVisible()
  await expect(page.getByText('Waiting inside the range').first()).toBeVisible()
  await expect(page.getByText('Stop (2N)')).toBeVisible()
  await expect(page.getByText('−$1.80').first()).toBeVisible()
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  // A service that stops reporting is said to have stopped; the last figures are not presented as current.
  fail = true
  await expect(page.getByText('Service not reporting')).toBeVisible({ timeout: 15_000 })
  expect(writes).toEqual([])
})
