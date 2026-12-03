import { test, expect, signals } from './fixtures'
test('signal cost budgets distinguish recorded maker inputs, current estimates and unknown history', async ({
  page,
  writes,
}, info) => {
  const rows = signals.slice(0, 3).map((s, i) => ({
    ...s,
    feeBudget:
      i === 2
        ? null
        : {
            feeR: i === 0 ? 0.0826 : 0.218,
            limitR: 1 / 6,
            entry: 100,
            stop: 99,
            crossingPct: i === 0 ? 0 : 0.1,
            maker: i === 0,
            at: Date.now(),
            phase: 'depth-admission',
            basis: i === 0 ? 'recorded-admission' : 'current-taker-estimate',
          },
  }))
  await page.route('**/api/signals?**', (r) => r.fulfill({ json: rows }))
  await page.goto('/signals?view=flat')
  if (await page.locator('.data-card').first().isVisible()) {
    await expect(page.locator('.data-card')).toHaveCount(3)
    for (const summary of await page.locator('.data-card summary').all()) await summary.click()
  }
  await expect(page.getByText('0.083R / 0.167R')).toBeVisible()
  await expect(page.getByText('Recorded · maker')).toBeVisible()
  await expect(page.getByText('Estimate · taker')).toBeVisible()
  await expect(page.getByText('Not recorded', { exact: true })).toBeVisible()
  expect(writes).toEqual([])
})
