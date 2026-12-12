import { test, expect } from './fixtures'

// Decision 360: screener candle columns from Binance futures candles.
const M5 = 300_000

test('screener candle columns: volatility, BTC correlation and spikes from Binance candles', async ({
  page,
  faults,
}, info) => {
  void faults
  const now = Date.now()
  const start = Math.floor(now / M5) * M5 - 98 * M5 // 99 candles, the last still forming
  const wave = (i: number) => 1 + 0.01 * Math.sin(i)
  const candles = (scale: number, tradesAt: (i: number) => number) =>
    Array.from({ length: 99 }, (_, i) => {
      const c = scale * wave(i)
      return [
        start + i * M5,
        String(c),
        String(c * 1.01),
        String(c * 0.99),
        String(c),
        '1',
        0,
        '1000000',
        tradesAt(i),
      ]
    })
  const row = (symbol: string, price: number) => ({
    symbol,
    price,
    ch5: 0.1,
    ch15: 0.2,
    ch60: 0.3,
    change24hPct: 1,
    turnover24h: 5e7,
    tracked: true,
    tape5m: null,
  })
  await page.route('**/api/live/screener', (r) =>
    r.fulfill({
      json: {
        at: now,
        historyMinutes: 120,
        rows: [row('BTCUSD', 97_000), row('ETHUSD', 3_400), row('XYZUSD', 1)],
      },
    }),
  )
  await page.route('https://fapi.binance.com/fapi/v1/ticker/24hr', (r) =>
    r.fulfill({
      json: [
        { symbol: 'BTCUSDT', quoteVolume: '14400000000', priceChangePercent: '1' },
        { symbol: 'ETHUSDT', quoteVolume: '7200000000', priceChangePercent: '2' },
      ],
    }),
  )
  const asked: string[] = []
  await page.route('https://fapi.binance.com/fapi/v1/klines**', (r) => {
    const s = new URL(r.request().url()).searchParams.get('symbol')!
    asked.push(s)
    r.fulfill({
      json: s === 'ETHUSDT' ? candles(3_400, (i) => (i === 97 ? 300 : 100)) : candles(97_000, () => 100),
    })
  })
  await page.goto('/chart?symbol=BTCUSD&tf=15m')
  const panel = page.locator('#chart-screener')
  const eth = panel.locator('tbody tr').filter({ hasText: 'ETHUSD' })
  await expect(eth.locator('td').nth(11)).toHaveText('1.00', { timeout: 20_000 }) // BTC corr
  await expect(eth.locator('td').nth(12)).toHaveText('3.0×') // trades spike, last closed candle
  await expect(eth.locator('td').nth(12)).toHaveClass(/ms-hot/)
  await expect(eth.locator('td').nth(13)).toHaveText('1.0×') // volume steady
  await expect(eth.locator('td').nth(10)).toHaveText(/^\d+\.\d\d%$/) // NATR
  // not listed on Binance: blanks, and never asked for
  await expect(panel.locator('tbody tr').filter({ hasText: 'XYZUSD' }).locator('td').nth(11)).toHaveText('—')
  expect(asked).not.toContain('XYZUSDT')
  // rank by the trade spike: ETH first
  await panel.getByRole('button', { name: 'Trades ×', exact: false }).last().click()
  await expect(panel.locator('tbody tr').first()).toContainText('ETHUSD')
  // add the range column and switch the period
  await panel.getByRole('group', { name: 'Candle columns' }).getByRole('button', { name: 'Range' }).click()
  await expect(panel.locator('thead th')).toHaveCount(15)
  await panel.getByLabel('Candle period').selectOption('50')
  // Range sits beside NATR, so the spike moves one column right
  await expect(eth.locator('td').nth(11)).toHaveText(/^\d+\.\d\d%$/)
  await expect(eth.locator('td').nth(13)).toHaveText('3.0×')
  await panel.screenshot({ path: info.outputPath('screener-stats.png') })
})
