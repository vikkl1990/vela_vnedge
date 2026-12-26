import type { Vela } from '@luxalgo/vela'
import { test, expect, scanners as fixtureScanners } from './fixtures'
import { boardSignal, willyBoard } from './willyBoard'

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
        // The shadow-plan section reads the Shadow book beside the paper tables; this test holds no plan trades.
        if (q.get('book') === 'shadow') {
          expect(q.get('scope')).toBe('plans')
          return route.fulfill({
            json: { total: 0, rows: [], summary: { closed: 0, net: 0, winRate: null } },
          })
        }
        expect(q.get('book')).toBe('paper')
        expect(q.get('scope')).toBe('all')
        expect(q.get('limit')).toBe('12')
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

test("every scalp frame shows the script-following shadow plans and the script's own trades", async ({
  page,
  faults,
  writes,
}) => {
  void faults
  // Enabled scanners run ETHUSD on 15m only; both position caps are switched off.
  await page.route('**/api/config', (route) =>
    route.fulfill({
      json: {
        symbols: ['ETHUSD'],
        timeframes: ['15m'],
        paper: { initialEquity: 1000, sizingMode: 'margin', marginPerTrade: 150, tpSplit: [0.3, 0.3, 0.4] },
        risk: { maxPositionsPerSymbol: 0, maxPositionsTotal: 0 },
        scanners: {
          'order-block': { enabled: true, symbols: ['ETHUSD'], timeframes: null, exitMode: 'script' },
          'liquidity-trail-matrix-author-native': {
            enabled: false,
            symbols: ['ETHUSD'],
            timeframes: ['1m', '3m', '5m', '15m', '30m'],
            exitMode: 'script',
          },
        },
        execution: { mode: 'paper' },
      },
    }),
  )
  await page.route('**/api/candles?**', (route) =>
    route.fulfill({
      json: [1, 2, 3].map((i) => ({
        time: i * 60000,
        open: 101,
        high: 103,
        low: 100,
        close: 102,
        volume: 7,
      })),
    }),
  )
  await page.route('**/api/signals?**', (route) => route.fulfill({ json: [] }))
  const liquidity = 'plan:author-liquidity-eth-5m-v1:v1:abc'
  const synapse = 'plan:author-synapse-eth-5m-v1:v1:def'
  const plan = (id: number, scannerId: string, sourceScannerId: string, net: number | null, more = {}) => ({
    id,
    book: 'shadow',
    status: net === null ? 'open' : 'closed',
    scannerId,
    scannerName: `Plan ${id} (experimental) v1`,
    sourceScannerId,
    symbol: 'ETHUSD',
    tf: '5m',
    side: 'long',
    entryAt: 1_765_000_000_000,
    exitAt: net === null ? null : 1_765_000_600_000,
    entryPrice: 3412.55,
    sl: 3400,
    exitReason: net === null ? null : net > 0 ? 'tp1' : 'sl',
    net,
    accountingPending: false,
    ...more,
  })
  const closedPlans = [
    plan(21, liquidity, 'liquidity-trail-matrix-author-native', 4.5),
    // This row does not name its script: the cohort with the same id places it.
    plan(22, synapse, synapse, -1.5),
    plan(23, 'plan:control-eth-5m-v1:v1:ghi', 'liquidity-trail-matrix-author-native', 100),
    plan(24, 'plan:author-liquidity-sol-5m-v1:v1:jkl', 'liquidity-trail-matrix-author-native', 50, {
      symbol: 'SOLUSD',
    }),
    plan(25, 'plan:author-other-eth-5m-v1:v1:mno', 'order-block', 70),
  ]
  const openPlans = [
    plan(31, liquidity, 'liquidity-trail-matrix-author-native', null),
    plan(32, 'plan:candidate-eth-5m-v1:v1:pqr', 'order-block', null),
  ]
  const shadow: URLSearchParams[] = []
  await page.route('**/api/journal?**', (route) => {
    const q = new URL(route.request().url()).searchParams
    expect(q.get('symbol')).toBe('ETHUSD')
    const closed = q.get('status') === 'closed'
    if (q.get('book') !== 'shadow') {
      expect(q.get('book')).toBe('paper')
      return route.fulfill({ json: { total: 0, rows: [], summary: { closed: 0, net: 0, winRate: null } } })
    }
    shadow.push(q)
    expect(q.get('scope')).toBe('plans')
    expect(q.has('from')).toBe(closed)
    const rows = q.get('tf') === '5m' ? (closed ? closedPlans : openPlans) : []
    // The server's summary covers every plan on the frame, so the page must not show it as the script plans' own.
    return route.fulfill({
      json: { total: rows.length, rows, summary: { closed: rows.length, net: 223, winRate: 80 } },
    })
  })
  await page.route('**/api/chart/cohorts?**', (route) =>
    route.fulfill({
      json: [
        {
          id: synapse,
          label: 'Author lifecycle: synapse 5m (experimental)',
          role: 'research',
          planId: 'author-synapse-eth-5m-v1',
          revision: 1,
          signature: 'def',
          sourceScannerId: 'synapse-trail-pro-author-native',
          symbol: 'ETHUSD',
          tf: '5m',
        },
      ],
    }),
  )
  const replays: string[] = []
  await page.route('**/api/chart/script-lifecycle?**', (route) => {
    const q = new URL(route.request().url()).searchParams
    expect(q.get('symbol')).toBe('ETHUSD')
    const scanner = q.get('scanner') ?? '',
      tf = q.get('tf') ?? ''
    replays.push(`${scanner}:${tf}`)
    if (scanner === 'synapse-trail-pro')
      return route.fulfill({ status: 503, json: { error: 'Replay queue is busy' } })
    const base = { scannerId: scanner, sourceScannerId: null, symbol: 'ETHUSD', tf }
    if (scanner === 'reactive-trail-system')
      return route.fulfill({
        json: { ...base, status: 'unsupported', reason: 'Not enough closed bars.', bars: 0, trades: [] },
      })
    const at = 1_765_000_000_000
    return route.fulfill({
      json: {
        ...base,
        status: 'ok',
        reason: null,
        from: at - 3_600_000,
        through: at + 3_600_000,
        bars: 24,
        trades:
          tf === '5m'
            ? [
                {
                  id: 'a',
                  side: 'long',
                  entryTime: at,
                  entryPrice: 3401.5,
                  stop: 3390.25,
                  targets: [3411, 3421, 3431],
                  score: null,
                  events: [{ type: 'tp1', time: at + 300_000, price: 3411 }],
                  exit: { type: 'be', time: at + 600_000, price: 3401.5 },
                },
                {
                  id: 'b',
                  side: 'short',
                  entryTime: at + 900_000,
                  entryPrice: 3399,
                  stop: 3408,
                  targets: [3391, 3383, 3375],
                  score: null,
                  events: [],
                  exit: null,
                },
              ]
            : [],
      },
    })
  })

  // The scanner board the Willy view shows; the overview lists its newest signals from the same request.
  const boards: string[] = []
  await page.route('**/api/chart/willy-board?*', (route) => {
    const q = new URL(route.request().url()).searchParams
    expect(q.get('symbol')).toBe('ETHUSD')
    const tf = q.get('tf') ?? ''
    boards.push(tf)
    const ready = { state: 'ready' as const, through: 1_765_000_000_000, bars: 500 }
    const named = [
      'ICT Structure Engine',
      'Precision Sniper',
      'Wyckoff Range Engine',
      'Smart Money Engine',
      'Meridian Flow',
      'Pulse Trend Radar',
      'Liquidity Pools Pro',
    ]
    return route.fulfill({
      json: willyBoard(tf, {
        ...(tf === '5m'
          ? Object.fromEntries(
              named.map((name, i) => [
                name,
                { ...ready, entries: 1, latest: boardSignal(i % 2 ? 'short' : 'long', 2 + i * 5) },
              ]),
            )
          : {
              'ICT Structure Engine': {
                ...ready,
                entries: 3,
                latest: boardSignal('short', 4, { stop: null, targets: [3380.5] }),
              },
              // A failed row has no result to show, whatever it carries.
              'Precision Sniper': {
                state: 'error',
                reason: 'Replay timed out.',
                latest: boardSignal('long', 1),
              },
            }),
        'HTF Sweep CISD Setups': ready,
        'Liquidity Trail Matrix': {
          ...ready,
          reader: 'author',
          scannerId: 'liquidity-trail-matrix',
          entries: 2,
          latest: boardSignal('long', 40, { outcome: 'open' }),
        },
      }),
    })
  })

  await page.goto('/eth-scalping')
  const work = page.locator('.eth-workspace')
  const plans = work.locator('.eth-plans')
  const own = work.locator('.eth-script-trades')
  // Willy signals now: the newest ready rows with a signal, above the script's own trades.
  const now = work.locator('.eth-willy-signals')
  await expect(now.getByRole('heading', { name: 'Willy signals now' })).toBeVisible()
  await expect(now.getByText('Script-reported on 15m · latest 6 · not bot fills')).toBeVisible()
  const nowRows = now.getByRole('table', { name: 'Newest script-reported Willy Algo signals on 15m' })
  await expect(nowRows.locator('tbody tr')).toHaveCount(2)
  await expect(nowRows.locator('tbody tr').nth(0)).toContainText('ICT Structure Engine')
  await expect(nowRows.locator('tbody tr').nth(0)).toContainText('SHORT')
  await expect(nowRows.locator('tbody tr').nth(0)).toContainText('4m ago')
  await expect(nowRows.locator('tbody tr').nth(0)).toContainText('3,401.5')
  await expect(nowRows.locator('tbody tr').nth(0)).toContainText('3,380.5')
  // A stop the script did not report is a dash, never a word that reads as a level.
  await expect(nowRows.locator('tbody tr').nth(0).locator('td').nth(4)).toHaveText('—')
  await expect(nowRows.locator('tbody tr').nth(1)).toContainText('Liquidity Trail Matrix')
  await expect(nowRows.getByText('Precision Sniper')).toHaveCount(0)
  await expect(now.getByText('2 of 2 scripts with a signal.')).toBeVisible()
  await expect(now.getByRole('link', { name: 'Open scanner board' })).toHaveAttribute(
    'href',
    '/eth-scalping/willy?tf=15m',
  )
  await expect(nowRows.getByRole('link', { name: 'ICT Structure Engine' })).toHaveAttribute(
    'href',
    '/eth-scalping/willy?tf=15m&scanner=ict-structure-engine',
  )
  expect(
    await page.evaluate(
      () =>
        !!(
          document
            .querySelector('.eth-willy-signals')!
            .compareDocumentPosition(document.querySelector('.eth-script-trades')!) &
          Node.DOCUMENT_POSITION_FOLLOWING
        ),
    ),
  ).toBe(true)
  // One board request for the frame on load: the section adds no second poller.
  expect(boards).toEqual(['15m'])
  const notScanned = work.getByText('The paper account scans ETHUSD on 15m only.')
  // 15m is scanned: the plain paper empty states stay and nothing claims otherwise.
  await expect(work.getByText('No closed ETHUSD trades on 15m in the last 24 hours.')).toBeVisible()
  await expect(plans.getByText('No closed plan trades on 15m yet.')).toBeVisible()
  await expect(own.getByText('The script reported no entries on 15m in the replayed bars.')).toBeVisible()
  await expect(notScanned).toHaveCount(0)
  expect(replays).toEqual(['liquidity-trail-matrix-atr-maker:15m'])

  await work
    .getByRole('group', { name: 'Scalping timeframe' })
    .getByRole('button', { name: '5m', exact: true })
    .click()
  // 5m is not scanned by the paper account: one message replaces the three bare paper blocks.
  await expect(notScanned).toBeVisible()
  await expect(
    work.getByText(
      'No open paper positions and no paper trades closed in the last 24 hours on 5m, and no recent signals. Script-following shadow plans below cover this frame.',
    ),
  ).toBeVisible()
  await expect(work.getByText('No open ETHUSD positions on 5m.')).toHaveCount(0)
  await expect(work.getByText('No closed ETHUSD trades on 5m in the last 24 hours.')).toHaveCount(0)
  await expect(work.getByText('No ETHUSD signals recorded on 5m.')).toHaveCount(0)
  for (const label of ['Net after fees · 24h', 'Closed trades · 24h', 'Win rate · 24h', 'Open positions'])
    await expect(work.locator('.stat').filter({ hasText: label })).toContainText('Paper book · 5m')

  // Only the author plans of Willy scripts on ETHUSD are listed, and the tiles are theirs alone.
  await expect(plans.getByRole('heading', { name: 'Script-following shadow plans' })).toBeVisible()
  await expect(plans.getByText('Experimental research on the Shadow book. Not paper fills.')).toBeVisible()
  const closedTable = plans.getByRole('table', {
    name: 'ETHUSD shadow plan trades closed on 5m in the last 7 days',
  })
  await expect(closedTable.locator('tbody tr')).toHaveCount(2)
  await expect(closedTable.getByRole('link', { name: 'Liquidity Trail Matrix' })).toHaveAttribute(
    'href',
    '/eth-scalping/chart?tf=5m&family=willy&cohort=' + encodeURIComponent(liquidity),
  )
  await expect(closedTable.getByRole('link', { name: 'Synapse Trail Pro' })).toHaveAttribute(
    'href',
    '/eth-scalping/chart?tf=5m&family=willy&cohort=' + encodeURIComponent(synapse),
  )
  await expect(closedTable.getByText('+4.50')).toBeVisible()
  await expect(closedTable.getByText('+100.00')).toHaveCount(0)
  const openTable = plans.getByRole('table', { name: 'Open ETHUSD shadow plan positions on 5m' })
  await expect(openTable.locator('tbody tr')).toHaveCount(1)
  await expect(openTable.getByRole('link')).toHaveText('Liquidity Trail Matrix')
  const tile = (label: string) => plans.locator('.stat').filter({ hasText: label })
  await expect(tile('Net after fees · 7d').locator('.stat-value')).toHaveText('+3.00')
  await expect(tile('Closed trades · 7d').locator('.stat-value')).toHaveText('2')
  await expect(tile('Win rate · 7d').locator('.stat-value')).toHaveText('50.0%')
  await expect(tile('Open plan positions').locator('.stat-value')).toHaveText('1')
  for (const label of ['Net after fees · 7d', 'Closed trades · 7d', 'Win rate · 7d', 'Open plan positions'])
    await expect(tile(label)).toContainText('Shadow plans · 5m')
  for (const q of shadow) {
    expect(q.get('book')).toBe('shadow')
    expect(q.get('scope')).toBe('plans')
    expect(q.get('symbol')).toBe('ETHUSD')
  }
  for (const tf of ['15m', '5m'])
    for (const status of ['closed', 'open'])
      expect(shadow.some((q) => q.get('tf') === tf && q.get('status') === status)).toBe(true)

  // The new frame asks for its own board once and lists at most six signals, newest first.
  const fiveRows = now
    .getByRole('table', { name: 'Newest script-reported Willy Algo signals on 5m' })
    .locator('tbody tr')
  await expect(fiveRows).toHaveCount(6)
  await expect(fiveRows.nth(0)).toContainText('ICT Structure Engine')
  await expect(fiveRows.nth(1)).toContainText('Precision Sniper')
  await expect(now.getByText('6 of 8 scripts with a signal.')).toBeVisible()
  await expect(now.getByRole('link', { name: 'Open scanner board' })).toHaveAttribute(
    'href',
    '/eth-scalping/willy?tf=5m',
  )
  expect(boards).toEqual(['15m', '5m'])

  const trades = own.getByRole('table', {
    name: 'Latest script-reported trades of Liquidity Trail Matrix on 5m',
  })
  await expect(trades.locator('tbody tr')).toHaveCount(2)
  await expect(trades.locator('tbody tr').first()).toContainText('open')
  await expect(trades.locator('tbody tr').nth(1)).toContainText('TP1 · BE stop-out')
  await expect(trades.locator('tbody tr').nth(1)).toContainText('3,390.25')
  await expect(
    own.getByText('Script-reported on closed bars, replayed by the server. Not bot fills, not a backtest.'),
  ).toBeVisible()
  await expect(own.getByRole('link', { name: 'Open on Vela chart' })).toHaveAttribute(
    'href',
    '/eth-scalping/chart?tf=5m&family=willy&add=liquidity-trail-matrix-atr-maker',
  )
  expect(replays).toEqual(['liquidity-trail-matrix-atr-maker:15m', 'liquidity-trail-matrix-atr-maker:5m'])
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)

  // Six scripts are offered. A busy server is reported once and not asked again; an unsupported replay says why.
  const select = own.getByLabel('Script')
  await expect(select.locator('option')).toHaveCount(6)
  await select.selectOption('synapse-trail-pro')
  await expect(page).toHaveURL(/script=synapse-trail-pro/)
  await expect(own.getByText('The replay is not ready yet')).toBeVisible()
  await page.waitForTimeout(1500)
  expect(replays.filter((key) => key === 'synapse-trail-pro:5m')).toHaveLength(1)
  await select.selectOption('reactive-trail-system')
  await expect(own.getByText('No replay for this script on 5m.')).toBeVisible()
  await expect(own.getByText('Not enough closed bars.')).toBeVisible()
  expect(replays).toHaveLength(4)

  // The price canvas fills its panel instead of sitting letterboxed in the middle of it.
  expect(
    await work.locator('.eth-market').evaluate((panel) => {
      const svg = panel.querySelector('.market-canvas svg')!
      const [, , width, height] = svg.getAttribute('viewBox')!.split(' ').map(Number)
      const box = svg.getBoundingClientRect()
      return Math.abs(box.width / box.height - width / height) < 0.05 && box.width > panel.clientWidth - 40
    }),
  ).toBe(true)

  // Operations: a position cap of 0 means the ceiling is off.
  await work
    .getByRole('navigation', { name: 'ETH workspace' })
    .getByRole('link', { name: 'Operations', exact: true })
    .click()
  const risk = work.locator('.panel').filter({ hasText: 'Position cap per symbol' }).last()
  await expect(risk.locator('dd').filter({ hasText: /^No cap$/ })).toHaveCount(2)
  // Words are set in the interface face; only figures use the numeric one.
  await expect(risk.locator('dd.mono').filter({ hasText: /^No cap$/ })).toHaveCount(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  expect(writes).toEqual([])
})

test('shadow plan figures are not shown as seven-day totals when the plan list fails', async ({
  page,
  faults,
  writes,
}) => {
  void faults
  const named = 'plan:author-liquidity-eth-15m-v1:v1:abc'
  const unnamed = 'plan:author-synapse-eth-15m-v1:v1:def'
  const plan = (id: number, scannerId: string, sourceScannerId: string) => ({
    id,
    book: 'shadow',
    status: 'closed',
    scannerId,
    scannerName: `Plan ${id} (experimental) v1`,
    sourceScannerId,
    symbol: 'ETHUSD',
    tf: '15m',
    side: 'long',
    entryAt: 1_765_000_000_000,
    exitAt: 1_765_000_600_000,
    entryPrice: 3412.55,
    sl: 3400,
    exitReason: 'tp1',
    net: 4.5,
    accountingPending: false,
  })
  await page.route('**/api/journal?**', (route) => {
    const q = new URL(route.request().url()).searchParams
    const rows =
      q.get('book') === 'shadow' && q.get('status') === 'closed'
        ? [plan(41, named, 'liquidity-trail-matrix-author-native'), plan(42, unnamed, unnamed)]
        : []
    return route.fulfill({
      json: { total: rows.length, rows, summary: { closed: 0, net: 0, winRate: null } },
    })
  })
  let lookups = 0
  await page.route('**/api/chart/cohorts?**', async (route) => {
    lookups++
    // Held briefly so the waiting state is observable before the failure.
    await new Promise((resolve) => setTimeout(resolve, 400))
    return route.fulfill({ status: 500, json: { error: 'plan list unavailable' } })
  })
  await page.goto('/eth-scalping')
  const plans = page.locator('.eth-workspace .eth-plans')
  const tile = (label: string) => plans.locator('.stat').filter({ hasText: label })
  // While the plan list is on its way nothing is counted.
  await expect(tile('Closed trades · 7d').locator('.stat-value')).toHaveText('—')
  await expect(plans.getByText('Some plan trades are not shown')).toBeVisible()
  await expect(tile('Closed trades · 1 placed').locator('.stat-value')).toHaveText('1')
  await expect(tile('Net after fees · 1 placed')).toContainText('some plan trades not placed')
  await expect(tile('Win rate · 1 placed')).toContainText('some plan trades not placed')
  await expect(plans.locator('.stat').filter({ hasText: '· 7d' })).toHaveCount(0)
  await expect(tile('Open plan positions').locator('.stat-value')).toHaveText('0+')
  await expect(plans.getByText('No open plan positions placed on 15m.')).toBeVisible()
  expect(lookups).toBeGreaterThan(0)
  expect(writes).toEqual([])
})

test('ETH-only runtime hides the fleet and keeps the journal fixed to Paper on mobile', async ({
  page,
  writes,
  isMobile,
}) => {
  if (isMobile) await page.setViewportSize({ width: 390, height: 844 })
  await page.route('**/api/config', (route) =>
    route.fulfill({
      json: {
        runtimeProfile: 'eth-scalping',
        symbols: ['ETHUSD'],
        timeframes: ['1m', '3m', '5m', '15m', '30m'],
        ethScannerPaper: { minMarginUsd: 50, maxMarginUsd: 100, minLeverage: 5, maxLeverage: 50 },
        execution: { mode: 'paper' },
        paper: {},
        scanners: {},
      },
    }),
  )
  const books: (string | null)[] = []
  await page.route('**/api/journal?**', (route) => {
    const query = new URL(route.request().url()).searchParams
    books.push(query.get('book'))
    expect(query.get('symbol')).toBe('ETHUSD')
    return route.fulfill({ json: { rows: [], total: 0, summary: { closed: 0, net: 0 } } })
  })
  await page.goto('/strategies/incubator')
  await expect(page).toHaveURL(/\/eth-scalping$/)
  const tabs = page.getByRole('navigation', { name: 'ETH workspace' })
  // Five sections, plus the three pages of the open Desk section.
  await expect(tabs.getByRole('link')).toHaveCount(8)
  await expect(tabs.getByRole('link')).toHaveText([
    /Desk/,
    /Chart/,
    /Trades/,
    /Scanners/,
    /Operations/,
    /Paper desk/,
    /Cockpit/,
    /Account/,
  ])
  await expect(tabs.getByRole('link', { name: 'Agents' })).toHaveCount(0)
  await expect(tabs.getByRole('link', { name: 'Live terminal' })).toHaveCount(0)
  await expect(tabs.getByRole('link', { name: 'Research' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Pause entries' })).toBeVisible()
  await expect(page.getByRole('group', { name: 'Book' })).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  expect(books.length).toBeGreaterThan(0)
  expect(books.every((book) => book === 'paper')).toBe(true)
  expect(writes).toEqual([])
})

test('Paper desk shows real fill fields and holds an exit request pending', async ({
  page,
  faults,
  isMobile,
}) => {
  void faults
  const now = Date.now()
  const scoped = {
    runtimeProfile: 'eth-scalping',
    symbols: ['ETHUSD'],
    timeframes: ['1m', '3m', '5m', '15m', '30m'],
    ethScannerPaper: {
      minMarginUsd: 50,
      maxMarginUsd: 100,
      minLeverage: 5,
      maxLeverage: 50,
      skipAtrAndChop: true,
    },
    execution: { mode: 'paper' },
    paper: {},
    scanners: {},
  }
  const position = {
    id: 81,
    scannerName: 'ETH liquidity test position',
    symbol: 'ETHUSD',
    side: 'long',
    tf: '5m',
    qty: 18,
    qtyOpen: 18,
    marginLeverage: 5,
    margin: 52.07,
    fees: 0.15,
    realizedPnl: 0,
    scalperUntil: now + 30 * 60_000,
    entryAt: now,
    entryPrice: 1446.55,
    sl: 1443.9,
    unrealizedPnl: 0.12,
  }
  let requested = false
  await page.route('**/api/config', (route) => route.fulfill({ json: scoped }))
  await page.route('**/api/positions', (route) =>
    route.fulfill({
      json: [
        { ...position, execution: { pending: requested ? { reason: 'manual', status: 'waiting' } : null } },
        { ...position, id: 82, symbol: 'BTCUSD', scannerName: 'Legacy BTC position' },
        { ...position, id: 83, tf: '15m', scannerName: 'Other ETH timeframe' },
      ],
    }),
  )
  await page.route('**/api/positions/81/close', (route) => {
    expect(route.request().method()).toBe('POST')
    requested = true
    return route.fulfill({ json: { ...position, execution: { pending: { reason: 'manual' } } } })
  })
  await page.route('**/api/journal?**', (route) => {
    const q = new URL(route.request().url()).searchParams
    expect(q.get('symbol')).toBe('ETHUSD')
    expect(q.get('book')).toBe('paper')
    return route.fulfill({ json: { total: 0, rows: [], summary: { closed: 0, net: 0, commission: 0 } } })
  })
  if (!isMobile) await page.setViewportSize({ width: 820, height: 1100 })
  await page.goto('/eth-scalping?tf=5m')
  await expect(page.getByRole('link', { name: 'Paper desk' })).toHaveAttribute('aria-current', 'page')
  const open = page.locator('.eth-position-panel')
  await expect(open.getByText('1,446.55')).toBeVisible()
  await expect(open.getByText('$52.07')).toBeVisible()
  await expect(open.getByText('5×')).toBeVisible()
  await expect(open.getByText('$0.1500')).toBeVisible()
  await expect(open.getByText(/Scalper window.*left/)).toBeVisible()
  await expect(open.getByText('−0.0300')).toBeVisible()
  await expect(open.getByText('Legacy BTC position')).toHaveCount(0)
  await expect(open.getByText('Other ETH timeframe')).toHaveCount(0)
  await expect(page.getByText('No pending entries on 5m.')).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await open.getByRole('button', { name: 'Request exit' }).click()
  const confirmation = page.getByRole('dialog', { name: 'Request a Paper exit?' })
  await confirmation.getByRole('button', { name: 'Cancel' }).click()
  expect(requested).toBe(false)
  await open.getByRole('button', { name: 'Request exit' }).click()
  await confirmation.getByRole('button', { name: 'Request exit' }).click()
  await expect(open.getByText('Exit pending · manual')).toBeVisible()
  await expect(open.getByRole('button', { name: 'Request exit' })).toBeDisabled()
  await expect(open.getByRole('link', { name: 'Fill details' })).toHaveAttribute('href', /trade=81/)
})

test('Willy Paper scanner pause is frame-scoped and the scanner board is paged', async ({ page, faults }) => {
  void faults
  const scannerId = 'liquidity-trail-matrix-author-native'
  let paused = false
  await page.route('**/api/config', (route) =>
    route.fulfill({
      json: {
        runtimeProfile: 'eth-scalping',
        symbols: ['ETHUSD'],
        timeframes: ['1m', '3m', '5m', '15m', '30m'],
        execution: { mode: 'paper' },
        paper: {},
        incubator: { paperOnlyCells: [{ symbol: 'ETHUSD', tf: '5m' }] },
        scanners: { [scannerId]: { enabled: true, pairs: [{ symbol: 'ETHUSD', tf: '5m' }] } },
      },
    }),
  )
  const replay: string[] = []
  page.on('request', (req) => {
    if (/chart\/(willy-board|script-lifecycle|cohorts)/.test(req.url())) replay.push(req.url())
  })
  const closeAt = Math.floor(Date.now() / 300000) * 300000
  let step = 0
  await page.route('**/api/paper/eth/live?**', (route) => {
    expect(new URL(route.request().url()).searchParams.get('tf')).toBe('5m')
    if (step === 3) return route.fulfill({ status: 503, json: { error: 'Stream unavailable' } })
    return route.fulfill({
      json: {
        at: closeAt + 5000,
        tf: '5m',
        closeAt,
        rows: [
          {
            scannerId,
            source: step ? 'live' : 'recovered',
            completedAt: closeAt + 3000,
            decisions: step
              ? [
                  {
                    id: 10,
                    scannerId,
                    symbol: 'ETHUSD',
                    tf: '5m',
                    barTime: closeAt - 300000,
                    at: closeAt + 2000,
                    kind: 'entry',
                    side: 'short',
                    price: 1467.25,
                    sl: 1470,
                    tp: [1460],
                    action: 'opened',
                    positionId: 42,
                  },
                ]
              : [],
            lastFill:
              step === 2
                ? {
                    id: 15,
                    scannerId,
                    at: closeAt + 4000,
                    reason: 'tp1',
                    positionId: 42,
                    fee: 0,
                    price: 1459.95,
                    qty: 2,
                  }
                : null,
          },
        ],
      },
    })
  })
  const event = (name: string) =>
    page.evaluate(
      (name) =>
        window.dispatchEvent(
          new CustomEvent('fixture-sse', { detail: { name, data: { tf: '5m', at: Date.now() } } }),
        ),
      name,
    )
  await page.route('**/api/paper/eth/scanner-entry**', (route) => {
    const req = route.request()
    if (req.method() === 'POST') {
      const data = req.postDataJSON()
      expect(data).toEqual({ scannerId, tf: '5m', paused: !paused })
      paused = data.paused
    } else {
      const params = new URL(req.url()).searchParams
      expect(params.get('tf')).toBe('5m')
      expect(params.get('scannerId')).toBe(scannerId)
    }
    return route.fulfill({ json: { paused } })
  })
  await page.goto('/eth-scalping/willy?tf=5m')
  const table = page.getByRole('table', { name: 'Willy Algo live Paper scans on 5m' })
  await expect(table.getByText('Recovered candle')).toBeVisible()
  await expect(table.getByText('Exits only')).toBeVisible()
  await expect(table.getByText('SHORT')).toHaveCount(0)
  step = 1
  await event('eth-scan')
  await expect(table.getByText('SHORT')).toBeVisible()
  await expect(table.getByText('1,467.25')).toBeVisible()
  await expect(table.getByText('1,459.95')).toHaveCount(0)
  step = 2
  await event('eth-fill')
  await expect(table.getByText('1,459.95')).toBeVisible()
  await expect(table.getByText('Fee $0.0000')).toBeVisible()
  await expect(table.getByText('Replay')).toHaveCount(0)
  step = 3
  await event('eth-scan')
  await expect(page.getByText('Live board unavailable')).toBeVisible()
  await expect(table.getByText('SHORT')).toHaveCount(0)
  expect(replay).toEqual([])
  const pages = page.getByRole('navigation', { name: 'Willy scanner pages' })
  await expect(pages.getByText('Page 1 of 7')).toBeVisible()
  await expect(page.locator('.eth-board tbody tr')).toHaveCount(8)
  await pages.getByRole('button', { name: 'Next' }).click()
  await expect(pages.getByText('Page 2 of 7')).toBeVisible()
  const control = page.locator('.eth-scanner-control')
  await expect(page.getByLabel('Source version')).toHaveValue(scannerId)
  await page.getByLabel('Source version').selectOption('liquidity-trail-matrix-atr-maker')
  await expect(control.getByRole('link', { name: 'Open Paper reader on Vela' })).toHaveAttribute(
    'href',
    '/eth-scalping/chart?tf=5m&family=willy&add=' + scannerId,
  )
  await control.getByRole('button', { name: 'Pause scanner entries' }).click()
  await expect(control.getByRole('button', { name: 'Resume scanner entries' })).toBeEnabled()
  await control.getByRole('button', { name: 'Resume scanner entries' }).click()
  await expect(control.getByRole('button', { name: 'Pause scanner entries' })).toBeEnabled()
  await control.getByRole('link', { name: 'Review Paper decisions' }).click()
  await expect(page).toHaveURL(new RegExp('/decisions\\?tf=5m&scanner=' + scannerId))
  await expect(page.getByLabel('Scanner', { exact: true })).toHaveValue(scannerId)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test('ETH Paper navigation exposes scoped decisions, gate receipts, fills and daily performance', async ({
  page,
  faults,
}) => {
  void faults
  const at = Date.now()
  const reader = 'reactive-trail-system-author-native'
  const reports = new Set<string>()
  await page.route('**/api/config', (route) =>
    route.fulfill({
      json: {
        runtimeProfile: 'eth-scalping',
        symbols: ['ETHUSD'],
        timeframes: ['1m', '3m', '5m', '15m', '30m'],
        paper: {},
        execution: { mode: 'paper' },
        scanners: { [reader]: { enabled: true, pairs: [{ symbol: 'ETHUSD', tf: '5m' }] } },
      },
    }),
  )
  await page.route('**/api/paper/eth/fees', (route) =>
    route.fulfill({
      json: {
        source: 'delta-product',
        makerPct: 0.02,
        takerPct: 0.05,
        taxPct: 18,
        makerWithTaxPct: 0.0236,
        takerWithTaxPct: 0.059,
        liquidationPct: 0.1,
        liquidationWithTaxPct: 0.118,
        offer: 'exchange-verified',
        offerEffectiveFrom: at - 86400000,
        windowMinutes: 30,
      },
    }),
  )
  await page.route('**/api/paper/eth/*?**', (route) => {
    const u = new URL(route.request().url())
    const name = u.pathname.split('/').at(-1)
    reports.add(String(name))
    expect(u.searchParams.has('date')).toBe(true)
    if (name === 'decisions') {
      expect(u.searchParams.get('tf')).toBe('5m')
      return route.fulfill({
        json: {
          rows: [
            {
              id: 80,
              scannerId: reader,
              scannerName: 'Reactive Trail System',
              symbol: 'ETHUSD',
              tf: '5m',
              at,
              action: 'rejected:risk re-entry cooldown',
              kind: 'entry',
              side: 'long',
              price: 1450,
            },
          ],
        },
      })
    }
    if (name === 'gates')
      return route.fulfill({
        json: {
          rows: [
            {
              id: 81,
              scannerId: reader,
              tf: '5m',
              at,
              side: 'long',
              stage: 'execution',
              reason: 'Fresh depth unavailable',
            },
          ],
        },
      })
    if (name === 'fills')
      return route.fulfill({
        json: {
          rows: [
            {
              id: 82,
              at,
              positionId: 48155,
              scannerId: reader,
              tf: '1m',
              positionStatus: 'closed',
              side: 'sell',
              reason: 'sl',
              price: 1443.75,
              qty: 18,
              fee: 0,
              role: 'taker',
              feeWaived: true,
              feeBeforeOffer: 0.1536,
              feeDiscount: 0.1536,
              priceSource: 'depth',
            },
          ],
        },
      })
    if (name === 'performance')
      return route.fulfill({
        json: {
          summary: {
            net: -1.0722,
            commission: 0.3072,
            gross: -0.765,
            funding: 0,
            stops: 2,
            wins: 0,
            losses: 2,
            closes: 2,
          },
          groups: [],
          truncated: false,
        },
      })
    throw new Error('unexpected report ' + name)
  })
  // The older Decisions bookmark lands on the equivalent Paper view for this frame.
  await page.goto('/signals?tf=5m&symbol=BTCUSD')
  await expect(page).toHaveURL(/\/eth-scalping\/decisions\?tf=5m$/)
  await expect(page.getByText('risk re-entry cooldown', { exact: false })).toBeVisible()
  await page.getByLabel('Show', { exact: true }).selectOption('gates')
  await expect(page.getByText('Fresh depth unavailable')).toBeVisible()
  const tabs = page.getByRole('navigation', { name: 'ETH workspace' })
  await tabs.getByRole('link', { name: 'Orders & fills' }).click()
  await expect(page.getByText('1,443.75 / 18')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Delta India fee model' })).toBeVisible()
  await expect(page.getByText('0.0236%')).toBeVisible()
  await expect(page.getByText('Exchange verified')).toBeVisible()
  await expect(page.getByText('Scalper waiver', { exact: true })).toBeVisible()
  await expect(page.getByText('saved $0.1536')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Trade #48155' })).toHaveAttribute(
    'href',
    /tf=1m&trade=48155&status=closed/,
  )
  await tabs.getByRole('link', { name: 'Daily P&L' }).click()
  await expect(page.getByRole('heading', { name: 'Why trades lost' })).toBeVisible()
  await expect(page.getByText('−$1.07', { exact: true })).toBeVisible()
  await expect(page.getByText('$0.3072', { exact: true })).toBeVisible()
  expect([...reports].sort()).toEqual(['decisions', 'fills', 'gates', 'performance'])
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test('ETH market scanner shows closed-bar context, public depth, watched frames and in-app price alerts', async ({
  page,
  faults,
  isMobile,
}) => {
  void faults
  if (!isMobile) await page.setViewportSize({ width: 820, height: 1050 })
  const at = Date.now()
  const tfs = ['1m', '3m', '5m', '15m', '30m']
  await page.route('**/api/config', (route) =>
    route.fulfill({
      json: {
        runtimeProfile: 'eth-scalping',
        symbols: ['ETHUSD'],
        timeframes: tfs,
        paper: {},
        scanners: {},
        execution: { mode: 'paper' },
      },
    }),
  )
  await page.route('**/api/paper/eth/market', (route) =>
    route.fulfill({
      json: {
        at,
        frames: tfs.map((tf) => {
          const step = Number.parseInt(tf, 10) * 60_000
          const count = tf === '15m' ? 96 : 24
          return {
            tf,
            bars: Array.from({ length: count }, (_, i) => ({
              time: Math.floor(at / step) * step - (count - i) * step,
              open: 1448,
              high: 1452,
              low: 1444,
              close: 1450,
              volume: 200 + i,
            })),
          }
        }),
      },
    }),
  )
  await page.route('**/api/paper/eth/depth', (route) =>
    route.fulfill({
      json: {
        at,
        book: {
          receivedAt: at,
          exchangeAt: at,
          bids: [{ price: 1450, size: 1733 }],
          asks: [{ price: 1450.1, size: 512 }],
        },
      },
    }),
  )
  await page.goto('/eth-scalping/market?tf=5m')
  await expect(page.getByRole('heading', { name: 'ETH across timeframes' })).toBeVisible()
  await expect(page.getByText('1,733')).toBeVisible()
  await expect(page.getByText('0.69 bps spread')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Open 5m in Vela' })).toHaveAttribute(
    'href',
    '/eth-scalping/chart?tf=5m',
  )
  await page.getByRole('button', { name: 'Watch 5m', exact: true }).click()
  await page.getByRole('button', { name: 'Watchlist only' }).click()
  await expect(page.getByRole('heading', { name: 'ETHUSD · 1m' })).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'ETHUSD · 5m' })).toBeVisible()
  await page.getByLabel('Price (USD)').fill('1451')
  await page.getByRole('button', { name: 'Add alert' }).click()
  await expect(page.getByText('Above 1,451', { exact: true })).toBeVisible()
  await page.evaluate(() => {
    const tick = (price: number) =>
      window.dispatchEvent(
        new CustomEvent('fixture-sse', {
          detail: { name: 'tick', data: { symbol: 'ETHUSD', price, time: Date.now() } },
        }),
      )
    tick(1450)
    tick(1452)
  })
  await expect(page.getByText('ETHUSD crossed above 1,451.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Rearm' })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('button', { name: 'Unwatch 5m' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Rearm' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test('one scanner links the ETH close, recorded fill, Vela and reports without crossing frames', async ({
  page,
  writes,
  faults,
  isMobile,
}) => {
  void faults
  const scannerId = 'liquidity-trail-matrix-author-native'
  const frame = 300000,
    closeAt = Math.floor(Date.now() / frame) * frame
  const studyId = 'volume-reclaim-nodes-zeiierman'
  await page.route('**/api/scanners?view=lite', (route) =>
    route.fulfill({
      json: [
        { ...fixtureScanners[0], id: scannerId, name: 'Liquidity Trail Matrix', enabled: true },
        {
          ...fixtureScanners[1],
          id: studyId,
          name: 'Volume Reclaim Nodes',
          author: 'Zeiierman',
          enabled: false,
        },
        {
          ...fixtureScanners[2],
          id: 'machine-learning-rsi-zeiierman',
          name: 'Held study',
          author: 'Zeiierman',
          enabled: false,
        },
      ],
    }),
  )
  await page.route('**/api/scanners/' + studyId + '/source', (route) =>
    route.fulfill({
      json: { id: studyId, patched: '//@version=5\nindicator("Nodes")\nplot(close)', inputs: {} },
    }),
  )
  const seen = new Set<string>()
  await page.route('**/api/config', (route) =>
    route.fulfill({
      json: {
        runtimeProfile: 'eth-scalping',
        execution: { mode: 'paper' },
        paper: {},
        symbols: ['ETHUSD'],
        timeframes: ['1m', '3m', '5m', '15m', '30m'],
        incubator: { paperOnlyCells: [{ symbol: 'ETHUSD', tf: '5m' }] },
        scanners: { [scannerId]: { enabled: true, pairs: [{ symbol: 'ETHUSD', tf: '5m' }] } },
      },
    }),
  )
  await page.route('**/api/candles?**', (route) => {
    const tf = new URL(route.request().url()).searchParams.get('tf')
    return route.fulfill({
      json:
        tf === '5m'
          ? Array.from({ length: 65 }, (_, i) => ({
              time: closeAt + (i - 64) * frame,
              open: 1451,
              low: 1449,
              high: 1460,
              close: i === 64 ? 1458 : 1453.5,
              volume: 5,
            }))
          : [],
    })
  })
  await page.route('**/api/paper/eth/live?**', (route) => {
    const tf = new URL(route.request().url()).searchParams.get('tf')
    return route.fulfill({
      json: {
        tf,
        closeAt,
        at: closeAt + 2000,
        rows:
          tf === '5m'
            ? [
                {
                  scannerId,
                  source: 'live',
                  completedAt: closeAt + 1300,
                  decisions: [
                    {
                      symbol: 'ETHUSD',
                      tf,
                      scannerId,
                      barTime: closeAt - frame,
                      at: closeAt + 1000,
                      id: 13,
                      side: 'long',
                      kind: 'entry',
                      price: 1453.5,
                      action: 'opened',
                      tp: [],
                    },
                  ],
                  lastFill: {
                    scannerId,
                    at: closeAt + 1700,
                    positionId: 101,
                    qty: 3,
                    price: 1454.25,
                    reason: 'entry',
                    fee: 0.03,
                  },
                },
              ]
            : [],
      },
    })
  })
  await page.route('**/api/journal?**', (route) => {
    const q = new URL(route.request().url()).searchParams
    if (q.get('scanner') === scannerId) seen.add(q.get('tf') + ':' + q.get('status'))
    if (q.get('scanner') === scannerId && q.get('status') === 'closed' && q.get('limit') === '200') {
      const record = {
        id: 101,
        book: 'paper',
        status: 'closed',
        scannerName: 'Liquidity Trail Matrix',
        scannerId,
        tf: '5m',
        symbol: 'ETHUSD',
        side: 'long',
        entryPrice: 1454.25,
        exitPrice: 1456.5,
        entryAt: closeAt + 1700,
        exitAt: closeAt + 2000,
        net: 1,
        r: 0.5,
        fills: [
          { reason: 'entry', at: closeAt + 1700, qty: 3, price: 1454.25, fee: 0.03 },
          { reason: 'tp1', at: closeAt + 2000, qty: 3, price: 1456.5, fee: 0 },
        ],
      }
      const rows = [
        record,
        { ...record, id: 102, tf: '1m' },
        { ...record, id: 103, scannerId: 'other' },
        { ...record, id: 104, book: 'shadow' },
        { ...record, id: 105, fills: [] },
      ]
      return route.fulfill({ json: { rows, total: rows.length, offset: 0, summary: {} } })
    }
    return route.fulfill({ json: { rows: [], total: 0, summary: { closed: 0, net: 0, commission: 0 } } })
  })
  await page.route('**/api/paper/eth/fills?**', (route) => {
    const q = new URL(route.request().url()).searchParams
    expect(q.get('tf')).toBe('5m')
    expect(q.get('scanner')).toBe(scannerId)
    const record = {
      id: 125,
      scannerId,
      scannerName: 'Liquidity Trail Matrix',
      tf: '5m',
      at: closeAt + 2000,
      positionId: 101,
      side: 'sell',
      price: 1456.5,
      qty: 3,
      reason: 'tp1',
      fee: 0,
      feeWaived: true,
      feeDiscount: 0.09,
      accountingPending: 0,
    }
    return route.fulfill({
      json: {
        rows: [
          record,
          { ...record, id: 126, tf: '1m', price: 1111 },
          { ...record, id: 127, scannerId: 'different', price: 2222 },
        ],
      },
    })
  })
  await page.goto('/eth-scalping?tf=5m')
  const context = page.getByRole('region', { name: 'ETH scanner context' })
  const nav = page.getByRole('navigation', { name: 'ETH workspace' })
  await expect(context.getByText('Last closed bar $1,453.5')).toBeVisible()
  await expect(page).toHaveTitle(/Paper desk · ETHUSD 5m/)
  const plot = page.locator('.desk-vela .vela-container canvas').first()
  await expect(plot).toBeVisible()
  await expect
    .poll(() =>
      page.evaluate(() => {
        const w = window as unknown as {
          __vnChart: { renderer: { getConfig(): { timeScale: { timezone: string } } } }
          firstDeskChart: unknown
        }
        w.firstDeskChart = w.__vnChart
        return (
          w.__vnChart?.renderer.getConfig().timeScale.timezone ===
          Intl.DateTimeFormat().resolvedOptions().timeZone
        )
      }),
    )
    .toBe(true)
  const rail = page.getByRole('region', { name: 'Scanner feed' })
  await rail.getByRole('button', { name: 'Signals' }).click()
  await rail.getByRole('searchbox').fill('liquidity')
  await expect(rail.getByText('+1.30s')).toBeVisible()
  await rail.getByRole('link', { name: /Focus Liquidity Trail Matrix/ }).click()
  await expect(page.getByLabel('Focus scanner')).toHaveValue(scannerId)
  await expect(context.getByText('opened')).toBeVisible()
  await expect(context.getByText('3 @ 1,454.25')).toBeVisible()
  await expect(context.getByRole('link', { name: /Last fill/ })).toHaveAttribute('href', /trade=101/)
  await expect(page.getByRole('region', { name: 'ETH price chart' })).toHaveCount(1)
  await expect.poll(() => seen.has('5m:closed')).toBe(true)
  await expect
    .poll(() =>
      page.evaluate(() => {
        const w = window as unknown as { __vnChart: unknown; firstDeskChart: unknown }
        return w.__vnChart === w.firstDeskChart
      }),
    )
    .toBe(true)
  const markers = () =>
    page.evaluate(() =>
      (window as unknown as { __vnChart: Vela }).__vnChart.marks
        .all()
        .filter((m) => m.group === 'bot-fills')
        .map((m) => m.time)
        .sort(),
    )
  await expect.poll(markers).toEqual([closeAt + 1700, closeAt + 2000])
  const preview = page.getByRole('button', { name: 'Pine preview' })
  await expect(preview).toHaveAttribute('aria-pressed', 'false')
  const addStudy = page.getByLabel('Add Zeiierman chart study')
  await expect(addStudy.locator('option')).toHaveCount(2)
  const loaded = page.waitForResponse('**/api/scanners/' + studyId + '/source')
  await addStudy.selectOption(studyId)
  await loaded
  await expect(page.getByLabel('Focus scanner')).toHaveValue(scannerId)
  await expect.poll(markers).toEqual([closeAt + 1700, closeAt + 2000])
  await expect(preview).toHaveAttribute('aria-pressed', 'true')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.getByRole('button', { name: /Volume Reclaim Nodes/ }).click()
  await preview.click()
  await preview.click()
  await expect(preview).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(markers).toEqual([closeAt + 1700, closeAt + 2000])
  await preview.click()
  await expect(preview).toHaveAttribute('aria-pressed', 'false')
  await page.getByRole('link', { name: 'Clear scanner focus' }).click()
  await expect.poll(markers).toEqual([])
  await page.getByLabel('Focus scanner').selectOption(scannerId)
  await expect.poll(markers).toEqual([closeAt + 1700, closeAt + 2000])
  const activity = page.getByRole('region', { name: 'Paper activity' })
  await activity.getByRole('button', { name: 'Fills', exact: true }).click()
  await expect(activity.getByText('3 @ 1,456.5')).toBeVisible()
  await expect(activity.getByText(/Scalper waiver/)).toBeVisible()
  await expect(activity.locator('li')).toHaveCount(1)
  if (process.env.ETH_PREVIEW)
    await page.screenshot({
      path: process.env.ETH_PREVIEW + '/station-' + (isMobile ? 'phone' : 'desktop') + '.png',
      fullPage: true,
    })
  await activity.getByRole('link', { name: 'Trade #101' }).click()
  await expect(page).toHaveURL(new RegExp('/journal\\?tf=5m&scanner=' + scannerId + '&status=all&trade=101'))
  await nav.getByRole('link', { name: 'Desk', exact: true }).click()
  await expect(page.getByLabel('Focus scanner')).toHaveValue(scannerId)
  await expect(plot).toBeVisible()
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
  expect(await fits()).toBe(true)
  if (!isMobile) {
    await page.setViewportSize({ width: 820, height: 1080 })
    expect(await fits()).toBe(true)
  }
  await nav.getByRole('link', { name: 'Chart', exact: true }).click()
  await expect(page).toHaveURL(new RegExp('chart\\?tf=5m&family=willy&add=' + scannerId))
  await expect(page.getByLabel('Timeframe', { exact: true })).toHaveValue('5m')
  // A section link carries the frame and the focused scanner into the section it opens.
  await expect(nav.getByRole('link', { name: 'Trades', exact: true })).toHaveAttribute(
    'href',
    '/eth-scalping/journal?tf=5m&scanner=' + scannerId,
  )
  await page.getByLabel('Timeframe', { exact: true }).selectOption('1m')
  await expect(context.getByText('Not assigned on 1m')).toBeVisible()
  await expect(context.getByText('Missing latest close')).toBeVisible()
  await expect(context.getByText('3 @ 1,454.25')).toHaveCount(0)
  await expect(nav.getByRole('link', { name: 'Scanners', exact: true })).toHaveAttribute(
    'href',
    '/eth-scalping/willy?tf=1m&scanner=' + scannerId,
  )
  expect(await fits()).toBe(true)
  expect(writes).toEqual([])
})
