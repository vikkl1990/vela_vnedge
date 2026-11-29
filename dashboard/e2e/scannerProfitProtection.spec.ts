import { test, expect, monitor } from './fixtures'
test('scanner-specific shadow protection shows net benefit, stress and winner harm without trading controls', async ({
  page,
  writes,
  faults,
}) => {
  void faults
  await page.route('**/api/trade-monitor', (r) =>
    r.fulfill({
      json: {
        ...monitor,
        scannerProfitStudy: {
          rule: 'owned-suite',
          startedAt: Date.now(),
          mode: 'shadow-advisory',
          promotionEligible: false,
          description: 'Fixed scanner hypotheses below 0.5R. No paper activation or promotion evidence.',
          profiles: [
            {
              name: 'Trend Impulse · continuation protection',
              rule: 'owned-profile-v1',
              description: 'Net peak ≥0.25R; five seconds on three fresh books.',
            },
          ],
          groups: [
            {
              key: 'owned:policy',
              controlBook: 'paper',
              profile: 'Trend Impulse · continuation protection',
              scanner: 'trend-impulse-channels-zeiierman',
              symbol: 'INITUSD',
              tf: '15m',
              policyId: 'owned-frozen-policy',
              enrolled: 10,
              closed: 8,
              covered: 6,
              unavailable: 2,
              triggered: 3,
              samples: 200,
              usable: 190,
              quiet: 0,
              dataUnavailable: 10,
              baselineNet: -12,
              candidateNet: -8,
              baselineR: -1.2,
              candidateR: -0.8,
              stressDeltaR: 0.2,
              stopsBefore: 4,
              stopsAfter: 2,
              losersBefore: 5,
              losersAfter: 3,
              stressLosers: 4,
              winnersCut: 1,
              winnersLost: 0,
              stressWinnersCut: 2,
              winnerGivebackR: 0.1,
            },
          ],
          recent: [
            {
              positionId: 12,
              symbol: 'PARTIUSD',
              status: 'unverified',
              reason: 'Entry lacks exact taker depth; maker models remain separate',
            },
          ],
        },
      },
    }),
  )
  await page.goto('/monitor')
  await page.getByRole('tab', { name: /what-if exits/i }).click()
  await expect(page.getByRole('heading', { name: 'Scanner-specific protection below 0.5R' })).toBeVisible()
  await expect(page.getByText('paper control', { exact: true })).toBeVisible()
  await expect(page.getByText('6 / 8 / 10', { exact: true })).toBeVisible()
  await expect(page.getByText('4 → 2', { exact: true })).toBeVisible()
  await expect(page.getByText('1 / 2 / 0', { exact: true })).toBeVisible()
  await page.getByText('Frozen scanner hypotheses', { exact: true }).click()
  await expect(page.getByText(/Net peak ≥0.25R/)).toBeVisible()
  expect(writes).toEqual([])
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})
test('a new scanner hypothesis waits for prospective evidence instead of claiming zero losses', async ({
  page,
  writes,
}) => {
  await page.route('**/api/trade-monitor', (r) =>
    r.fulfill({
      json: {
        ...monitor,
        scannerProfitStudy: {
          rule: 'owned-suite',
          startedAt: Date.now(),
          mode: 'shadow-advisory',
          promotionEligible: false,
          description: 'Prospective shadow only; no paper activation.',
          profiles: [],
          groups: [],
          recent: [],
        },
      },
    }),
  )
  await page.goto('/monitor')
  await page.getByRole('tab', { name: /what-if exits/i }).click()
  await expect(page.getByRole('heading', { name: 'Scanner-specific protection below 0.5R' })).toBeVisible()
  await expect(page.getByText(/Collecting future verified paper or shadow controls/)).toBeVisible()
  expect(writes).toEqual([])
})
