import { readFileSync } from 'node:fs'
import { test, expect } from './fixtures'
import { frames, forwardNames, type Desk } from '../../shared/meme'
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
      start: now - 864000000,
      paused: false,
      errors: [],
      productsAt: now,
      forward: {
        mode: 'observation',
        version: 1,
        account: now - 864000000,
        since: now - 863000000,
        through: Math.floor(now / 60000) * 60000,
        expected: 3,
        scanned: 3,
        missed: 0,
        rows: forwardNames.map((name) => ({
          name,
          setups: 7,
          open: 1,
          closed: 4,
          wins: 2,
          rejected: 1,
          filtered: name.includes('filtered') ? 1 : 0,
          incomplete: 0,
          pending: 1,
          net: 2,
          pf: 1.4,
          days: 8,
          sharpe: 0.21,
        })),
      },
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
    return r.fulfill({ json: sample(u.get('symbol')!, u.get('tf')!) })
  })
  await page.route('**/api/paper/desks/meme/control', (r) => {
    log.push(r.request().postDataJSON().action)
    return r.fulfill({ json: { ok: true } })
  })
  await page.goto(base + '/desks/meme')
  await expect(page.getByRole('link', { name: 'Meme Paper' })).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('img', { name: /Closed 5m/ }).first()).toBeVisible()
  await expect(page.locator('.mm-list button')).toHaveCount(data.symbols.length)
  if (!source) {
    await page.getByText('Meme forward tests', { exact: true }).click()
    for (const name of forwardNames) await expect(page.getByText(name, { exact: true })).toBeVisible()
    await expect(page.getByText('Profit factor 1.400')).toHaveCount(4)
    await expect(page.getByText('Daily Sharpe 0.210')).toHaveCount(4)
    await expect(page.locator('.mm-portfolio')).toContainText('$1,000')
    expect(log).toEqual([])
  }
  for (const w of info.project.name === 'phone' ? [375, 320] : [1440, 1024, 768]) {
    await page.setViewportSize({ width: w, height: w > 1000 ? 1024 : 844 })
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
      .toBeLessThanOrEqual(1)
    if (process.env.MEME_SHOTS)
      await page.screenshot({ path: process.env.MEME_SHOTS + '/meme-' + w + '.png', fullPage: true })
  }
  await page.getByLabel('Find coin').fill('pepe')
  await page.locator('.mm-list button').first().click()
  for (const tf of frames) {
    await page.getByRole('button', { name: tf, exact: true }).click()
    await expect(page.getByRole('heading', { name: '1000PEPEUSD · ' + tf, exact: true })).toBeVisible()
    await expect(
      page.getByRole('img', { name: 'Closed ' + tf + ' candles with volume and EMA 9 and 21' }).first(),
    ).toBeVisible()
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
  expect(log).toEqual([])
  await page.getByRole('button', { name: 'Pause entries' }).click()
  await expect.poll(() => log).toEqual(['pause'])
  expect(writes).toEqual([])
})
