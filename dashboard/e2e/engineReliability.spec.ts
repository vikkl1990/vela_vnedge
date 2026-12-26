import { test, expect } from './fixtures'

test('scanner timing and rejected levels remain read-only and fit the screen', async ({
  page,
  writes,
  faults,
}) => {
  void faults
  await page.route('**/api/execution-quality', (route) =>
    route.fulfill({
      json: {
        at: Date.now(),
        mode: 'paper',
        funding: { counts: [], recent: [], method: 'Observed settlements' },
        depth: {
          books: [],
          gaps: [],
          symbols: [],
          stored: { n: 0, newest: null },
          failures: 0,
          droppedPending: 0,
          queued: 0,
          retention: 'Bounded diagnostic retention',
        },
        account: { rows: [], recent: [] },
        timing: {
          queued: 25,
          dropped: 2,
          failures: 0,
          batchLimit: 100,
          scanners: [
            {
              scannerId: 'ai-predictive-flow-zeiierman',
              tf: '15m',
              observations: 12,
              failures: 1,
              maxDispatchMs: 12000,
              averageWorkerMs: 4700,
              maxDispatchAndWaitMs: 6000,
              maxCompletionMs: 22700,
            },
          ],
          operations: [
            {
              operation: 'DELETE chart_input_windows',
              origin: 'server/src/scanners/chartWindows.ts:64',
              sqlHash: 'abc',
              observations: 2,
              maxMs: 88,
              maxCpuMs: 4,
              lastAt: Date.now(),
            },
          ],
          levelRejections: [
            {
              id: 42,
              at: Date.now(),
              scannerId: 'example',
              symbol: 'BTCUSD',
              tf: '15m',
              side: 'long',
              price: 100,
              sl: 99,
              tp: '[100.01]',
              action: 'rejected:target invalid after tick rounding',
            },
          ],
        },
      },
    }),
  )
  await page.goto('/exchange')
  await page.getByRole('tab', { name: 'Quality and audit' }).click()
  await expect(page.getByRole('heading', { name: 'Scanner timing · last 24 hours' })).toBeVisible()
  await expect(page.getByRole('cell', { name: 'ai-predictive-flow-zeiierman · 15m' })).toBeVisible()
  await expect(page.getByRole('cell', { name: '22.7s', exact: true })).toBeVisible()
  await page.getByText('Slow database operations', { exact: true }).click()
  await expect(page.getByRole('cell', { name: 'DELETE chart_input_windows' })).toBeVisible()
  await expect(page.getByRole('cell', { name: '0.09s / 0.00s' })).toBeVisible()
  await page.getByText('Tick-rounded level rejections', { exact: true }).click()
  await expect(page.getByRole('cell', { name: 'example · BTCUSD · 15m' })).toBeVisible()
  await expect(page.getByRole('cell', { name: 'rejected:target invalid after tick rounding' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
  expect(writes).toEqual([])
})

test('upgraded chart clock follows the server when the device clock is fast', async ({ page, faults }) => {
  // Imports a source module from the dev server, which a production build does not serve.
  test.skip(!!process.env.VNEDGE_E2E_BUILD, 'needs the dev server')
  void faults
  await page.route('**/api/clock', (route) => route.fulfill({ json: { now: Date.now() } }))
  await page.clock.setFixedTime(Date.now() + 60000)
  await page.goto('/chart?symbol=BTCUSD&tf=15m')
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const modulePath = '/node_modules/.vite/deps/@luxalgo_vela.js'
        // Use Vite's resolved dependency URL so this exercises the installed chart library.
        const { clockCorrection } = (await import(modulePath)) as typeof import('@luxalgo/vela')

        return Math.abs(clockCorrection.now() - Date.now() + 60000) < 5000
      }),
    )
    .toBe(true)
})
