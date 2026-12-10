import { test, expect } from './fixtures'

test('ETH desk keeps paper fills, signals and chart on the selected scalp frame', async ({
  page,
  faults,
  writes,
}) => {
  void faults
  const seen = new Set<string>()
  for (const path of ['candles', 'journal', 'signals']) {
    await page.route('**/api/' + path + '?**', async (route) => {
      const q = new URL(route.request().url()).searchParams
      expect(q.get('symbol')).toBe('ETHUSD')
      const tf = q.get('tf')
      seen.add(path + ':' + tf)
      if (path === 'journal') {
        expect(q.get('book')).toBe('paper')
        const closed = q.get('status') === 'closed'
        expect(q.has('from')).toBe(closed)
        return route.fulfill({ json: { total: 0, rows: [], summary: { closed: 0, net: 0, winRate: null } } })
      }
      return route.fulfill({
        json:
          path === 'candles'
            ? [1, 2, 3].map((i) => ({
                time: i * 60000,
                open: 101,
                high: 103,
                low: 100,
                close: 102,
                volume: 7,
              }))
            : [],
      })
    })
  }
  await page.goto('/eth-scalping')
  await expect(page.getByRole('heading', { name: 'ETH scalping' })).toBeVisible()
  await expect(page.getByText('No ETHUSD signals recorded on 15m.')).toBeVisible()
  await page.getByRole('button', { name: '5m', exact: true }).click()
  await expect(page.getByText('No closed ETHUSD trades on 5m in the last 24 hours.')).toBeVisible()
  await expect(page.getByRole('img', { name: /ETHUSD, 3 price candles/ })).toBeVisible()
  await expect(page).toHaveURL(/tf=5m/)
  for (const tf of ['15m', '5m'])
    for (const path of ['candles', 'journal', 'signals']) expect(seen.has(path + ':' + tf)).toBe(true)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  expect(writes).toEqual([])
})

test('ETH operations shows degraded mirror details and scopes scanner runs', async ({
  page,
  faults,
  writes,
}) => {
  void faults
  await page.route('**/api/health', (route) =>
    route.fulfill({
      status: 503,
      json: {
        status: 'degraded',
        mode: 'paper',
        feed: { connected: true },
        runtime: { state: 'waiting', reason: 'Mirror delayed' },
        apiIsolation: { engineFresh: false, windowsReady: 4, windowsExpected: 6 },
        worker: { queued: 3 },
      },
    }),
  )
  await page.route('**/api/scanners/run-health?*', (route) =>
    route.fulfill({
      json: [
        {
          symbol: 'ETHUSD',
          tf: '5m',
          scannerId: 'eth-test',
          ok: 3,
          failed: 1,
          skipped: 0,
          lastError: 'ETH depth unavailable',
          lastFailAt: Date.now(),
        },
        { symbol: 'ETHUSD', tf: '15m', scannerId: 'other-frame', ok: 1, failed: 0, skipped: 0 },
        { symbol: 'SOLUSD', tf: '5m', scannerId: 'wrong-market', ok: 1, failed: 0, skipped: 0 },
      ],
    }),
  )
  await page.goto('/eth-scalping/operations?tf=5m')
  await expect(page.getByRole('alert')).toContainText('Engine degraded · Mirror delayed')
  await expect(page.getByText('4 / 6', { exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: 'eth-test' })).toHaveAttribute(
    'href',
    '/eth-scalping/chart?tf=5m&add=eth-test',
  )
  await expect(page.getByText('wrong-market')).toHaveCount(0)
  await expect(page.getByText('other-frame')).toHaveCount(0)
  expect(writes).toEqual([])
})

test('ETH journal and retreat evidence use the selected market and timeframe', async ({
  page,
  faults,
  writes,
}) => {
  void faults
  await page.route('**/api/journal?*', (route) => {
    const query = new URL(route.request().url()).searchParams
    expect(query.get('symbol')).toBe('ETHUSD')
    expect(query.get('tf')).toBe('5m')
    return route.fulfill({
      json: {
        total: 0,
        offset: 0,
        limit: 25,
        rows: [],
        summary: { closed: 0, net: 0, winRate: null, profitFactor: null, avgR: null, sumR: null },
      },
    })
  })
  await page.route('**/api/trade-monitor/retreat-evidence?*', (route) => {
    const query = new URL(route.request().url()).searchParams
    expect(query.get('search')).toBe('ETHUSD')
    expect(query.get('tf')).toBe('5m')
    const row = {
      tf: '5m',
      book: 0,
      policyId: 'policy-id',
      sourceHash: 'source-hash',
      rule: 'retreat-test',
      closed: 2,
      gaps: {},
      assessment: { controls: 0, triggers: 0, blockers: ['Depth gap'], reviewReady: false },
    }
    return route.fulfill({
      json: {
        totalGroups: 2,
        pageSize: 10,
        groups: [
          { ...row, key: 'yes', scanner: 'eth-research', symbol: 'ETHUSD' },
          { ...row, key: 'no', scanner: 'wrong-cohort', symbol: 'STETHUSD' },
        ],
      },
    })
  })
  await page.goto('/eth-scalping/journal?tf=5m&symbol=SOLUSD')
  await expect(page.getByLabel('Journal market')).toBeDisabled()
  await expect(page.getByLabel('Journal market')).toHaveValue('ETHUSD')
  await page.getByRole('link', { name: 'Research', exact: true }).click()
  await expect(page.getByText('eth-research')).toBeVisible()
  await expect(page.getByText('wrong-cohort')).toHaveCount(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  expect(writes).toEqual([])
})
