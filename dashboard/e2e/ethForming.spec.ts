import { test, expect } from './fixtures'
test('live Delta tick updates only provisional script alerts and never writes Paper', async ({
  page,
  writes,
  faults,
}) => {
  void faults
  const scannerId = 'liquidity-trail-matrix-author-native',
    tf = '5m',
    symbol = 'ETHUSD',
    step = 300000
  const source =
    '//@version=5\nindicator("Live test")\nif close > 1500 and barstate.isconfirmed\n    alert("Possible long")\nplot(close)'
  await page.route('**/api/config', (route) =>
    route.fulfill({
      json: {
        runtimeProfile: 'eth-scalping',
        execution: { mode: 'paper' },
        paper: {},
        symbols: [symbol],
        timeframes: ['1m', '3m', '5m', '15m', '30m'],
        incubator: { paperOnlyCells: [{ symbol, tf }] },
        scanners: { [scannerId]: { enabled: true, pairs: [{ symbol, tf }] } },
      },
    }),
  )
  await page.route('**/api/markets', (route) =>
    route.fulfill({ json: [{ symbol, tickSize: 0.05, contractValue: 0.01, description: 'ETH' }] }),
  )
  await page.route('**/api/paper/eth/live?**', (route) => {
    const at = Date.now(),
      closeAt = Math.floor(at / step) * step
    return route.fulfill({
      json: {
        tf,
        closeAt,
        at,
        rows: [
          {
            scannerId,
            source: 'live',
            completedAt: closeAt,
            quiet: 'Context only',
            decisions: [],
            lastFill: null,
          },
        ],
      },
    })
  })
  await page.route('**/api/scanners/' + scannerId + '/source', (route) =>
    route.fulfill({ json: { id: scannerId, patched: source, source, timezone: 'Etc/UTC', inputs: {} } }),
  )
  await page.route('**/api/candles?**', (route) => {
    const end = Math.floor(Date.now() / step) * step
    return route.fulfill({
      json: Array.from({ length: 1001 }, (_, i) => ({
        time: end + (i - 1000) * step,
        open: 1450,
        close: 1450,
        high: 1460,
        low: 1440,
        volume: 20,
      })),
    })
  })
  await page.goto('/eth-scalping?tf=5m')
  const pulse = page.getByRole('region', { name: 'Provisional Willy alerts' })
  await expect(pulse).toBeVisible()
  await expect(page.getByText('Context only', { exact: true }).first()).toBeVisible()
  async function tick(price: number) {
    await page.evaluate(
      ({ price, step }) => {
        const time = Date.now()
        const send = (name: string, data: unknown) =>
          window.dispatchEvent(new CustomEvent('fixture-sse', { detail: { name, data } }))
        send('candle', {
          symbol: 'ETHUSD',
          tf: '5m',
          closed: false,
          bar: {
            time: Math.floor(time / step) * step,
            open: 1450,
            close: 1450,
            high: 1460,
            low: 1440,
            volume: 20,
          },
        })
        send('tick', { symbol: 'ETHUSD', price, time })
      },
      { price, step },
    )
  }
  await expect
    .poll(
      async () => {
        await tick(1510)
        return pulse.innerText()
      },
      { intervals: [500], timeout: 10000 },
    )
    .toContain('Possible long')
  await expect
    .poll(
      async () => {
        await tick(1450)
        return pulse.innerText()
      },
      { intervals: [500], timeout: 10000 },
    )
    .toContain('No current alert')
  await expect(pulse.getByText(/Possible long/)).toHaveCount(0)
  await pulse.getByRole('button', { name: 'Pause preview' }).click()
  await tick(1520)
  await expect(pulse.getByText('Paused')).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  expect(writes).toEqual([])
})
