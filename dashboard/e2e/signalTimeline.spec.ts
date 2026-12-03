import { test, expect, signals } from './fixtures'

test('signal timeline opens on demand, keeps unknown clocks honest and makes no writes', async ({
  page,
  writes,
}) => {
  let requests = 0
  await page.route('**/api/signals?**', (r) => r.fulfill({ json: signals.slice(0, 1) }))
  await page.route('**/api/signals/1/timeline', (r) => {
    requests++
    return r.fulfill({
      json: {
        signalId: 1,
        scannerId: 'scanner-0',
        symbol: 'ETHUSD',
        tf: '15m',
        kind: 'entry',
        action: 'pending:resting limit',
        positionId: 1,
        origin: 'copy',
        sourceHash: 'fixture',
        fingerprint: 'fixture',
        attempts: 1,
        stages: [
          {
            key: 'bar-close',
            at: Date.now() - 1000,
            label: 'Source bar closes',
            detail: 'Scheduled boundary',
            basis: 'scheduled',
          },
          {
            key: 'ready',
            at: null,
            label: 'Ready for entry selection',
            detail: 'Older clock not recorded',
            basis: 'unavailable',
          },
          {
            key: 'first-fill',
            at: null,
            label: 'First entry fill',
            detail: 'No attributed entry fill recorded.',
            basis: 'unavailable',
          },
        ],
        fills: [],
        limits: [
          'Candle-model maker fill: tick/queue accuracy remains unverified.',
          'Historical input coverage remains unavailable; the timeline must preserve that uncertainty rather than fabricate a fill. '.repeat(
            8,
          ),
        ],
      },
    })
  })
  await page.goto('/signals?view=flat')
  await expect(page.getByRole('heading', { name: 'Signals', exact: true })).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Signal 1 timeline', exact: true, includeHidden: true }),
  ).toBeAttached()
  expect(requests).toBe(0)
  await page.locator('.data-card summary').click()
  await page.getByRole('button', { name: 'Signal 1 timeline', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: 'Signal #1 timeline' })).toBeVisible()
  await expect(dialog.getByText('No attributed entry fill recorded.')).toBeVisible()
  await expect(dialog.getByText('Older clock not recorded')).toBeVisible()
  await expect(
    dialog.getByText('Candle-model maker fill: tick/queue accuracy remains unverified.'),
  ).toBeVisible()
  expect(await dialog.evaluate((e) => e.scrollWidth <= e.clientWidth + 1)).toBe(true)
  await expect(dialog.locator('time').first()).toContainText(/\d{2}:\d{2}:\d{2}/)
  await dialog.getByRole('button', { name: 'Close timeline' }).click()
  await expect(dialog).not.toBeVisible()
  expect(writes).toEqual([])
})

test('selection observation never presents changed choices as profitable or paper-approved', async ({
  page,
  writes,
}) => {
  await page.goto('/signals?section=trace')
  await expect(page.getByText('Not proven for paper.', { exact: false })).toBeVisible()
  await expect(page.getByText('No hypothetical fills or profit are invented.')).toBeVisible()
  expect(writes).toEqual([])
})
