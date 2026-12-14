import { expect, test, scanners } from './fixtures'
import { boardSignal, willyBoard } from './willyBoard'

const maker = 'liquidity-trail-matrix-atr-maker'
const synapse = 'synapse-trail-pro'
const sniper = 'precision-sniper'
const ict = 'ict-structure-engine'
const through = Date.UTC(2026, 11, 11, 9, 45)
type Page = Parameters<Parameters<typeof test>[2]>[0]['page']

const registry = (page: Page) =>
  page.route('**/api/scanners?view=lite', (route) =>
    route.fulfill({
      json: [
        { ...scanners[0], id: maker, name: 'Liquidity Trail Matrix · ATR Maker' },
        { ...scanners[1], id: synapse, name: 'Synapse Trail Pro', enabled: false },
        { ...scanners[2], id: sniper, name: 'Precision Sniper' },
        { ...scanners[3], id: ict, name: 'ICT Structure Engine', enabled: false },
        { ...scanners[4], id: 'bitcoin-almanac', name: 'Bitcoin Almanac', enabled: false },
      ],
    }),
  )
const noOverflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)

test('Willy workspace opens the correct scanner and frozen ETH cohort in Vela', async ({
  page,
  writes,
  faults,
}) => {
  void faults
  await registry(page)
  await page.route('**/api/chart/willy-board?*', (route) => {
    const query = new URL(route.request().url()).searchParams
    return route.fulfill({
      json: willyBoard(query.get('tf')!, {
        'Synapse Trail Pro': { state: 'ready', reader: 'author', through, bars: 500 },
        'Precision Sniper': { state: 'ready', through, bars: 500 },
      }),
    })
  })
  await page.route('**/api/chart/cohorts?*', (route) => {
    const query = new URL(route.request().url()).searchParams
    expect(query.get('symbol')).toBe('ETHUSD')
    expect(query.get('tf')).toBe('15m')
    const base = {
      symbol: 'ETHUSD',
      tf: '15m',
      signature: 'frozen-source',
      revision: 2,
      planId: 'eth-synapse',
      role: 'research',
      sourceScannerId: synapse,
    }
    return route.fulfill({
      json: [
        { ...base, id: 'plan:eth-synapse:v2:frozen', label: 'Synapse ETH' },
        { ...base, id: 'plan:sol-synapse:v2:frozen', label: 'Synapse SOL', symbol: 'SOLUSD' },
      ],
    })
  })
  await page.goto('/eth-scalping/willy?tf=15m')
  const detail = page.locator('.eth-board-detail')
  const board = page.getByRole('table', { name: /Willy Algo scripts with their latest/ })
  await expect(detail.getByRole('link', { name: 'Open scanner on Vela' })).toHaveAttribute(
    'href',
    '/eth-scalping/chart?tf=15m&family=willy&add=' + maker,
  )
  // The deep-linked source version stays selected in its row, and the row links to the same chart.
  await expect(board.getByRole('button', { pressed: true })).toHaveText('Liquidity Trail Matrix')
  await expect(
    board.getByRole('link', { name: 'Open Liquidity Trail Matrix on the 15m chart' }),
  ).toHaveAttribute('href', '/eth-scalping/chart?tf=15m&family=willy&add=' + maker)
  for (const frame of ['1m', '3m', '5m', '15m', '30m'])
    await expect(detail.getByRole('link', { name: `Open on ${frame}`, exact: true })).toHaveAttribute(
      'href',
      `/eth-scalping/chart?tf=${frame}&family=willy&add=${maker}`,
    )
  await expect(detail.getByText('Author adapter available')).toBeVisible()
  await page.getByRole('searchbox', { name: 'Find a script' }).fill('Synapse')
  await expect(page).toHaveURL(/q=Synapse/)
  await expect(board.locator('tbody tr')).toHaveCount(1)
  await board.getByRole('button', { name: 'Synapse Trail Pro' }).click()
  await expect(detail.getByRole('link', { name: 'Open scanner on Vela' })).toHaveAttribute(
    'href',
    '/eth-scalping/chart?tf=15m&family=willy&add=' + synapse,
  )
  await expect(detail.getByRole('link', { name: 'Synapse ETH · v2' })).toHaveAttribute(
    'href',
    '/eth-scalping/chart?tf=15m&family=willy&cohort=plan%3Aeth-synapse%3Av2%3Afrozen',
  )
  await expect(detail.getByRole('link', { name: 'Open on 5m', exact: true })).toHaveAttribute(
    'href',
    `/eth-scalping/chart?tf=5m&family=willy&add=${synapse}`,
  )
  await expect(page.getByText('Synapse SOL')).toHaveCount(0)
  // A script read through its configured reading opens on every frame too, and says which reading it is.
  await page.getByRole('searchbox', { name: 'Find a script' }).fill('Precision Sniper')
  await board.getByRole('button', { name: 'Precision Sniper' }).click()
  await expect(detail.getByRole('link', { name: 'Open scanner on Vela' })).toHaveAttribute(
    'href',
    '/eth-scalping/chart?tf=15m&family=willy&add=' + sniper,
  )
  await expect(detail.getByText('Configured scanner reading')).toBeVisible()
  await expect(detail.getByRole('link', { name: 'Open on 3m', exact: true })).toHaveAttribute(
    'href',
    `/eth-scalping/chart?tf=3m&family=willy&add=${sniper}`,
  )
  await expect(
    detail.getByText(
      'Each frame marks the signals the script reported through its configured reading. These are not bot fills.',
    ),
  ).toBeVisible()
  // A context script is catalogued for reading only: no per-frame replay links are offered.
  await page.getByRole('searchbox', { name: 'Find a script' }).fill('Bitcoin Almanac')
  await board.getByRole('button', { name: 'Bitcoin Almanac' }).click()
  await expect(detail.getByRole('heading', { name: 'Bitcoin Almanac' })).toBeVisible()
  await expect(detail.getByRole('link', { name: 'Open scanner on Vela' })).toBeVisible()
  await expect(detail.getByRole('link', { name: /^Open on \d+m$/ })).toHaveCount(0)
  // Every catalogued script is on the board, and the selection survives clearing the search.
  await page.getByRole('searchbox', { name: 'Find a script' }).fill('')
  await expect(board.locator('tbody tr')).toHaveCount(48)
  await expect(board.getByRole('button', { pressed: true })).toHaveText('Bitcoin Almanac')
  if ((page.viewportSize()?.width ?? 0) > 1000) {
    // On a wide screen the selected script sits beside the board, level with its top.
    await page.setViewportSize({ width: 1680, height: 1000 })
    const tops = await page.evaluate(() =>
      ['.eth-board', '.eth-board-detail'].map((s) => document.querySelector(s)!.getBoundingClientRect().top),
    )
    expect(Math.abs(tops[0] - tops[1])).toBeLessThan(2)
    expect(await noOverflow(page)).toBe(true)
    await page.setViewportSize({ width: 1024, height: 768 })
    await expect(board.getByRole('button', { pressed: true })).toBeVisible()
    expect(await noOverflow(page)).toBe(true)
  }
  await expect(page.getByRole('group', { name: 'Scalping timeframe' })).toBeVisible()
  await expect(page).toHaveTitle('VN EDGE · ETH scalping')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('ETH scalping')
  expect(await noOverflow(page)).toBe(true)
  expect(writes).toEqual([])
})

test('the scanner board shows each script state, fills in pending rows, filters, sorts and follows the frame', async ({
  page,
  writes,
  faults,
}, info) => {
  test.setTimeout(60000)
  void faults
  await registry(page)
  await page.route('**/api/chart/cohorts?*', (route) => route.fulfill({ json: [] }))
  const asked: { tf: string; at: number }[] = []
  await page.route('**/api/chart/willy-board?*', (route) => {
    const query = new URL(route.request().url()).searchParams
    expect(query.get('symbol')).toBe('ETHUSD')
    expect([...query.keys()].sort()).toEqual(['symbol', 'tf'])
    const tf = query.get('tf')!
    asked.push({ tf, at: Date.now() })
    const first = asked.filter((request) => request.tf === tf).length === 1
    const ready = { state: 'ready' as const, through, bars: 500 }
    return route.fulfill({
      json: willyBoard(
        tf,
        {
          'Liquidity Trail Matrix': {
            ...ready,
            reader: 'author',
            scannerId: 'liquidity-trail-matrix',
            entries: 4,
            latest: boardSignal('short', 12, { score: 71, outcome: 'tp1', label: 'Sell' }),
          },
          'ICT Structure Engine': {
            ...ready,
            entries: 2,
            latest: boardSignal('long', 3, { price: 3388.4, stop: null, targets: [] }),
          },
          'HTF Sweep CISD Setups': ready,
          'Precision Sniper':
            first && tf === '15m'
              ? { state: 'pending' }
              : { ...ready, entries: 7, latest: boardSignal('long', 1, { targets: [3412.25] }) },
          'Wyckoff Range Engine': { state: 'error', reason: 'Replay exceeded the heap limit.' },
          'Bitcoin Almanac': {
            state: 'unsupported',
            reader: null,
            scannerId: null,
            reason: 'Context script: it reports no trade signals.',
          },
        },
        { running: first && tf === '15m', waiting: first && tf === '15m' ? 1 : 0 },
      ),
    })
  })
  await page.route('**/api/config', (route) =>
    route.fulfill({
      json: {
        execution: { mode: 'paper' },
        incubator: { paperOnlyCells: [{ symbol: 'ETHUSD', tf: '15m' }] },
        scanners: { [maker]: { enabled: true, pairs: [{ symbol: 'ETHUSD', tf: '15m' }] } },
      },
    }),
  )
  const of = (tf: string) => asked.filter((request) => request.tf === tf)
  await page.goto('/eth-scalping/willy?tf=15m')
  const panel = page.locator('.eth-board')
  const board = page.getByRole('table', { name: /Willy Algo scripts with their latest/ })
  const rows = board.locator('tbody tr')
  const row = (name: string) => rows.filter({ has: page.getByRole('button', { name, exact: true }) })
  await expect(row('Liquidity Trail Matrix').getByText('Paper scheduled')).toBeVisible()
  await expect(rows).toHaveCount(48)
  await expect(panel.getByRole('heading', { name: 'Willy Algo scanner board' })).toBeVisible()
  await expect(
    panel.getByText(
      'The latest signal each script reported on 15m. Recorded fills appear in the trade journal.',
      { exact: false },
    ),
  ).toBeVisible()
  await expect(
    panel.getByText(
      'Replayed by the server on closed bars, refreshed at most every 5 minutes per script. 1 of 5 scripts still replaying. 1 failed.',
    ),
  ).toBeVisible()
  // Newest signal first; rows with a signal stand above every row without one.
  await expect(rows.nth(0)).toContainText('ICT Structure Engine')
  await expect(rows.nth(1)).toContainText('Liquidity Trail Matrix')
  await expect(rows.nth(2)).toContainText('HTF Sweep CISD Setups')
  await expect(rows.nth(3)).toContainText('Precision Sniper')
  await expect(rows.nth(4)).toContainText('Wyckoff Range Engine')
  const liquidity = row('Liquidity Trail Matrix')
  for (const text of [
    'Trade setup',
    'Author adapter',
    'SHORT',
    '12m ago',
    'Sell',
    '3,401.5',
    '3,390.25',
    '3,411',
    '3,421',
    '3,431',
    'Score 71',
    'TP1',
    'Ready',
    'through',
  ])
    await expect(liquidity).toContainText(text)
  await expect(liquidity.locator('td[data-label="Signals"]')).toHaveText('4')
  const ictRow = row('ICT Structure Engine')
  await expect(ictRow).toContainText('Configured reading')
  await expect(ictRow).toContainText('LONG')
  await expect(ictRow).toContainText('3m ago')
  // What the script did not report stays blank: no stop, no targets, no score, no outcome.
  await expect(ictRow.locator('td[data-label="Stop"]')).toHaveText('—')
  await expect(ictRow.locator('td[data-label="TP1–TP3"]')).toHaveText('—')
  await expect(ictRow.locator('td[data-label="Score · outcome"]')).toHaveText('—')
  await expect(row('HTF Sweep CISD Setups')).toContainText('None in the replayed bars')
  await expect(row('Precision Sniper')).toContainText('Replaying')
  await expect(row('Precision Sniper').locator('td[data-label="Signals"]')).toHaveText('—')
  await expect(row('Wyckoff Range Engine')).toContainText('Error')
  await expect(row('Wyckoff Range Engine')).toContainText('Replay exceeded the heap limit.')
  await expect(row('Bitcoin Almanac')).toContainText('Not replayed')
  await expect(row('Bitcoin Almanac')).toContainText('Context script: it reports no trade signals.')
  await expect(row('Bitcoin Almanac').locator('td').first()).toContainText('Context')
  expect(of('15m')).toHaveLength(1)
  expect(await noOverflow(page)).toBe(true)
  await page.screenshot({ path: info.outputPath('willy-board.png'), fullPage: true })

  // While a row is pending the board asks again within seconds, and the row fills in.
  await expect(row('Precision Sniper')).toContainText('Ready', { timeout: 9000 })
  expect(of('15m')).toHaveLength(2)
  const gap = of('15m')[1].at - of('15m')[0].at
  expect(gap).toBeGreaterThan(3500)
  expect(gap).toBeLessThan(9000)
  await expect(rows.nth(0)).toContainText('Precision Sniper')
  await expect(row('Precision Sniper')).toContainText('1m ago')
  await expect(row('Precision Sniper').locator('td[data-label="Signals"]')).toHaveText('7')
  await expect(
    panel.getByText(
      'Replayed by the server on closed bars, refreshed at most every 5 minutes per script. 5 scripts replayed. 1 failed.',
    ),
  ).toBeVisible()
  // Nothing is pending any more: the fast poll stops.
  await page.waitForTimeout(6500)
  expect(of('15m')).toHaveLength(2)

  // Quick filters and the sort live in the link.
  const filter = (name: string) =>
    panel.getByRole('group', { name: 'Quick filters' }).getByRole('button', { name, exact: true })
  await filter('Has signal').click()
  await expect(rows).toHaveCount(3)
  await expect(page).toHaveURL(/show=signal/)
  await expect(panel.getByText('3 of 48 scripts · 15m')).toBeVisible()
  await filter('Short').click()
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText('Liquidity Trail Matrix')
  await filter('Long').click()
  await expect(rows).toHaveCount(3)
  await filter('Short').click()
  await expect(rows).toHaveCount(2)
  await expect(page).toHaveURL(/show=signal%2Clong/)
  await expect(filter('Long')).toHaveAttribute('aria-pressed', 'true')
  await filter('Long').click()
  await filter('Has signal').click()
  await expect(rows).toHaveCount(48)
  await filter('Trade setups only').click()
  await expect(rows).toHaveCount(28)
  await expect(row('Bitcoin Almanac')).toHaveCount(0)
  await filter('Trade setups only').click()
  await expect(page).not.toHaveURL(/show=/)
  const sort = panel.getByRole('group', { name: 'Sort scripts' })
  await sort.getByRole('button', { name: 'Name', exact: true }).click()
  await expect(page).toHaveURL(/sort=name/)
  await expect(rows.nth(0)).toContainText('ABCD Harmonic Projection')
  await sort.getByRole('button', { name: 'Side', exact: true }).click()
  await expect(rows.nth(0)).toContainText('LONG')
  await expect(rows.nth(1)).toContainText('LONG')
  await expect(rows.nth(2)).toContainText('SHORT')
  await sort.getByRole('button', { name: 'Latest signal', exact: true }).click()
  await expect(page).not.toHaveURL(/sort=/)
  await expect(rows.nth(0)).toContainText('Precision Sniper')

  // Selecting a row, by keyboard too, opens its detail with the chart links of the scanner replayed.
  const detail = page.locator('.eth-board-detail')
  await row('ICT Structure Engine').getByRole('button', { name: 'ICT Structure Engine' }).focus()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(new RegExp('scanner=' + ict))
  await expect(detail.getByRole('heading', { name: 'ICT Structure Engine' })).toBeVisible()
  await expect(detail.getByText('Entry', { exact: true })).toBeVisible()
  await expect(detail.getByRole('link', { name: 'Open scanner on Vela' })).toHaveAttribute(
    'href',
    '/eth-scalping/chart?tf=15m&family=willy&add=' + ict,
  )
  await expect(detail.getByRole('link', { name: 'Open on 1m', exact: true })).toHaveAttribute(
    'href',
    `/eth-scalping/chart?tf=1m&family=willy&add=${ict}`,
  )
  await expect(
    board.getByRole('link', { name: 'Open ICT Structure Engine on the 15m chart' }),
  ).toHaveAttribute('href', '/eth-scalping/chart?tf=15m&family=willy&add=' + ict)
  // Clicking anywhere else in a row selects it as well; the row of the replayed scanner names that scanner.
  await row('Liquidity Trail Matrix').locator('td[data-label="Signals"]').click()
  await expect(page).toHaveURL(/scanner=liquidity-trail-matrix(&|$)/)
  await expect(detail.getByRole('heading', { name: 'Liquidity Trail Matrix' })).toBeVisible()
  await expect(row('Liquidity Trail Matrix')).toHaveAttribute('aria-current', 'true')
  // A script the server does not replay and the registry does not hold offers no chart link.
  await expect(row('Wyckoff Range Engine').getByRole('link')).toHaveCount(0)

  // Another frame asks for its own board.
  await page
    .getByRole('group', { name: 'Scalping timeframe' })
    .getByRole('button', { name: '5m', exact: true })
    .click()
  await expect(panel.getByText('48 of 48 scripts · 5m')).toBeVisible()
  await expect.poll(() => of('5m').length).toBe(1)
  await expect(row('Precision Sniper')).toContainText('Ready')
  await expect(
    board.getByRole('link', { name: 'Open ICT Structure Engine on the 5m chart' }),
  ).toHaveAttribute('href', '/eth-scalping/chart?tf=5m&family=willy&add=' + ict)
  expect(await noOverflow(page)).toBe(true)
  if ((page.viewportSize()?.width ?? 0) < 600) {
    // On a phone each script is a card inside the panel: nothing is wider than the screen.
    const wide = await board.evaluate((table) =>
      [table, ...table.querySelectorAll('tr, td')].some(
        (el) => el.getBoundingClientRect().right > window.innerWidth + 1,
      ),
    )
    expect(wide).toBe(false)
  }
  expect(writes).toEqual([])
})

test('a failed board refresh keeps the last board with a stale notice, and no board is not shown as empty', async ({
  page,
  writes,
  faults,
}) => {
  void faults
  await registry(page)
  await page.route('**/api/chart/cohorts?*', (route) => route.fulfill({ json: [] }))
  let asked = 0
  await page.route('**/api/chart/willy-board?*', (route) => {
    const tf = new URL(route.request().url()).searchParams.get('tf')!
    if (tf !== '15m' || ++asked > 1)
      return route.fulfill({ status: 503, json: { error: 'Script replay service is not ready' } })
    return route.fulfill({
      json: willyBoard(
        tf,
        {
          'ICT Structure Engine': {
            state: 'ready',
            through,
            bars: 500,
            entries: 1,
            latest: boardSignal('long', 3),
          },
          'Precision Sniper': { state: 'pending' },
        },
        { running: true, waiting: 0 },
      ),
    })
  })
  await page.goto('/eth-scalping/willy?tf=15m')
  const panel = page.locator('.eth-board')
  const rows = page.getByRole('table', { name: /Willy Algo scripts with their latest/ }).locator('tbody tr')
  await expect(rows.nth(0)).toContainText('ICT Structure Engine')
  await expect(panel.getByText('The board is stale')).toBeVisible({ timeout: 9000 })
  await expect(
    panel.getByText(/The latest refresh failed \(Script replay service is not ready\)/),
  ).toBeVisible()
  await expect(rows.nth(0)).toContainText('LONG')
  await expect(rows).toHaveCount(48)
  // A frame with no board at all lists the catalogue and says no signals are shown.
  await page
    .getByRole('group', { name: 'Scalping timeframe' })
    .getByRole('button', { name: '1m', exact: true })
    .click()
  await expect(panel.getByText('Scanner board unavailable')).toBeVisible()
  await expect(
    panel.getByText(
      'Script replay service is not ready. Scripts are listed from their contracts; no signals are shown.',
    ),
  ).toBeVisible()
  await expect(panel.getByText('No replay results are loaded.')).toBeVisible()
  await expect(rows).toHaveCount(48)
  await expect(panel.locator('.side')).toHaveCount(0)
  await expect(panel.getByText('Not replayed')).toHaveCount(0)
  expect(await noOverflow(page)).toBe(true)
  expect(writes).toEqual([])
})
