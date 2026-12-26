import { test, expect } from './fixtures'
test('one Paper platform isolates controls, filters verified fills and drops stale desks independently', async ({
  page,
  writes,
  faults,
}, info) => {
  void faults
  const start = Date.now() - 60000
  const c = {
    runtimeProfile: 'eth-scalping',
    execution: { mode: 'paper', allowProduction: false },
    timeframes: ['1m', '3m', '5m', '15m', '30m'],
    symbols: ['ETHUSD'],
    scanners: {},
    paper: {},
  }
  await page.route('**/api/config', (r) => r.fulfill({ json: c }))
  await page.route('**/api/risk', (r) =>
    r.fulfill({ json: { halted: false, ethPortfolio: { wallet: 786, available: 588 } } }),
  )
  const token = { scanner: 'Trend', tf: '3m', side: 'long', symbol: 'ETHUSD' }
  await page.route('**/api/positions', (r) =>
    r.fulfill({
      json: [{ ...token, scannerId: 'trend', id: 1, qtyOpen: 3, entryPrice: 1500, entryAt: start, sl: 1400 }],
    }),
  )
  await page.route('**/api/paper/desks/eth', (r) => {
    const at = Date.now()
    const row = {
      ...token,
      at,
      position: 1,
      action: 'Opened',
      stage: 'open',
      id: 1,
      fills: [{ id: 11, at, price: 1500, source: 'depth', qty: 3, fee: 0.1, reason: 'Entry' }],
    }
    return r.fulfill({
      json: {
        desk: 'eth',
        mode: 'paper',
        at,
        servedAt: at,
        rows: [
          row,
          { ...row, stage: 'unverified', id: 2, fills: [{ ...row.fills[0], id: 12, price: 9137 }] },
        ],
      },
    })
  })
  await page.route('**/api/paper/desks/meme', (r) => {
    const at = Date.now()
    const row = {
      ...token,
      symbol: 'DOGEUSD',
      tf: '30m',
      id: 'm-1',
      scanner: 'Momentum',
      at,
      status: 'Filled',
      score: 70,
    }
    return r.fulfill({
      json: {
        desk: 'meme',
        mode: 'paper',
        start,
        at,
        servedAt: at,
        symbols: ['DOGEUSD'],
        cash: 950,
        available: 880,
        paused: false,
        net: 2,
        errors: [],
        quotes: { DOGEUSD: { at } },
        rows: [],
        positions: [],
        pending: 0,
        signals: [row],
        fills: [
          {
            ...row,
            time: at,
            order: 'm-1/entry',
            reason: 'Entry',
            qty: 1,
            price: 0.134,
            fee: 0.01,
            exchange: at,
            levels: 2,
            net: null,
          },
        ],
        quant: {
          account: start,
          at,
          mode: 'research',
          connected: true,
          seen: 6,
          complete: 2,
          markets: 1,
          rows: [{ ...row, reason: 'missing flow' }],
        },
      },
    })
  })
  let expired = false
  await page.route('**/api/paper/desks/solana', (r) => {
    const at = Date.now()
    const buy = {
      id: 'pool',
      mint: 'sample-token',
      side: 'buy',
      reason: 'Reserve inflow',
      qty: '5000000',
      at,
      slot: 31,
      sourceSlot: 20,
      signal: at - 3000,
      network: 3000,
      usdc: 10000000,
      hash: 'f'.repeat(64),
    }
    const paper = {
      start,
      paused: false,
      cash: 89997000,
      net: 0,
      wins: 0,
      closed: 0,
      entry: buy,
      exposure: 'pool',
      residual: buy.qty,
      receipts: [buy],
      signals: [
        {
          id: 'pastpool',
          mint: 'pastmint',
          name: 'Rotated asset',
          at: at - 3000,
          slot: 19,
          hash: 'a'.repeat(64),
          gate: 'LP burn unconfirmed',
          inflow: 20,
          outcome: 'LP burn unconfirmed',
        },
      ],
      pending: null,
    }
    const research = {
      cash: 100000000,
      net: 0,
      closed: 1,
      wins: 1,
      receipts: [{ ...buy, reason: 'Benchmark only' }],
    }
    return r.fulfill({
      json: {
        desk: 'solana',
        mode: 'paper',
        at,
        servedAt: expired ? at + 60000 : at,
        slot: 31,
        rows: [
          {
            id: 'pool',
            mint: buy.mint,
            creator: 'creator',
            name: 'Pool A',
            buyers: 0,
            usd: '3400000000',
            lpBurn: 2,
            gate: 'Holders unknown',
          },
        ],
        excluded: [],
        terms: { cash: 100000000, ticket: 10000000 },
        baseline: research,
        candidate: research,
        paper,
      },
    })
  })
  const log: string[] = []
  await page.route('**/api/paper/desks/solana/control', (r) => {
    const { action, id } = r.request().postDataJSON()
    log.push(action + (id ?? ''))
    return r.fulfill({ json: { ok: true } })
  })
  let trendAt = Date.now()
  await page.route('**/api/paper/desks/trend', (r) =>
    r.fulfill({
      json: {
        version: 1,
        desk: 'trend',
        mode: 'paper',
        at: trendAt,
        servedAt: trendAt,
        start: trendAt - 86_400_000,
        initialEquity: 1000,
        balance: 1003.5,
        equity: 1004.25,
        rows: ['ETHUSD', 'BTCUSD'].map((symbol, i) => ({
          symbol,
          bid: 100,
          ask: 100.1,
          quoteAt: trendAt,
          levels: null,
          blocked: i ? 'Daily candles incomplete' : null,
        })),
        positions: [{ id: 1 }],
        trades: [],
        closed: 2,
        wins: 1,
        net: 3.5,
        errors: [],
      },
    }),
  )
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Paper platform' })).toBeVisible()
  await expect(page.locator('.pf-account')).toHaveCount(4)
  const trend = page.getByRole('region', { name: 'Trend account' })
  await expect(trend).toContainText('Daily breakout · 2 Delta India perpetuals')
  await expect(trend).toContainText('Auto entries · 1 coins blocked')
  await expect(trend).toContainText('$1,003.50')
  await expect(trend.getByRole('link', { name: 'Trend desk ↗' })).toHaveAttribute('href', '/desks/trend')
  // The Trend desk has no control here: it takes no commands from the dashboard.
  await expect(trend.getByRole('button')).toHaveCount(0)
  // A view that stops refreshing is shown as reconnecting, never as a current balance.
  trendAt -= 60_000
  await expect(trend).toContainText('Reconnecting', { timeout: 15_000 })
  await expect(trend).not.toContainText('$1,003.50')
  trendAt = Date.now()
  await expect(trend).toContainText('$1,003.50', { timeout: 15_000 })
  await expect(page.locator('.pf-row')).toHaveCount(5)
  await expect(page.getByText('Holders unknown', { exact: true })).toBeVisible()
  await page.locator('.mq summary').click()
  await expect(page.locator('.mq')).toContainText('missing flow')
  await page.locator('.mq summary').click()
  await page.getByRole('button', { name: 'Positions', exact: true }).click()
  await expect(page.locator('.pf-row')).toHaveCount(2)
  await page.getByRole('button', { name: 'Journal', exact: true }).click()
  await expect(page.locator('.pf-row')).toHaveCount(3)
  await expect(page.locator('.pf-activity')).not.toContainText('9,137')
  await expect(page.locator('.pf-activity')).not.toContainText('Benchmark only')
  for (const width of info.project.name === 'desktop' ? [1440, 1024, 768] : [375, 320]) {
    await page.setViewportSize({ width, height: 1000 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    if (process.env.CHECK_PLATFORM)
      await page.screenshot({ path: process.env.CHECK_PLATFORM + '/' + width + '.png', fullPage: true })
  }
  await page.getByLabel('Filter timeframe').selectOption('30m')
  await expect(page.locator('.pf-row')).toHaveCount(1)
  await page.locator('.pf-row summary').click()
  await expect(page.getByRole('link', { name: /Meme chart/ })).toHaveAttribute(
    'href',
    '/desks/meme?symbol=DOGEUSD&tf=30m',
  )
  await page.getByLabel('Filter timeframe').selectOption('All')
  await page.getByLabel('Filter account').selectOption('Solana')
  await expect(page.locator('.pf-row')).toHaveCount(1)
  await page.getByRole('button', { name: 'Pause Solana entries' }).click()
  await page.getByRole('button', { name: 'Cancel' }).click()
  expect(log).toEqual([])
  await page.getByRole('button', { name: 'Pause Solana entries' }).click()
  await page.getByRole('button', { name: 'Confirm' }).click()
  await expect.poll(() => log).toEqual(['pause'])
  await page.getByRole('link', { name: /Solana terminal/ }).click()
  await expect(page.getByText('Solana Paper ledger')).toBeVisible()
  const decision = page.locator('details').filter({ hasText: 'Rotated asset' })
  await expect(decision.locator('summary')).toContainText('LP burn unconfirmed')
  await decision.locator('summary').click()
  await expect(decision.getByText('Mint pastmint')).toBeVisible()
  await page.getByRole('button', { name: 'Close Solana position' }).click()
  await page.getByRole('button', { name: 'Confirm' }).click()
  await expect.poll(() => log).toEqual(['pause', 'close31'])
  expired = true
  await page.goto('/platform')
  await expect(page.locator('.pf-row')).toHaveCount(3)
  await expect(page.getByRole('button', { name: 'Pause Solana entries' })).toHaveCount(0)
  await expect(page.getByText(/Partial view/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Pause Meme entries' })).toBeVisible()
  expect(writes).toEqual([])
})
