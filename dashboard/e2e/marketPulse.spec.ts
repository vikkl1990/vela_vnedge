import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'

// Decision 362: the shared density feed on the landing page and the chart's message when candles fail.
const filler = (from: number, step: number, n: number, size: number) =>
  Array.from({ length: n }, (_, i) => ({ price: from + i * step, size }))

async function books(page: Page, now: number) {
  await page.route('**/api/live/books', (r) =>
    r.fulfill({
      json: {
        at: now,
        venue: 'delta-india',
        markets: [
          {
            symbol: 'BTCUSD',
            contractValue: 0.001,
            turnover24h: 1440e6,
            book: {
              source: 'rest',
              at: now,
              bids: [...filler(97_040, -10, 10, 5_000), { price: 97_000, size: 37_200 }],
              asks: [...filler(97_060, 10, 10, 5_000), { price: 97_500, size: 52_000 }],
            },
          },
        ],
      },
    }),
  )
  await page.route('https://fapi.binance.com/**', (r) => r.fulfill({ status: 451, json: {} }))
}

test('the landing page shows the densities between each open position and its stop or target', async ({
  page,
  faults,
}, info) => {
  void faults
  const now = Date.now()
  await books(page, now)
  await page.route('**/api/positions', (r) =>
    r.fulfill({
      json: [
        {
          id: 9,
          scannerId: 's',
          scannerName: 'Test',
          symbol: 'BTCUSD',
          tf: '15m',
          side: 'long',
          qty: 1,
          qtyOpen: 1,
          contractValue: 0.001,
          entryPrice: 97_020,
          entryAt: now - 600_000,
          sl: 96_950,
          slOriginal: 96_950,
          tp: [97_600],
          tpHit: [false],
          breakEven: false,
          markPrice: 97_050,
          unrealizedPnl: 0.03,
          realizedPnl: 0,
          fees: 0,
          riskAmount: 1,
          rMultiple: 0.4,
        },
      ],
    }),
  )
  await page.goto('/')
  const panel = page.locator('section', { hasText: 'Densities near the account' })
  await expect(panel.locator('.mp-row')).toHaveCount(1, { timeout: 20_000 })
  await expect(panel.locator('.mp-warn')).toContainText('97,500')
  await expect(panel.locator('.mp-warn')).toContainText('Large')
  await expect(panel.locator('.mp-note')).toContainText('97,000')
  await expect(panel.locator('.mp-note')).toContainText('Medium')
  await page.screenshot({ path: info.outputPath('market-pulse.png'), fullPage: true })
})

test('a failed candle load says so over the chart instead of an empty canvas', async ({ page, faults }) => {
  void faults
  await page.route('**/api/candles?**', (r) => r.fulfill({ status: 500, json: { error: 'down' } }))
  await page.goto('/chart?symbol=ETHUSD&tf=15m')
  await expect(page.locator('.vela-data-issue').first()).toContainText('No candles for ETHUSD', {
    timeout: 30_000,
  })
})
