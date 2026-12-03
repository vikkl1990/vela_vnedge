import { test, expect } from './fixtures'
test('loss diagnosis shows execution costs and blocked winners, uses IST dates and performs no writes', async ({
  page,
  writes,
  faults,
}) => {
  void faults
  const requests: URL[] = []
  await page.route('**/api/trade-monitor/diagnostics?*', (route) => {
    requests.push(new URL(route.request().url()))
    return route.fulfill({
      json: {
        from: 0,
        to: 1,
        book: 0,
        truncated: false,
        promotionEligible: false,
        groups: [
          {
            key: 'policy',
            scanner: 'Test ADX',
            symbol: 'ETHUSD',
            tf: '1h',
            policyId: 'frozen-policy',
            closed: 4,
            net: -12,
            stops: 3,
            stopBelowHalfR: 3,
            stopsNeverGreen: 1,
            stopExecutionCost: 2.4,
            stopExecutionMeasured: 3,
            stopTriggerOvershoot: 1,
            stopAfterTriggerCost: 1.4,
            entriesOverFiveMinutes: 2,
            modeledMakerEntries: 3,
            reviews: 4,
            waits: [
              {
                seconds: 300,
                controls: 4,
                skipped: 2,
                losersAvoided: 1,
                winnersBlocked: 1,
                discoveryDelta: -3,
              },
            ],
            invalidation: { controls: 0, skipped: 0, losersAvoided: 0, winnersBlocked: 0, discoveryDelta: 0 },
          },
        ],
      },
    })
  })
  await page.goto('/monitor')
  await page.getByRole('tab', { name: /what-if exits/i }).click()
  await expect(page.getByRole('heading', { name: 'Why trades lost', exact: true })).toBeVisible()
  await expect(page.getByText('Test ADX', { exact: true })).toBeVisible()
  await page.getByText('Compare wait and invalidation hypotheses', { exact: true }).click()
  await expect(page.getByText(/1 losers avoided \/ 1 winners blocked/)).toBeVisible()
  await expect(page.getByText(/Entry comparisons are discovery only/)).toBeVisible()
  await page.getByLabel('Trading day (IST)').fill('2026-12-02')
  const from = Date.parse('2026-12-02T00:00:00+05:30')
  await expect
    .poll(() =>
      requests.some(
        (u) =>
          Number(u.searchParams.get('from')) === from && Number(u.searchParams.get('to')) === from + 86400000,
      ),
    )
    .toBe(true)
  expect(writes).toEqual([])
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})
