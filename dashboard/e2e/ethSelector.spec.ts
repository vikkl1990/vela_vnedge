import { test, expect } from './fixtures'

test('Operations shows the record-only selector by score band and never presents it as a rule in force', async ({
  page,
  faults,
  writes,
  isMobile,
}) => {
  void faults
  if (isMobile) await page.setViewportSize({ width: 390, height: 844 })
  await page.route('**/api/config', (route) =>
    route.fulfill({
      json: {
        runtimeProfile: 'eth-scalping',
        symbols: ['ETHUSD'],
        timeframes: ['1m', '3m', '5m', '15m', '30m', '1h', '4h'],
        execution: { mode: 'paper' },
        paper: {},
        scanners: {},
      },
    }),
  )
  const at = Date.now()
  const asked: string[] = []
  const band = (key: string, label: string, signals = 0, opened = 0, closed = 0, wins = 0, net = 0) => ({
    key,
    label,
    signals,
    opened,
    closed,
    wins,
    net,
    skipped:
      key === 'negative'
        ? { resolved: 20, targets: 6, stops: 12, sumR: -9 }
        : { resolved: 0, targets: 0, stops: 0, sumR: 0 },
  })
  await page.route('**/api/paper/eth/selector**', (route) => {
    asked.push(new URL(route.request().url()).searchParams.get('days') ?? '')
    return route.fulfill({
      json: {
        at,
        from: at - 7 * 86_400_000,
        to: at,
        since: at - 3_600_000,
        version: 1,
        candidate: band(
          'candidate',
          '6+ agreeing, against the hourly trend, on 15m or longer',
          12,
          4,
          3,
          2,
          1.86,
        ),
        agreement: [
          band('opposed', 'More scanners opposite than agreeing', 40, 5, 5, 1, -1.5),
          band('6-9', '6 to 9 more agreeing', 30, 0, 0, 0, 0),
        ],
        trend: [band('against', 'Against the hourly trend', 50, 9, 8, 3, -0.4)],
        reward: [band('negative', 'First target closer than the fees', 60, 2, 2, 0, -0.6)],
      },
    })
  })
  await page.goto('/eth-scalping/operations?tf=15m')
  const panel = page.locator('section', {
    has: page.getByRole('heading', { name: 'Selector · record only' }),
  })
  await expect(panel).toContainText('The desk does not act on the score.')
  await expect(panel).toContainText('a refused order was never filled')
  await expect(
    panel.getByRole('heading', { name: 'By reward to the first target after costs' }),
  ).toBeVisible()
  await expect(panel).toContainText('First target closer than the fees')
  await expect(panel.getByRole('heading', { name: 'Candidate rule under forward test' })).toBeVisible()
  await expect(panel).toContainText('6+ agreeing, against the hourly trend, on 15m or longer')
  await expect(panel).toContainText('+$1.86')
  await expect(panel).toContainText('67%')
  // A band with signals but no closed trade shows dashes, not a zero result.
  await expect(panel).toContainText('6 to 9 more agreeing')
  if (!isMobile) {
    // 20 refused signals followed: 6 reached the target, 12 the stop, averaging -0.45R.
    await expect(panel).toContainText('6 / 12')
    await expect(panel).toContainText('-0.45R')
  }
  await panel.getByLabel('Selector period').selectOption('30')
  await expect.poll(() => asked.includes('30')).toBe(true)
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  expect(writes).toEqual([])
})
