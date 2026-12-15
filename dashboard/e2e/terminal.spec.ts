import { test, expect } from './fixtures'
import { orderBook, totals, metrics, merge, bar, bands } from '../src/terminal/market'

test('display math rejects crossed books and counts only prints in the rolling window', () => {
  expect(orderBook([[2, 1]], [[1, 1]], 100)).toBeNull()
  const b = orderBook(
    [
      [99, 20],
      [98, 1],
    ],
    [[101, 5]],
    100,
  )!
  expect(b.bids[0].value).toBe(1980)
  expect(b.bids[0].distance).toBe(1)
  const prints = totals(
    [
      { at: 5000, buy: true, value: 10, count: 2 },
      { at: 6000, buy: false, value: 20, count: 3 },
      { at: 10001, buy: true, value: 10, count: 1 },
    ],
    10000,
  )
  expect(prints.at(-1)).toEqual({ seconds: 5, buy: 0, sell: 20, buys: 0, sells: 3 })
  const data = Array.from({ length: 205 }, (_, i) =>
    bar([60000 * (i + 1), 100, 102, 99, 101, 0, 0, i < 100 ? 10 : 20, 2])!,
  )
  const stat = metrics(data, data, data)
  expect(stat.gVolume).toBe(100)
  expect(stat.trades).toBe(30)
  expect(stat.corr).toBeNull()
  expect(bands(data, 19)).toEqual([101, 101, 101])
  expect(merge([data[0]], data[2], '1m')).toEqual([data[2]])
})
test('terminal separates display markets from ETH Paper and handles live data gaps', async ({
  page,
  faults,
  writes,
}) => {
  void faults
  await page.route('**/api/config', (route) =>
    route.fulfill({
      json: {
        runtimeProfile: 'eth-scalping',
        symbols: ['ETHUSD'],
        timeframes: ['1m', '3m', '5m', '15m', '30m'],
        paper: {},
        scanners: {},
        execution: { mode: 'paper' },
      },
    }),
  )
  const sockets: import('@playwright/test').WebSocketRoute[] = []
  await page.routeWebSocket(/wss:.*binance\.com/, (ws) => {
    sockets.push(ws)
  })
  await page.route(/https:\/\/.*binance\.com\//, (route) => {
    const url = new URL(route.request().url())
    const step = parseInt(url.searchParams.get('interval') ?? '1') * 60000
    const now = Date.now()
    const data = url.pathname.endsWith('klines')
      ? Array.from({ length: 240 }, (_, i) => [
          Math.floor(now / step) * step - (239 - i) * step,
          1400,
          1402,
          1399,
          1401,
          1,
          0,
          1400,
          2,
        ])
      : { bids: [[1400, 60]], asks: [[1401, 80]] }
    return route.fulfill({ json: data, headers: { 'access-control-allow-origin': '*' } })
  })
  await page.goto('/eth-scalping/control')
  const tm = page.getByRole('region', { name: 'Live market terminal' })
  await expect(tm.getByText('ETH futures · trade tape')).toBeVisible()
  await expect.poll(() => sockets.length).toBeGreaterThanOrEqual(3)
  function send(price: number, id: number) {
    const now = Date.now()
    for (const ws of sockets) {
      const msg = (stream: string, data: object) =>
        ws.send(JSON.stringify({ stream: 'ethusdt@' + stream, data }))
      if (ws.url().includes('/market/')) {
        msg('kline_1m', {
          s: 'ETHUSDT',
          k: {
            i: '1m',
            t: Math.floor(now / 60000) * 60000,
            o: 1400,
            l: 1398,
            h: 1410,
            c: price,
            q: 5000,
            n: id + 100,
          },
        })
        msg('aggTrade', { a: id, T: now, p: price, q: 100, m: false, f: 1, l: 2 })
      } else
        msg('depth20@100ms', {
          E: now,
          a: [[1401, 60]],
          b: [[1400, 70]],
          asks: [[1401, 60]],
          bids: [[1400, 70]],
        })
    }
  }
  send(1401, 1)
  await expect(tm.locator('.tm-mid')).toHaveCount(2)
  await expect(tm.locator('.tm-tape .gain').last()).toHaveText('140.1K')
  await expect(tm.getByRole('img')).toHaveCount(5)
  await tm.getByRole('button', { name: 'Expand ETHUSDT futures 1m' }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await tm.getByRole('button', { name: 'Densities', exact: true }).first().click()
  await expect(tm.locator('.tm-density')).toHaveCount(6)
  await tm.getByLabel('Minimum USDT').fill('100000')
  await expect(tm.locator('.tm-density')).toHaveCount(3)
  await tm.getByRole('button', { name: '+ Alert' }).first().click()
  await expect(tm.getByLabel('Price (USDT)')).toHaveValue('1401.00')
  await tm.getByLabel('Price (USDT)').fill('1403')
  await tm.getByRole('button', { name: 'Add alert' }).click()
  send(1404, 2)
  await expect(tm.getByText(/rose above/).first()).toBeVisible()
  await tm.getByRole('button', { name: 'Screener', exact: true }).click()
  await expect(tm.locator('.tm-stats')).toHaveCount(3)
  await tm.getByLabel('Rank by').selectOption('gVolume')
  await tm.getByRole('button', { name: 'Coin control' }).click()
  await tm.getByLabel('Terminal presets').selectOption('flow')
  await expect(tm.getByRole('img')).toHaveCount(1)
  await tm.getByLabel('Terminal presets').selectOption('full')
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await expect(tm.locator('.tm-mid')).toHaveCount(0, { timeout: 7000 })
  expect(writes).toEqual([])
})
