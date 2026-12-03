import { test, expect } from './fixtures'

test('journal makes archive scope and simulated fills visible without changing history defaults', async ({
  page,
  writes,
  faults,
}, info) => {
  void faults
  const seen: string[] = []
  await page.route('**/api/journal?**', async (route) => {
    const history = new URL(route.request().url()).searchParams.get('history') ?? 'current'
    seen.push(history)
    const archived = history !== 'current'
    await route.fulfill({
      json: {
        at: Date.now(),
        book: 'paper',
        total: 1,
        offset: 0,
        limit: 50,
        summary: {
          archived: archived ? 1 : 0,
          closed: 1,
          open: 0,
          pending: 0,
          cancelled: 0,
          net: archived ? -18.27 : 116.25,
          commission: 2,
          funding: 0,
          grossTrading: 118.25,
          wins: 1,
          losses: 0,
          winRate: 100,
          profitFactor: null,
          noLosses: true,
          sumR: 0.4,
          avgR: 0.4,
          unknownFunding: 0,
          unknownNet: 0,
          unknownRisk: 0,
          accountingPending: 0,
        },
        rows: [
          {
            id: 701,
            book: 'paper',
            archived,
            status: 'closed',
            scannerId: 'scanner-0',
            scannerName: 'Maker scanner',
            symbol: 'SOLUSD',
            tf: '15m',
            side: 'long',
            evidenceScope: 'account',
            entryAt: Date.now() - 60000,
            exitAt: Date.now(),
            entryPrice: 100,
            exitPrice: 101,
            qty: 1,
            qtyOpen: 0,
            net: 0.4,
            risk: 1,
            margin: 50,
            slOriginal: 99,
            targets: [102, 104, 106],
            r: 0.4,
            peakR: 99,
            peakCapture: {
              basis: 'sampled-marked-net-r-v1',
              coverage: 'sampled',
              peakR: 0.55,
              peakAt: Date.now() - 30000,
              netR: 0.4,
              givebackR: 0.15,
              kept: 0.4 / 0.55,
              reason: null,
            },
            commission: 0.2,
            funding: 0,
            mlProbability: null,
            exitReason: 'trail',
            source: 'limit-candle-model',
            fleetSource: archived ? 'unknown' : 'copy',
            entrySizeScale: archived ? null : 1 / 3,
            accountingPending: false,
          },
        ],
      },
    })
  })
  await page.goto('/trades?book=paper')
  const history = page.getByRole('combobox', { name: 'Journal history', exact: true })
  await expect(history).toBeVisible()
  await expect(history).toHaveValue('current')
  await expect(page.getByRole('combobox', { name: 'Closing period' })).toHaveValue('all')
  await expect(page.getByRole('option', { name: 'All dates', exact: true })).toBeAttached()
  await expect(page.getByRole('note', { name: 'Journal history scope' })).toContainText(
    'archived by account resets are excluded',
  )
  await expect(page.getByText('Candle model · tick/queue unverified')).toBeVisible()
  await expect(page.getByText('Copy ⅓', { exact: true })).toBeVisible()
  await expect(page.getByText('Copy ½', { exact: true })).toHaveCount(0)
  await expect(page.getByText(/cannot establish an executable peak/)).toBeVisible()
  await expect(page.getByText('+0.55R', { exact: true })).toBeVisible()
  await expect(page.getByText('+99.00R', { exact: true })).toHaveCount(0)
  await history.selectOption('all')
  await expect(page.getByRole('note', { name: 'Journal history scope' })).toContainText(
    'totals include retained trades',
  )
  await expect(page.getByText('−18.27', { exact: true })).toBeVisible()
  await expect(page.getByText('Origin unknown', { exact: true }).filter({ visible: true })).toBeVisible()
  expect(seen).toContain('current')
  expect(seen).toContain('all')
  expect(writes).toEqual([])
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: info.outputPath('journal-accuracy.png'), fullPage: true })
})

test('populated journal uses one pager, keeps totals and fits without sticky paint layers', async ({
  page,
  writes,
  faults,
}, info) => {
  void faults
  await page.route('**/api/journal?**', async (route) => {
    const params = new URL(route.request().url()).searchParams
    const limit = Number(params.get('limit'))
    const offset = Number(params.get('offset'))
    expect(limit).toBe(10)
    const now = Date.now()
    const rows = Array.from({ length: 50 }, (_, i) => ({
      id: 900 + i,
      book: 'paper',
      archived: false,
      status: 'closed',
      scannerId: 'scanner-0',
      scannerName: 'Long journal scanner · recorded execution evidence and source coverage',
      symbol: 'SOLUSD',
      tf: '15m',
      side: 'long',
      evidenceScope: 'account',
      entryAt: now - 3600000,
      exitAt: now - i * 60000,
      entryPrice: 100,
      exitPrice: 101,
      qty: 1,
      qtyOpen: 0,
      net: 0.8,
      risk: 2,
      margin: 50,
      slOriginal: 98,
      targets: [102, 104, 106],
      r: 0.4,
      peakR: 0.7,
      commission: 0.2,
      funding: 0,
      mlProbability: null,
      exitReason: 'trail',
      source: 'limit-tick-depth-model',
      fleetSource: 'own',
      entrySizeScale: 1,
      accountingPending: false,
    }))
    await route.fulfill({
      json: {
        at: now,
        book: 'paper',
        total: 50,
        offset,
        limit,
        rows: rows.slice(offset, offset + limit),
        summary: {
          archived: 0,
          closed: 50,
          open: 0,
          pending: 0,
          cancelled: 0,
          net: 40,
          commission: 10,
          funding: 0,
          grossTrading: 50,
          wins: 50,
          losses: 0,
          winRate: 100,
          profitFactor: null,
          noLosses: true,
          sumR: 20,
          avgR: 0.4,
          unknownFunding: 0,
          unknownNet: 0,
          unknownRisk: 0,
          accountingPending: 0,
        },
      },
    })
  })
  await page.goto('/trades?bookScope=all')
  await expect(page.getByRole('button', { name: '#900 · detail', exact: true })).toBeVisible()
  expect(await page.locator('.main').evaluate((e) => getComputedStyle(e).overflowY)).toBe('visible')
  expect(await page.locator('.topbar').evaluate((e) => getComputedStyle(e).backdropFilter)).toBe('none')
  await expect(page.locator('.trade-journal .data-card')).toHaveCount(10)
  await expect(page.locator('.trade-journal .pagination')).toHaveCount(0)
  await expect(page.locator('.journal-pagination')).toContainText('1–10 of 50 · Page 1 / 5')
  await page.locator('.journal-pagination').getByRole('button', { name: 'Next', exact: true }).click()
  await expect(page.getByRole('button', { name: '#910 · detail', exact: true })).toBeVisible()
  await expect(page.locator('.journal-pagination')).toContainText('11–20 of 50 · Page 2 / 5')
  await expect(page.getByLabel('Journal history', { exact: true })).toHaveValue('current')
  await page.evaluate(() => window.scrollTo(0, 950))
  expect(await page.locator('.main').evaluate((e) => e.scrollTop)).toBe(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  expect(writes).toEqual([])
  await page.screenshot({ path: info.outputPath('journal-scrolled.png'), fullPage: false })
})
