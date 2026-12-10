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
        // 5m holds one open and one closed paper trade; the other frames hold none.
        const row = {
          id: closed ? 7 : 8,
          book: 'paper',
          status: closed ? 'closed' : 'open',
          scannerName: 'Order Block Reversal Engine With Volume Confirmation',
          symbol: 'ETHUSD',
          tf,
          side: 'long',
          entryAt: 1_765_000_000_000,
          exitAt: closed ? 1_765_000_600_000 : null,
          entryPrice: 3412.55,
          exitPrice: closed ? 3420.1 : null,
          sl: 3400,
          exitReason: closed ? 'tp1' : null,
          net: closed ? 12.11 : null,
          accountingPending: false,
        }
        const rows = tf === '5m' ? [row] : []
        return route.fulfill({
          json: { total: rows.length, rows, summary: { closed: rows.length, net: 0, winRate: null } },
        })
      }
      if (path === 'candles')
        return route.fulfill({
          json: [1, 2, 3].map((i) => ({
            time: i * 60000,
            open: 101,
            high: 103,
            low: 100,
            close: 102,
            volume: 7,
          })),
        })
      return route.fulfill({
        json:
          tf === '5m'
            ? [
                {
                  id: 41,
                  at: 1_765_000_000_000,
                  barTime: 1_765_000_000_000,
                  scannerId: 'order-block',
                  scannerName: 'Order Block Reversal Engine With Volume Confirmation',
                  symbol: 'ETHUSD',
                  tf,
                  kind: 'entry',
                  side: 'long',
                  action: 'rejected: fee risk ratio is above the configured cap',
                },
              ]
            : [],
      })
    })
  }
  await page.goto('/eth-scalping')
  // The workspace lives in the app shell: one h1, the route's title in the tab and the breadcrumb.
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('ETH scalping')
  await expect(page).toHaveTitle('VN EDGE · ETH scalping')
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText('ETH scalping')
  const work = page.locator('.eth-workspace')
  await expect(
    work.getByRole('navigation', { name: 'ETH workspace' }).getByRole('link', { name: 'Overview' }),
  ).toHaveAttribute('aria-current', 'page')
  await expect(work.getByText('No ETHUSD signals recorded on 15m.')).toBeVisible()
  const frames = work.getByRole('group', { name: 'Scalping timeframe' })
  await expect(frames.getByRole('button', { name: '15m', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await frames.getByRole('button', { name: '5m', exact: true }).click()
  await expect(work.getByText('No closed ETHUSD trades on 15m in the last 24 hours.')).toHaveCount(0)
  // Rows link to the workspace journal for the frame they were read on.
  const positions = work.getByRole('table', { name: 'Open ETHUSD paper positions on 5m' })
  await expect(positions.getByRole('link')).toHaveAttribute(
    'href',
    '/eth-scalping/journal?tf=5m&trade=8&status=open',
  )
  const closedTrades = work.getByRole('table', {
    name: 'ETHUSD paper trades closed on 5m in the last 24 hours',
  })
  await expect(closedTrades.getByRole('link')).toHaveAttribute(
    'href',
    '/eth-scalping/journal?tf=5m&trade=7&status=closed',
  )
  await expect(closedTrades.getByRole('columnheader').nth(1)).toHaveText('Net after fees')
  // The result of a trade is readable without scrolling the table sideways, at every width.
  const result = closedTrades.getByText('+12.11')
  await expect(result).toBeVisible()
  expect(
    await result.evaluate((cell) => {
      const wrap = cell.closest('.table-wrap')!.getBoundingClientRect()
      const box = cell.getBoundingClientRect()
      return box.left >= wrap.left && box.right <= wrap.right
    }),
  ).toBe(true)
  // A rejection shows its outcome and the recorded reason in full, and the Timeline button stays on the row.
  const signal = work.locator('.eth-list > li').first()
  await expect(signal).toContainText('fee risk ratio is above the configured cap')
  await expect(signal.locator('.pill').filter({ hasText: /^rejected$/i })).toBeVisible()
  expect(
    await signal.evaluate((li) => {
      const row = li.getBoundingClientRect()
      const button = li.querySelector('button')!.getBoundingClientRect()
      return button.right <= row.right + 1 && button.left > row.left + row.width / 2
    }),
  ).toBe(true)
  // No positions are passed to the canvas, so its label does not announce position levels.
  await expect(work.getByRole('img', { name: 'ETHUSD, 3 price candles.', exact: true })).toBeVisible()
  for (const label of ['Net after fees · 24h', 'Closed trades · 24h', 'Win rate · 24h', 'Open positions'])
    await expect(work.locator('.stat').filter({ hasText: label })).toContainText('Paper book · 5m')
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
  const work = page.locator('.eth-workspace')
  await expect(work.getByRole('alert')).toContainText('Engine degraded · Mirror delayed')
  await expect(work.getByText('4 / 6', { exact: true })).toBeVisible()
  await expect(work.getByRole('link', { name: 'eth-test' })).toHaveAttribute(
    'href',
    '/eth-scalping/chart?tf=5m&add=eth-test',
  )
  await expect(work.getByText('wrong-market')).toHaveCount(0)
  await expect(work.getByText('other-frame')).toHaveCount(0)
  // The scanner index loaded and holds no ML RSI scanner: say that, not "unavailable".
  await expect(work.getByText('No ML RSI scanner in the registry.')).toBeVisible()
  await expect(work.getByText('Scanner status unavailable.')).toHaveCount(0)
  await expect(work.getByRole('heading', { name: 'Timing across the bot' })).toHaveCount(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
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
  const work = page.locator('.eth-workspace')
  await expect(work.getByLabel('Journal market')).toBeDisabled()
  await expect(work.getByLabel('Journal market')).toHaveValue('ETHUSD')
  // The journal has its own filters, so the page-level timeframe control is not repeated here.
  await expect(work.getByRole('group', { name: 'Scalping timeframe' })).toHaveCount(0)
  await work
    .getByRole('navigation', { name: 'ETH workspace' })
    .getByRole('link', { name: 'Research', exact: true })
    .click()
  await expect(page).toHaveURL(/\/eth-scalping\/research\?tf=5m/)
  await expect(work.getByRole('tab', { name: 'Retreat evidence' })).toHaveAttribute('aria-selected', 'true')
  await expect(work.getByText('eth-research')).toBeVisible()
  await expect(work.getByText('wrong-cohort')).toHaveCount(0)
  // One page holds everything the server has: one ETHUSD cohort, one from another market, nothing after.
  await expect(work.getByRole('navigation', { name: 'Retreat evidence pages' })).toContainText(
    'Page 1 · 1 ETHUSD cohort on this page · 1 from other markets matching the search is not shown',
  )
  await expect(work.getByRole('button', { name: 'Next', exact: true })).toBeDisabled()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  expect(writes).toEqual([])
})

test('the retreat pager reports what a page holds and offers Next only while the server has more', async ({
  page,
  faults,
  writes,
}) => {
  void faults
  const row = {
    tf: '15m',
    book: 0,
    policyId: 'policy-id',
    sourceHash: 'source-hash',
    rule: 'retreat-test',
    closed: 2,
    gaps: {},
    assessment: { controls: 0, triggers: 0, blockers: ['Depth gap'], reviewReady: false },
  }
  const eth = (key: string) => ({ ...row, key, scanner: 'eth-' + key, symbol: 'ETHUSD' })
  const steth = (key: string) => ({ ...row, key, scanner: 'steth-' + key, symbol: 'STETHUSD' })
  // The server pages over every market matching "ETHUSD": 21 cohorts, the middle page has none for ETHUSD itself.
  const pages: Record<string, unknown[]> = {
    '1': [eth('a'), eth('b'), steth('c')],
    '2': [steth('d'), steth('e')],
    '3': [eth('f')],
  }
  await page.route('**/api/trade-monitor/retreat-evidence?*', (route) => {
    const query = new URL(route.request().url()).searchParams
    expect(query.get('pageSize')).toBe('10')
    const n = query.get('page') ?? '1'
    return route.fulfill({ json: { totalGroups: 21, page: Number(n), pageSize: 10, groups: pages[n] ?? [] } })
  })
  await page.goto('/eth-scalping/research')
  const work = page.locator('.eth-workspace')
  const pager = work.getByRole('navigation', { name: 'Retreat evidence pages' })
  const next = pager.getByRole('button', { name: 'Next', exact: true })
  const previous = pager.getByRole('button', { name: 'Previous', exact: true })
  await expect(pager).toContainText(
    'Page 1 · 2 ETHUSD cohorts on this page · 1 from other markets matching the search is not shown',
  )
  await expect(previous).toBeDisabled()
  await expect(next).toBeEnabled()
  await next.click()
  await expect(pager).toContainText(
    'Page 2 · 0 ETHUSD cohorts on this page · 2 from other markets matching the search are not shown',
  )
  await expect(work.getByText('No ETHUSD cohorts on this page.')).toBeVisible()
  await expect(work.getByText('A later page may hold ETHUSD cohorts.')).toBeVisible()
  await expect(work.getByText('steth-d')).toHaveCount(0)
  await expect(next).toBeEnabled()
  await next.click()
  await expect(pager).toContainText('Page 3 · 1 ETHUSD cohort on this page')
  await expect(work.getByText('eth-f')).toBeVisible()
  await expect(next).toBeDisabled()
  await expect(work.getByText('No further pages on the server.')).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  expect(writes).toEqual([])
})

test('the workspace journal names the book it shows', async ({ page, faults, writes }) => {
  void faults
  const books: string[] = []
  await page.route('**/api/journal?*', (route) => {
    const query = new URL(route.request().url()).searchParams
    expect(query.get('symbol')).toBe('ETHUSD')
    books.push(query.get('book') ?? '')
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
  // This is a Paper workspace: a remembered Shadow scope does not move its journal off the Paper book.
  await page.goto('/eth-scalping/journal?tf=5m&bookScope=shadow')
  const work = page.locator('.eth-workspace')
  const shown = work.getByRole('group', { name: 'Journal book shown' })
  await expect(shown).toContainText('PAPER')
  await expect(work.getByRole('tab', { name: 'Paper journal' })).toHaveAttribute('aria-selected', 'true')
  await expect.poll(() => books.at(-1)).toBe('paper')
  expect(books).not.toContain('shadow')
  await expect(work.getByText('Paper workspace')).toHaveCount(0)
  // The journal's own book tabs still switch, and the label follows.
  await work.getByRole('tab', { name: 'Shadow journal' }).click()
  await expect(shown).toContainText('SHADOW')
  await expect(work.getByRole('tab', { name: 'Shadow journal' })).toHaveAttribute('aria-selected', 'true')
  await expect.poll(() => books.at(-1)).toBe('shadow')
  await work.getByRole('tab', { name: 'Paper journal' }).click()
  await expect(shown).toContainText('PAPER')
  // The paper page may be served from the query cache, so the tab, not a new request, proves the switch back.
  await expect(work.getByRole('tab', { name: 'Paper journal' })).toHaveAttribute('aria-selected', 'true')
  await expect(page).toHaveTitle('VN EDGE · ETH scalping')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  expect(writes).toEqual([])
})

test('an overview trade link opens the paper record even under a remembered Shadow scope', async ({
  page,
  faults,
  writes,
}) => {
  void faults
  const lists: string[] = []
  const details: string[] = []
  await page.route('**/api/journal?*', (route) => {
    lists.push(new URL(route.request().url()).searchParams.get('book') ?? '')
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
  await page.route('**/api/journal/7?*', (route) => {
    details.push(new URL(route.request().url()).searchParams.get('book') ?? '')
    return route.fulfill({ status: 404, json: { error: 'not found' } })
  })
  // The link the Overview tables build, opened while the dashboard remembers the Shadow book.
  await page.goto('/eth-scalping/journal?tf=5m&trade=7&status=closed&bookScope=shadow')
  const work = page.locator('.eth-workspace')
  await expect(work.getByRole('heading', { name: 'Trade #7 · paper journal' })).toBeVisible()
  await expect(work.getByRole('group', { name: 'Journal book shown' })).toContainText('PAPER')
  await expect.poll(() => details.length).toBeGreaterThan(0)
  expect(details.every((book) => book === 'paper')).toBe(true)
  expect(lists.every((book) => book === 'paper')).toBe(true)
  expect(writes).toEqual([])
})

test('a failing view is caught by the route error boundary and the shell stays usable', async ({
  page,
  faults,
  writes,
}) => {
  void faults
  await page.route('**/api/candles?**', (route) => route.fulfill({ json: [] }))
  await page.route('**/api/journal?**', (route) =>
    route.fulfill({ json: { total: 0, rows: [], summary: { closed: 0, net: 0, winRate: null } } }),
  )
  // A malformed signals payload makes the overview throw while rendering.
  await page.route('**/api/signals?**', (route) => {
    const query = new URL(route.request().url()).searchParams
    return query.get('symbol') === 'ETHUSD' && query.get('limit') === '8'
      ? route.fulfill({ json: { unexpected: true } })
      : route.fallback()
  })
  await page.goto('/eth-scalping/operations')
  await expect(page.getByRole('heading', { name: 'Engine and feed' })).toBeVisible()
  // Client-side navigation into the broken view: the boundary catches it and the shell stays.
  await page
    .getByRole('navigation', { name: 'ETH workspace' })
    .getByRole('link', { name: 'Overview', exact: true })
    .click()
  const broken = page.getByRole('main').getByRole('alert').filter({ hasText: 'Something broke on this page' })
  await expect(broken).toBeVisible()
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText('ETH scalping')
  await expect(page).toHaveTitle('VN EDGE · ETH scalping')
  // Leaving the broken view without a reload (browser Back is a client-side route change) clears the boundary.
  await page.goBack()
  await expect(page).toHaveURL(/\/eth-scalping\/operations/)
  await expect(broken).toHaveCount(0)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('ETH scalping')
  await expect(page.getByRole('heading', { name: 'Engine and feed' })).toBeVisible()
  expect(writes).toEqual([])
})
