import { test, expect } from './fixtures'
test('retreat review separates discovery from verified evidence, filters on the server and has no activation control', async ({
  page,
  writes,
  faults,
}) => {
  void faults
  const requests: string[] = []
  await page.route('**/api/trade-monitor/retreat-evidence?*', (route) => {
    requests.push(route.request().url())
    return route.fulfill({
      json: {
        at: Date.now(),
        totalGroups: 12,
        page: 1,
        pageSize: 10,
        truncated: false,
        note: 'Missing depth remains unavailable; no automatic execution.',
        criteria: { minControls: 50, minTriggers: 20, minCoverage: 0.9, minDays: 14 },
        groups: [
          {
            key: 'guard:policy',
            rule: 'scanner-profit-retreat-guard-v1:abc',
            book: 0,
            scanner: 'test scanner',
            symbol: 'BTCUSD',
            tf: '15m',
            policyId: 'frozen-policy',
            sourceHash: 'source',
            enrolled: 12,
            closed: 10,
            gaps: { 'Executable depth gap exceeds three seconds': 2 },
            assessment: {
              controls: 8,
              triggers: 2,
              coverage: 0.8,
              deltaR: 0.5,
              stressDeltaR: 0.2,
              actualNet: 10,
              candidateNet: 15,
              stressNet: 12,
              stopsBefore: 4,
              stopsAfter: 3,
              winnersCut: 1,
              winnersLost: 0,
              reviewReady: false,
              blockers: ['Need 50 matched controls', 'Candidate cuts eventual winners'],
            },
            discovery: { controls: 10, deltaR: 1.5 },
          },
        ],
      },
    })
  })
  await page.goto('/monitor')
  await page.getByRole('tab', { name: /what-if exits/i }).click()
  await expect(page.getByRole('heading', { name: 'Retreat guard evidence', exact: true })).toBeVisible()
  await expect(page.getByText('Keep current exits', { exact: true })).toBeVisible()
  await expect(page.getByText('8 / 10 (80%)', { exact: true })).toBeVisible()
  await expect(page.getByText('10 controls · not activation evidence')).toBeVisible()
  await page.getByText('Collection gaps', { exact: true }).click()
  await expect(page.getByText('Executable depth gap exceeds three seconds: 2')).toBeVisible()
  await page.getByLabel('Find scanner or pair').fill('BTC')
  await page.getByRole('button', { name: 'Search evidence', exact: true }).click()
  await expect.poll(() => requests.some((r) => new URL(r).searchParams.get('search') === 'BTC')).toBe(true)
  await page.getByLabel('Control book', { exact: true }).selectOption('0')
  await expect.poll(() => requests.some((r) => new URL(r).searchParams.get('book') === '0')).toBe(true)
  await page.getByLabel('Timeframe', { exact: true }).selectOption('15m')
  await expect.poll(() => requests.some((r) => new URL(r).searchParams.get('tf') === '15m')).toBe(true)
  await page.getByRole('button', { name: 'Next evidence page', exact: true }).click()
  await expect.poll(() => requests.some((r) => new URL(r).searchParams.get('page') === '2')).toBe(true)
  expect(writes).toEqual([])
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})
