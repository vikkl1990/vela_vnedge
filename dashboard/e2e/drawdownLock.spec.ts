import { test, expect } from './fixtures'

test('Operations shows the drawdown lock and unlocks it only after confirmation', async ({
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
        risk: { enabled: true, drawdownLockPct: 15 },
      },
    }),
  )
  const at = Date.now()
  let locked = true
  const posts: string[] = []
  const risk = () => ({
    at,
    enabled: true,
    halted: locked,
    haltReason: locked ? 'drawdown lock' : null,
    manualHalt: null,
    drawdownLock: {
      limitPct: 15,
      peak: locked ? 531.6 : 450,
      anchoredAt: at - 3_600_000,
      drawdownPct: locked ? 15.4 : 0,
      locked: locked ? { at: at - 60_000, equity: 450, drawdownPct: 15.4 } : null,
    },
    equity: 450,
    peakEquity: 1000,
    drawdownPct: 55,
    leverageMult: 1,
    day: { limitPct: 30, tripped: false },
    week: { limitPct: 45, tripped: false },
    positions: {
      open: 0,
      pending: 0,
      max: null,
      bySymbol: {},
      byScanner: {},
      maxPerSymbol: null,
      maxPerScanner: null,
    },
    scanners: {},
    rejections: [],
  })
  await page.route('**/api/risk', (route) => route.fulfill({ json: risk() }))
  await page.route('**/api/risk/drawdown-unlock', (route) => {
    posts.push(route.request().method())
    locked = false
    return route.fulfill({ json: risk() })
  })
  await page.goto('/eth-scalping/operations?tf=15m')
  await expect(page.getByRole('status').filter({ hasText: 'Drawdown lock active' })).toBeVisible()
  const fact = page.locator('.kv-list div', { has: page.getByText('Drawdown lock', { exact: true }) })
  await expect(fact).toContainText('Equity fell 15.4% from $531.60')
  await expect(fact).toContainText('open trades still exit')
  await fact.getByRole('button', { name: 'Unlock entries' }).click()
  expect(posts).toEqual([]) // nothing is sent before the operator confirms
  await page.getByRole('button', { name: 'Unlock', exact: true }).click()
  await expect(fact).toContainText('Locks at 15% below $450.00 · now 0.0% below')
  expect(posts).toEqual(['POST'])
  await expect(page.getByRole('status').filter({ hasText: 'Drawdown lock active' })).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})
