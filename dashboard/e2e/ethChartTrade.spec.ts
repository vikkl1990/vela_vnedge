import type { Vela } from '@luxalgo/vela'
import { test, expect } from './fixtures'

const M = 300_000
const T = Math.floor(Date.now() / M) * M - 200 * M
const bars = Array.from({ length: 200 }, (_, i) => ({
  time: T + i * M,
  open: 100.5,
  high: 104.5,
  low: 98.5,
  close: 101,
  volume: 1000,
}))
const position = {
  id: 81,
  scannerId: 'manual-desk',
  scannerName: 'Manual order',
  symbol: 'ETHUSD',
  tf: '5m',
  side: 'long',
  status: 'open',
  qty: 4,
  qtyOpen: 4,
  contractValue: 0.01,
  entryPrice: 100,
  entryAt: T + 150 * M,
  markPrice: 101,
  sl: 99,
  slOriginal: 99,
  tp: [102, 104],
  tpHit: [false, false],
  legs: [2, 2],
  liqPrice: 80,
  margin: 52,
  unrealizedPnl: 0.04,
  realizedPnl: 0,
  fees: 0.01,
}
type Chart = { __vnChart?: Vela }

/** The y, inside the chart canvas, of the drawing whose label contains `label`. */
const lineY = (page: import('@playwright/test').Page, label: string) =>
  page.evaluate((text) => {
    const c = (window as unknown as Chart).__vnChart
    const d = (c?.drawings.all() as Array<{ id: string; text?: { value?: string } }> | undefined)?.find(
      (row) => row.text?.value?.includes(text),
    )
    if (!c || !d) return null
    for (let y = 0; y < 900; y += 1) if (c.drawings.at(300, y)?.id === d.id) return y
    return null
  }, label)

test('the Cockpit chart moves a stop, part-closes, cancels and places an order only after a confirmation', async ({
  page,
  writes,
  isMobile,
}) => {
  void writes
  test.skip(isMobile, 'dragging a chart line needs a pointer')
  await page.setViewportSize({ width: 1440, height: 900 })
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
  await page.route('**/api/candles?**', (route) => route.fulfill({ json: bars }))
  await page.route('**/api/positions', (route) => route.fulfill({ json: [position] }))
  await page.route('**/api/journal?**', (route) => {
    const pending = new URL(route.request().url()).searchParams.get('status') === 'pending'
    return route.fulfill({
      json: {
        total: pending ? 1 : 0,
        rows: pending
          ? [
              {
                id: 90,
                book: 'paper',
                status: 'pending',
                scannerId: 'cockpit-test',
                scannerName: 'Cockpit test scanner',
                symbol: 'ETHUSD',
                tf: '5m',
                side: 'short',
                pending: { price: 103.5, expiresAt: Date.now() + 600_000 },
              },
            ]
          : [],
      },
    })
  })
  const sent: Array<{ path: string; body: unknown }> = []
  const record = (status: number, json: unknown) => (route: import('@playwright/test').Route) => {
    sent.push({ path: new URL(route.request().url()).pathname, body: route.request().postDataJSON() })
    return route.fulfill({ status, json })
  }
  await page.route('**/api/positions/81/levels', record(200, position))
  await page.route('**/api/positions/81/close', record(200, position))
  await page.route('**/api/paper/eth/orders/90/cancel', record(200, { cancelled: 90 }))
  await page.route(
    '**/api/paper/eth/manual-order',
    record(409, { error: 'risk or available margin cannot fund the $50 scanner minimum' }),
  )

  await page.goto('/eth-scalping/cockpit?tf=5m')
  const panel = page.getByRole('region', { name: 'Chart trading' })
  await expect(panel).toContainText('#81 long')
  await expect(panel).toContainText('stop 99')
  await expect(panel).toContainText('#90 short')

  // Entry, stop, two targets and the resting order are on the chart; only stop and targets drag.
  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          (window as unknown as Chart).__vnChart?.drawings.all() as Array<{ locked: boolean }> | undefined
        )?.map((d) => d.locked),
      ),
    )
    .toEqual([true, false, false, false, true])

  const canvas = (await page.locator('.chart-main canvas').first().boundingBox())!
  const drag = async (label: string, dy: number) => {
    const y = await lineY(page, label)
    expect(y, `${label} line is on the chart`).not.toBeNull()
    const x = canvas.x + 300
    await page.mouse.move(x, canvas.y + y!)
    await page.mouse.down()
    await page.mouse.move(x, canvas.y + y! + dy / 2, { steps: 5 })
    await page.mouse.move(x, canvas.y + y! + dy, { steps: 5 })
    await page.mouse.up()
  }

  // Away from the price: refused on the page, nothing sent, and the line goes back.
  await drag('#81 stop', 25)
  await expect(panel.getByRole('alert')).toContainText('only be moved towards the price')
  expect(sent).toEqual([])

  // Towards the price: a confirmation first, and the request only on Apply.
  await drag('#81 stop', -25)
  const confirm = panel.getByRole('group', { name: 'Confirm level change' })
  await expect(confirm).toContainText('Move #81 stop to')
  expect(sent).toEqual([])
  await confirm.getByRole('button', { name: 'Apply' }).click()
  await expect(panel.getByRole('status')).toContainText('Stop change sent')
  expect(sent).toHaveLength(1)
  expect(sent[0].path).toBe('/api/positions/81/levels')
  const sl = (sent[0].body as { sl: number }).sl
  expect(sl).toBeGreaterThan(99)
  expect(sl).toBeLessThan(101)

  // A part close and a cancel each take two presses.
  await panel.getByRole('button', { name: '50%' }).click()
  expect(sent).toHaveLength(1)
  await panel.getByRole('button', { name: 'Close 50% of #81' }).click()
  await expect.poll(() => sent.length).toBe(2)
  expect(sent[1]).toEqual({ path: '/api/positions/81/close', body: { fraction: 0.5 } })
  await panel.getByRole('button', { name: 'Cancel' }).click()
  await panel.getByRole('button', { name: 'Cancel order #90' }).click()
  await expect.poll(() => sent.length).toBe(3)
  expect(sent[2].path).toBe('/api/paper/eth/orders/90/cancel')

  // A right-click below the market opens a long ticket with its stop at that price, and sends nothing.
  const stopY = (await lineY(page, '#81 stop'))!
  await page.mouse.move(canvas.x + 200, canvas.y + stopY - 12)
  await page.mouse.move(canvas.x + 210, canvas.y + stopY - 12)
  await page.mouse.click(canvas.x + 210, canvas.y + stopY - 12, { button: 'right' })
  const menu = page.getByRole('menu', { name: 'Chart price actions' })
  await expect(menu.getByRole('menuitem')).toHaveText(/^New long · stop 99\.\d+$/)
  await menu.getByRole('menuitem').click()
  await expect(menu).toHaveCount(0)
  const fromMenu = panel.getByRole('form', { name: 'Manual order ticket' })
  await expect(fromMenu).toContainText('New long at market')
  await expect(fromMenu).toContainText('First target pays 1.0R')
  expect(sent).toHaveLength(3)
  await fromMenu.getByRole('button', { name: 'Discard' }).click()

  // A new order is reviewed before it is sent, and the desk's refusal is shown as given.
  await panel.getByRole('button', { name: 'New long' }).click()
  const ticket = panel.getByRole('form', { name: 'Manual order ticket' })
  await expect(ticket.getByLabel('Stop')).toHaveValue('100.6')
  await expect(ticket).toContainText('First target pays 1.0R')
  await ticket.getByRole('button', { name: 'Review order' }).click()
  expect(sent).toHaveLength(3)
  await ticket.getByRole('button', { name: /^Place long/ }).click()
  await expect(panel.getByRole('alert')).toContainText('Order refused: risk or available margin')
  expect(sent[3]).toEqual({
    path: '/api/paper/eth/manual-order',
    body: { side: 'long', tf: '5m', sl: 100.6, tp: [101.4, 101.8] },
  })
})
