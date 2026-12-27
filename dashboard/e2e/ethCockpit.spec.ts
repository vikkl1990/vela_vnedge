import { test, expect } from './fixtures'

test('the cockpit shows the ladder, the automated desk and telemetry, and exits only on a second press', async ({
  page,
  faults,
  isMobile,
}) => {
  void faults
  if (isMobile) await page.setViewportSize({ width: 390, height: 844 })
  else await page.setViewportSize({ width: 1440, height: 900 })
  await page.route('**/api/config', (route) =>
    route.fulfill({
      json: {
        runtimeProfile: 'eth-scalping',
        symbols: ['ETHUSD'],
        timeframes: ['1m', '3m', '5m', '15m', '30m', '1h', '4h'],
        execution: { mode: 'paper' },
        paper: {},
        scanners: {},
        ethScannerPaper: { minMarginUsd: 50 },
      },
    }),
  )
  const at = Date.now()
  await page.route('**/api/paper/eth/depth', (route) =>
    route.fulfill({
      json: {
        at,
        book: {
          receivedAt: at,
          exchangeAt: at,
          bids: [
            { price: 1550.0, size: 300 },
            { price: 1549.95, size: 100 },
          ],
          asks: [
            { price: 1550.05, size: 50 },
            { price: 1550.1, size: 50 },
          ],
        },
      },
    }),
  )
  const position = {
    id: 81,
    scannerId: 'cockpit-test',
    scannerName: 'Cockpit test scanner',
    symbol: 'ETHUSD',
    tf: '5m',
    side: 'long',
    status: 'open',
    qty: 1,
    qtyOpen: 1,
    entryPrice: 1540,
    markPrice: 1550,
    sl: 1534.5,
    tp: [1560],
    liqPrice: 1240,
    margin: 52.07,
    unrealizedPnl: 0.1,
    realizedPnl: 0,
    fees: 0.01,
    openedAt: at - 60_000,
  }
  await page.route('**/api/positions', (route) =>
    route.fulfill({ json: [position, { ...position, id: 82, symbol: 'BTCUSD' }] }),
  )
  const closes: string[] = []
  await page.route('**/api/positions/81/close', (route) => {
    closes.push(route.request().method())
    return route.fulfill({ json: position })
  })
  await page.route('**/api/paper/eth/fills?**', (route) =>
    route.fulfill({
      json: {
        truncated: false,
        rows: [
          {
            id: 9,
            at: at - 30_000,
            positionId: 81,
            scannerId: 'cockpit-test',
            scannerName: 'Cockpit test scanner',
            symbol: 'ETHUSD',
            tf: '5m',
            side: 'buy',
            qty: 1,
            price: 1540,
            fee: 0.01,
            reason: 'entry',
            priceSource: 'depth',
          },
        ],
      },
    }),
  )
  await page.route('**/api/paper/eth/decisions?**', (route) =>
    route.fulfill({
      json: {
        truncated: false,
        rows: [
          {
            id: 5,
            at: at - 40_000,
            kind: 'entry',
            side: 'short',
            tf: '5m',
            symbol: 'ETHUSD',
            scannerId: 'cockpit-test',
            scannerName: 'Cockpit test scanner',
            action: 'rejected:risk or available margin cannot fund the $50 scanner minimum',
            selector: { reward: -0.38, outcome: null, outcomeR: null },
          },
        ],
      },
    }),
  )
  await page.goto('/eth-scalping/cockpit?tf=5m')
  await expect(
    page.getByRole('navigation', { name: 'ETH workspace' }).getByRole('link', { name: 'Cockpit' }),
  ).toHaveAttribute('aria-current', 'page')

  const ladder = page.getByRole('region', { name: 'Order book ladder' })
  await expect(ladder.getByRole('list', { name: 'Asks' }).getByRole('listitem')).toHaveCount(2)
  await expect(ladder.getByRole('list', { name: 'Bids' }).getByRole('listitem').first()).toContainText(
    '1,550.00',
  )
  await expect(ladder).toContainText('0.32 bps')
  await expect(ladder).toContainText('60% bid heavy')

  const dock = page.getByRole('region', { name: 'Automated desk' })
  await expect(dock).toContainText('Paper')
  // Decision 380: the dock now carries the chart-trading panel for this frame's position.
  await expect(dock.getByRole('region', { name: 'Chart trading' })).toContainText('#81 long')
  const decision = dock.locator('.ck-decisions li').first()
  await expect(decision).toContainText('rejected')
  await expect(decision).toContainText('cannot fund the $50 scanner minimum')

  const tele = page.getByRole('region', { name: 'Positions, fills and connection' })
  await expect(tele.getByRole('row')).toHaveCount(2) // the heading and the one ETH position
  await expect(
    tele.getByRole('table', { name: 'Open ETH Paper positions, the selected frame first' }),
  ).toBeVisible()
  await expect(page.getByText(/Dashboard build .+ · built/)).toBeVisible()
  await expect(tele).toContainText('1.00%') // mark 1550 to stop 1534.5
  await expect(tele).toContainText('20.0%') // mark 1550 to liquidation 1240
  await expect(tele).toContainText('● Connected')

  // One press arms the exit; only the second sends it.
  await tele.getByRole('button', { name: 'Exit' }).click()
  expect(closes).toEqual([])
  // The armed button says what it will close.
  await tele.getByRole('button', { name: 'Close long 1 at market' }).click()
  await expect.poll(() => closes).toEqual(['POST'])

  // Keys: 4 selects 15m, ? opens the list; no key sends an order.
  await page.locator('body').press('4')
  await expect(page).toHaveURL(/tf=15m/)
  await page.locator('body').press('?')
  await expect(page.getByRole('complementary', { name: 'Keyboard shortcuts' })).toContainText(
    'No key places, changes or closes an order.',
  )
  // Shortcuts can be switched off on this page, and stay off.
  await page.getByRole('checkbox', { name: 'Keyboard shortcuts on this page' }).uncheck()
  await page.locator('body').press('1')
  await expect(page).toHaveURL(/tf=15m/)
  await page.getByRole('checkbox', { name: 'Keyboard shortcuts on this page' }).check()
  await page.locator('body').press('Escape')
  await expect(page.getByRole('complementary', { name: 'Keyboard shortcuts' })).toHaveCount(0)
  expect(closes).toEqual(['POST'])
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: test.info().outputPath('cockpit.png'), fullPage: true })
})
