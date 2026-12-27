import { readFileSync } from 'node:fs'
import { test, expect } from './fixtures'
import { frames, type Desk } from '../../shared/meme'
const source = process.env.MEME_DESK_SAMPLE
const base = process.env.MEME_DESK_URL ?? ''
const now = Date.now()
function sample(symbol: string, tf: string) {
  const bars = Array.from({ length: 80 }, (_, i) => ({
    time: now - (80 - i) * parseInt(tf) * 60000,
    open: 5,
    high: 6,
    low: 4,
    close: 5,
    volume: 1,
  }))
  return source ? JSON.parse(readFileSync(source + '/' + symbol + '-' + tf + '.json', 'utf8')) : { bars }
}
const symbols = ['DOGEUSD', '1000PEPEUSD', 'WIFUSD']
const data: Desk = source
  ? JSON.parse(readFileSync(source + '/view.json', 'utf8'))
  : {
      at: now,
      symbols,
      version: 1,
      mode: 'paper',
      desk: 'meme',
      start: now,
      paused: false,
      errors: [],
      productsAt: now,
      positions: [],
      signals: [],
      fills: [],
      cash: 1000,
      net: 0,
      available: 1000,
      fees: 0,
      pending: 0,
      closed: 0,
      wins: 0,
      rows: frames.flatMap((tf) =>
        symbols.map((symbol) => ({
          tf,
          symbol,
          at: now,
          price: 5,
          score: 65,
          move: 2,
          momentum: 70,
          liquidity: 65,
          risk: 20,
          relative: 1.3,
          spread: 2,
          imbalance: 0.1,
          atr: 0.05,
          rsi: 65,
          macd: 0,
          upper: 6,
          lower: 4,
          ema9: 5,
          ema21: 5,
          volume: 30000,
          triggers: [],
        })),
      ),
      quotes: Object.fromEntries(
        symbols.map((s) => [
          s,
          { at: now, bid: 4.99, ask: 5.01, bidQty: 1, askQty: 2, turnover: 30000, change: 1 },
        ]),
      ),
    }
test('Meme Paper selects each interval, shows chart and journal, and only sends explicit Paper controls', async ({
  page,
  writes,
  faults,
}, info) => {
  void faults
  const log: string[] = []
  let retriedStaleWindow = false
  const otherFeeds: string[] = []
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/candles') otherFeeds.push(r.url())
  })
  await page.route('**/api/config', (r) =>
    r.fulfill({
      json: {
        runtimeProfile: 'eth-scalping',
        execution: { mode: 'paper' },
        symbols: ['ETHUSD'],
        timeframes: frames,
        scanners: {},
      },
    }),
  )
  await page.route('**/api/paper/desks/meme', (r) => r.fulfill({ json: { ...data, servedAt: data.at } }))
  await page.route('**/api/paper/desks/meme/chart?*', (r) => {
    const u = new URL(r.request().url()).searchParams
    const snapshot = sample(u.get('symbol')!, u.get('tf')!)
    // A service close can race the desk response. Only the matching tail may render.
    if (!retriedStaleWindow && u.get('symbol') === 'DOGEUSD' && u.get('tf') === '5m') {
      retriedStaleWindow = true
      return r.fulfill({ json: { ...snapshot, bars: snapshot.bars.slice(0, -1) } })
    }
    return r.fulfill({ json: snapshot })
  })
  await page.route('**/api/paper/desks/meme/control', (r) => {
    log.push(r.request().postDataJSON().action)
    return r.fulfill({ json: { ok: true } })
  })
  await page.goto(base + '/desks/meme')
  await expect(page.getByRole('link', { name: 'Meme Paper' })).toHaveAttribute('aria-current', 'page')
  const charts = page.getByRole('region', { name: /Vela chart .*5m closed candles/ })
  await expect(charts).toHaveCount(2)
  expect(retriedStaleWindow).toBe(true)
  for (const chart of [charts.first(), charts.last()]) {
    await expect(chart.locator('.vela-container canvas').first()).toBeVisible()
    await expect(chart.locator('.vela-loading')).toHaveCount(0)
  }
  await expect(page.locator('.mm-list button')).toHaveCount(data.symbols.length)
  for (const w of info.project.name === 'phone' ? [375, 320] : [1440, 1024, 768]) {
    await page.setViewportSize({ width: w, height: w > 1000 ? 1024 : 844 })
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
      .toBeLessThanOrEqual(1)
    if (process.env.MEME_SHOTS)
      await page.screenshot({ path: process.env.MEME_SHOTS + '/meme-' + w + '.png', fullPage: true })
  }
  await page.getByRole('button', { name: 'Zoom in', exact: true }).click()
  await page.getByRole('button', { name: 'Show more', exact: true }).click()
  await page.getByLabel('Find coin').fill('pepe')
  await page.locator('.mm-list button').first().click()
  for (const tf of frames) {
    await page.getByRole('button', { name: tf, exact: true }).click()
    await expect(page.getByRole('heading', { name: '1000PEPEUSD · ' + tf, exact: true })).toBeVisible()
    const chart = page.getByRole('region', { name: 'Vela chart · 1000PEPEUSD · ' + tf + ' closed candles' })
    await expect(chart.locator('.vela-container canvas').first()).toBeVisible()
    await expect(chart.locator('.vela-loading')).toHaveCount(0)
  }
  await page.getByRole('button', { name: 'Fills', exact: true }).click()
  await page.getByRole('button', { name: 'Signals', exact: true }).click()
  await page.getByRole('button', { name: 'Results', exact: true }).click()
  await expect(page.locator('.mm-journal tbody tr')).toHaveCount(data.totals?.length ?? 0)
  if (data.totals?.length) {
    expect(data.totals.reduce((acc, x) => acc + x.closed, 0)).toBe(data.closed)
    expect(data.totals.reduce((acc, x) => acc + x.net, 0)).toBeCloseTo(data.net, 8)
  }
  await expect(page).toHaveTitle(/Meme Paper/)
  expect(otherFeeds).toEqual([])
  expect(log).toEqual([])
  await page.getByRole('button', { name: 'Pause entries' }).click()
  await expect.poll(() => log).toEqual(['pause'])
  expect(writes).toEqual([])
})
