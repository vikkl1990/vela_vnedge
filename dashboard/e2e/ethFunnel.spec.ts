import { test, expect } from './fixtures'

test('the signal funnel shows what was collected, what was eligible, where signals stopped and what opened', async ({
  page,
  faults,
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
        ethScannerPaper: { minMarginUsd: 50, limitEntry: { frames: ['15m', '30m'], waitMs: 30000 } },
      },
    }),
  )
  const asked: string[] = []
  await page.route('**/api/paper/eth/funnel?**', (route) => {
    const hours = Number(new URL(route.request().url()).searchParams.get('hours'))
    asked.push(String(hours))
    const k = hours / 24
    return route.fulfill({
      json: {
        at: Date.now(),
        from: Date.now() - hours * 3_600_000,
        to: Date.now(),
        collected: 18499 * k,
        scanners: 140,
        eligible: 2225 * k,
        stages: {
          'record-only': 16274 * k,
          margin: 1579 * k,
          risk: 2 * k,
          market: 378 * k,
          levels: 42 * k,
          position: 84 * k,
          'no-fill': 1 * k,
          other: 3 * k,
          waiting: 1 * k,
          opened: 137 * k,
        },
        frames: [
          { tf: '1m', collected: 9789, eligible: 1400, opened: 83 },
          { tf: '15m', collected: 1021, eligible: 90, opened: 3 },
          { tf: '4h', collected: 38, eligible: 2, opened: 0 },
        ],
        reasons: [
          { reason: 'margin funds only # of the intended size (min #)', stage: 'margin', signals: 781 },
          { reason: 'risk regime: ATR # < #', stage: 'market', signals: 375 },
        ],
        entries: { resting: 4, market: 133, unknown: 0 },
      },
    })
  })
  await page.goto('/eth-scalping/funnel?tf=5m')
  await expect(
    page.getByRole('navigation', { name: 'ETH workspace' }).getByRole('link', { name: 'Signal funnel' }),
  ).toHaveAttribute('aria-current', 'page')
  const funnel = page.getByRole('region', { name: 'Signal funnel' })
  const steps = funnel.getByRole('list', { name: 'Funnel steps' }).getByRole('listitem')
  await expect(steps).toHaveCount(3)
  await expect(steps.nth(0)).toContainText('Collected')
  await expect(steps.nth(0)).toContainText('18,499')
  await expect(steps.nth(1)).toContainText('2,225')
  await expect(steps.nth(2)).toContainText('137')
  await expect(funnel).toContainText('The desk took 1 in 16 eligible signals.')
  await expect(funnel).toContainText('Resting entries are on for 15m, 30m')

  const stopped = funnel.getByRole('region', { name: 'Where eligible signals stopped' })
  const first = stopped.getByRole('row').nth(1)
  await expect(first).toContainText('Refused: no free margin')
  await expect(first).toContainText('1,579')
  await expect(first).toContainText('71%')
  await expect(stopped).toContainText('4 resting at a limit · 133 at market')
  await expect(stopped.getByRole('row', { name: /loss limit, drawdown lock or pause/ })).toContainText('2')
  await expect(funnel.getByRole('region', { name: 'By timeframe' }).getByRole('row')).toHaveCount(4)
  await expect(
    funnel.getByRole('region', { name: 'Commonest reasons' }).getByRole('listitem').first(),
  ).toContainText('781 margin funds only')

  // Another window asks the server again and keeps the choice in the address.
  await funnel.getByRole('button', { name: '72 h' }).click()
  await expect(steps.nth(0)).toContainText('55,497')
  await expect(page).toHaveURL(/hours=72/)
  expect(asked).toContain('24')
  expect(asked).toContain('72')
})
