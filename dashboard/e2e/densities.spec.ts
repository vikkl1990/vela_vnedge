import { test, expect } from './fixtures'

// Decision 359: densities in base-size bands, with the age of each resting order and round-price marks.
const filler = (from: number, step: number, n: number, size: number) =>
  Array.from({ length: n }, (_, i) => ({ price: from + i * step, size }))

test('densities show bands from the base size, order ages and round prices', async ({
  page,
  faults,
}, info) => {
  void faults
  const now = Date.now()
  await page.addInitScript((t) => {
    localStorage.setItem('vn.chart.densities', 'open')
    // BTCUSD's book on Delta was already being read 20 minutes ago, with a bid resting at 97,000 since then
    localStorage.setItem(
      'vn.chart.densityAges',
      JSON.stringify({
        markets: { 'delta|BTCUSD': { last: t - 5_000, since: t - 20 * 60_000 } },
        orders: { 'delta|BTCUSD|bid|97000': { first: t - 20 * 60_000, last: t - 5_000, atStart: true } },
      }),
    )
  }, now)
  await page.route('**/api/live/books', (r) =>
    r.fulfill({
      json: {
        at: now,
        venue: 'delta-india',
        markets: [
          {
            symbol: 'BTCUSD',
            contractValue: 0.001,
            turnover24h: 1440e6, // base: $1M a minute
            book: {
              source: 'rest',
              at: now,
              bids: [
                ...filler(97_040, -10, 10, 5_000),
                { price: 97_000, size: 37_200 }, // $3.6M: medium, round
                { price: 96_850, size: 21_700 }, // $2.1M: small
              ],
              asks: [...filler(97_060, 10, 10, 5_000), { price: 97_500, size: 52_000 }], // $5.07M: large, half step
            },
          },
        ],
      },
    }),
  )
  await page.route('https://fapi.binance.com/fapi/v1/ticker/24hr', (r) =>
    r.fulfill({ json: [{ symbol: 'BTCUSDT', quoteVolume: '14400000000', priceChangePercent: '1.2' }] }),
  )
  await page.route('https://fapi.binance.com/fapi/v1/depth**', (r) =>
    r.fulfill({
      json: {
        bids: [
          ...filler(97_049, -1, 20, 50).map((l) => [String(l.price), String(l.size)]),
          ['96900', '1600'], // $155M against a $10M base: large
        ],
        asks: filler(97_051, 1, 20, 50).map((l) => [String(l.price), String(l.size)]),
      },
    }),
  )
  await page.goto('/chart?symbol=BTCUSD&tf=15m')
  const panel = page.locator('#chart-densities')
  const rows = panel.locator('tbody tr')
  await expect(rows).toHaveCount(4, { timeout: 20_000 })
  const row = (venue: string, price: string) => rows.filter({ hasText: venue }).filter({ hasText: price })
  await expect(row('Delta India', '97,500')).toContainText('Large')
  await expect(row('Delta India', '97,500')).toContainText('○')
  await expect(row('Delta India', '97,000')).toContainText('Medium')
  await expect(row('Delta India', '97,000')).toContainText('●')
  await expect(row('Delta India', '97,000')).toContainText('≥ 20 min')
  await expect(row('Delta India', '96,850')).toContainText('Small')
  await expect(row('Delta India', '96,850')).not.toContainText('≥')
  await expect(row('Binance', '96,900')).toContainText('Large')
  // the largest multiple of its base comes first
  await expect(rows.first()).toContainText('Binance')
  await panel.screenshot({ path: info.outputPath('densities.png') })

  // only medium and up
  await panel.getByLabel('At least').selectOption('medium')
  await expect(rows).toHaveCount(3)
  // a per-coin base of $2M halves the Delta multiples: the 97,000 bid falls under small, the ask turns small
  await panel.getByRole('button', { name: 'Base size' }).click()
  await panel.getByLabel('Per-coin base sizes').fill('btcusd=2m')
  await panel.getByLabel('Per-coin base sizes').blur()
  await expect(panel.getByLabel('Per-coin base sizes')).toHaveValue('BTCUSD=2M')
  await panel.getByLabel('At least').selectOption('small')
  await expect(row('Delta India', '97,500')).toContainText('Small')
  await expect(row('Delta India', '96,850')).toHaveCount(0)
  await panel.locator('.dn-settings').screenshot({ path: info.outputPath('densities-settings.png') })
})
