import { test, expect } from './fixtures'

test('Pair agents explain asset-class research without presenting it as paper qualification', async ({
  page,
  faults,
  writes,
}) => {
  void faults
  await page.route('**/api/radar*', (route) =>
    route.fulfill({ json: { at: 1, hours: 24, bins: 6, tfs: [], markets: [], reserve: [] } }),
  )
  await page.route('**/api/incubator/agents', (route) =>
    route.fulfill({
      json: {
        enabled: true,
        markets: [
          {
            symbol: 'OILUSD',
            group: 'tradfi',
            sector: 'energy',
            turnover: 900000,
            eligible: true,
            reasons: [],
            account: 0,
            shadow: 0,
            tracked: 0,
            screened: 0,
            passed: 0,
            due: 2,
            cells: 2,
          },
        ],
        eligible: 1,
        scannerCount: 2,
        tfs: ['15m'],
        dueCells: 2,
        usedToday: 1,
        settings: { maxJobsPerDay: 24, scannersPerJob: 4, marketsPerJob: 3, refreshDays: 7 },
        lastAt: 0,
        status: 'Waiting for research',
        running: null,
        history: [],
        researchMode: 'peer-fit',
        nextResearch: [
          {
            id: 'trend',
            symbol: 'OILUSD',
            tf: '15m',
            fit: {
              score: 0,
              markets: 0,
              trades: 0,
              reason: 'No matching peer history; explore this scanner/market/TF',
            },
          },
        ],
      },
    }),
  )
  await page.goto('/radar')
  await page.getByRole('tab', { name: 'Pair agents', exact: true }).click()
  await page.getByText('Next research · scanner fit by asset class', { exact: true }).click()
  await expect(
    page.getByText(/These scores are not paper qualifications or profit predictions/),
  ).toBeVisible()
  await page
    .getByText('Inspect every pair · assignments, completed screens and gaps', { exact: true })
    .click()
  await expect(page.getByText('Stocks & commodities · Energy', { exact: true })).toBeVisible()
  expect(writes).toEqual([])
})

test('Signals render bounded rows, preserve filters, and sort every result', async ({
  page,
  faults,
  writes,
}, info) => {
  void faults
  const phone = info.project.name === 'phone'
  if (!phone) await page.setViewportSize({ width: 2300, height: 1000 })
  await page.goto('/signals?view=flat')
  const rows = phone ? page.locator('.data-card') : page.locator('tbody tr')
  await expect(rows).toHaveCount(phone ? 10 : 25)
  await expect(page.getByRole('button', { name: 'Next signals page' })).toBeEnabled()
  const before = await rows.first().innerText()
  await page.getByRole('button', { name: 'Next signals page' }).click()
  await expect(rows.first()).not.toHaveText(before)
  await page.getByLabel('Side', { exact: true }).selectOption('short')
  await expect(rows.first()).toContainText('Scanner 001')
  await page.getByLabel('Scanner', { exact: true }).selectOption('scanner-205')
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText('Scanner 205')
  await page.goBack()
  await expect(rows).toHaveCount(phone ? 10 : 25)
  if (phone) {
    await page.getByLabel('Sort Signals', { exact: true }).selectOption('price')
    await page.getByRole('button', { name: 'Ascending', exact: true }).click()
  } else await page.getByRole('button', { name: 'Price', exact: true }).click()
  await expect(rows.first()).toContainText('Scanner 205')
  expect(writes).toEqual([])
  await expect(page.locator('body')).not.toContainText('Something went wrong')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  if (phone) {
    await expect(rows.first().getByText('SL', { exact: true })).not.toBeVisible()
    await rows.first().locator('summary').click()
    await expect(rows.first().getByText('SL', { exact: true })).toBeVisible()
    const undersized = await page
      .locator('.data-card *')
      .evaluateAll((nodes) =>
        nodes
          .filter(
            (n) =>
              n.textContent?.trim() &&
              getComputedStyle(n).display !== 'none' &&
              parseFloat(getComputedStyle(n).fontSize) < 11,
          )
          .map((n) => ({ tag: n.tagName, size: getComputedStyle(n).fontSize })),
      )
    expect(undersized).toEqual([])
  }
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.screenshot({ path: info.outputPath('signals.png'), fullPage: true })
})

test('Grouped signals expose one inspector and real filter buttons', async ({ page, faults }, info) => {
  void faults
  await page.goto('/signals')
  await expect(page.getByRole('group', { name: 'View', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /View 1 signal$/ })).toHaveCount(
    info.project.name === 'phone' ? 10 : 25,
  )
  await page
    .getByRole('button', { name: /View 1 signal$/ })
    .first()
    .click()
  await expect(page.locator('#signal-cell-details')).toHaveCount(1)
  await expect(page.locator('#signal-cell-details')).toBeVisible()
  await page.getByRole('tab', { name: 'What became of them' }).click()
  await expect(page.getByRole('tabpanel')).toContainText('What became of the last 206 signals')
  await page.keyboard.press('g')
  await page.keyboard.press('s')
  await expect(page).toHaveURL(/\/strategies\/scanners/)
})

test('Heatmap pages every pair with keyboard selection and one detail pane', async ({
  page,
  faults,
}, info) => {
  void faults
  await page.goto('/monitor')
  const cells = page.getByRole('gridcell')
  const pageSize = info.project.name === 'phone' ? 18 : 48
  await expect(cells).toHaveCount(pageSize)
  await cells.first().focus()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('complementary', { name: 'PAIR001USD details' })).toBeVisible()
  await page.getByRole('button', { name: 'Next pairs page' }).click()
  await expect(cells.first()).toHaveAttribute(
    'aria-label',
    new RegExp(`PAIR${String(pageSize).padStart(3, '0')}USD`),
  )
  await page.getByRole('searchbox', { name: 'Find a pair' }).fill('PAIR271')
  await expect(cells).toHaveCount(1)
  await cells.first().click()
  await expect(page.getByRole('complementary', { name: 'PAIR271USD details' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: info.outputPath('monitor.png'), fullPage: true })
})

test('Legacy scanner links preserve filters; bulk changes require a dialog', async ({
  page,
  faults,
  writes,
}, info) => {
  void faults
  await page.goto('/scanners?section=catalogue&q=Scanner%20000#directory')
  await expect(page).toHaveURL(/\/strategies\/scanners\?/)
  const url = new URL(page.url())
  expect(url.searchParams.get('q')).toBe('Scanner 000')
  expect(url.hash).toBe('#directory')
  await page.getByRole('button', { name: 'Bulk actions', exact: true }).click()
  await info.attach('menu-bounds', {
    body: JSON.stringify(
      await page.getByRole('menu').evaluate((el) => ({
        rect: el.getBoundingClientRect().toJSON(),
        innerHeight,
        scrollY,
        scale: visualViewport?.scale,
        body: document.body.getBoundingClientRect().toJSON(),
      })),
    ),
    contentType: 'application/json',
  })
  await page.screenshot({ path: info.outputPath('menu-open.png') })
  await page.getByRole('menuitem', { name: 'Disable all', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  expect(writes).toEqual([])
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).not.toBeVisible()
  expect(writes).toEqual([])
  if (info.project.name === 'phone') {
    const small = await page
      .locator('.route button:visible')
      .evaluateAll((nodes) =>
        nodes
          .filter((n) => n.getBoundingClientRect().height < 43)
          .map((n) => ({ text: n.textContent, height: n.getBoundingClientRect().height })),
      )
    expect(small).toEqual([])
  }
})

test('All navigation destinations render through unavailable endpoint states', async ({
  page,
  faults,
  writes,
}) => {
  // This test visits 25 routes. Keep every per-page assertion's timeout, while
  // allowing the complete cold-build traversal more than a single-page budget.
  test.setTimeout(120_000)
  void faults
  for (const route of [
    '/',
    '/chart',
    '/eth-scalping',
    '/eth-scalping/operations',
    '/settings',
    '/strategies/scanners/scanner-0',
    '/trades/1/replay',
    '/overview',
    '/strategies',
    '/lab',
    '/live',
    '/signals/radar',
    '/trades',
    '/analytics',
    '/analytics/daily',
    '/strategies/trackers',
    '/strategies/library',
    '/strategies/incubator',
    '/strategies/decisions',
    '/signals/gates',
    '/lab/learn',
    '/exchange',
    '/settings/logs',
    '/profile',
    '/users',
  ]) {
    await page.goto(route)
    await expect(page.locator('main')).toBeVisible()
    await expect(page.locator('.route')).toBeVisible()
    await expect(page.locator('main')).not.toContainText('Something went wrong')
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), route).toBe(true)
  }
  expect(writes).toEqual([])
})

test('resting fill and cancellation events refresh the loaded journal without a scanner fire', async ({
  page,
  faults,
  writes,
}, info) => {
  void faults
  if (info.project.name === 'desktop') await page.setViewportSize({ width: 2300, height: 1000 })
  let action = 'pending:resting limit at 99.4'
  await page.route('**/api/signals?**', async (route) => {
    const { signals } = await import('./fixtures')
    await route.fulfill({ json: [{ ...signals[0], action }] })
  })
  await page.goto('/signals?view=flat')
  const row = (info.project.name === 'phone' ? page.locator('.data-card') : page.locator('tbody tr')).first()
  await expect(row).toContainText('pending')
  action = 'opened'
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('fixture-sse', { detail: { name: 'order', data: { reason: 'entry' } } }),
    ),
  )
  await expect(row).toContainText('opened')
  action = 'rejected:no fill'
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('fixture-sse', { detail: { name: 'pending', data: { type: 'cancelled', id: 1 } } }),
    ),
  )
  await expect(row).toContainText('no fill')
  await expect(page.getByText(/Recent journal: latest 500/)).toBeVisible()
  expect(writes).toEqual([])
})

test('Incubator labels capped diagnostics, keeps separate identities and refreshes read-only', async ({
  page,
  faults,
  writes,
}) => {
  void faults
  let reads = 0
  const { incubator } = await import('./incubatorFixture')
  await page.route('**/api/incubator', async (route) => {
    reads++
    await route.fulfill({ json: incubator })
  })
  await page.goto('/incubator')
  await expect(
    page.getByText('Retained sample only; older signals are not included.', { exact: true }),
  ).toBeVisible()
  await expect(page.getByRole('link', { name: 'Same scanner · native-reader', exact: true })).toBeVisible()
  await expect(
    page.getByRole('link', { name: 'Same scanner · continuation-reader', exact: true }),
  ).toBeVisible()
  await expect(page.getByText('≥120 signals', { exact: false })).toBeVisible()
  const before = reads
  await page.getByRole('button', { name: 'Refresh incubator', exact: true }).click()
  await expect.poll(() => reads).toBeGreaterThan(before)
  expect(writes).toEqual([])
})

test('Scanners explain qualified copying when the direct-paper switch is off', async ({
  page,
  faults,
  writes,
}) => {
  void faults
  const { scanners } = await import('./fixtures')
  await page.route('**/api/scanners', (route) =>
    route.fulfill({
      json: [
        {
          ...scanners[0],
          enabled: false,
          books: { account: [], shadow: ['ETHUSD'], proposed: [] },
        },
      ],
    }),
  )
  await page.goto('/scanners?section=trading&view=list')
  await expect(page.getByText('Shadow allocated', { exact: true })).toBeVisible()
  await expect(page.getByText('Paper disabled', { exact: true })).not.toBeVisible()
  expect(writes).toEqual([])
})
