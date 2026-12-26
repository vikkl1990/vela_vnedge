import { test, expect } from './fixtures'

test('the scanner chart has a tab per family, a board of recorded moves, and puts a selected scanner on the chart', async ({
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
        ethScannerPaper: { minMarginUsd: 50 },
      },
    }),
  )
  const at = Date.now()
  const frames = ['1m', '3m', '5m', '15m', '30m', '1h', '4h']
  const none = { entries: 0, exits: 0, info: 0, taken: 0, last: null }
  const cells = (over: Record<string, object>) =>
    Object.fromEntries(frames.map((f) => [f, { ...none, ...over[f] }]))
  let hours = ''
  await page.route('**/api/paper/eth/families?**', (route) => {
    hours = new URL(route.request().url()).searchParams.get('hours') ?? ''
    return route.fulfill({
      json: {
        at,
        hours: 24,
        families: {
          willy: [
            {
              id: 'precision-sniper',
              name: 'Precision Sniper',
              recordOnly: false,
              frames: ['1m', '5m'],
              cells: {
                '1m': {
                  entries: 4,
                  exits: 3,
                  info: 0,
                  taken: 1,
                  last: { at: at - 60_000, kind: 'entry', side: 'long', action: 'opened' },
                },
                '5m': none,
              },
            },
          ],
          zeiierman: [],
          algoalpha: [
            {
              id: 'kalman-step-signals',
              name: 'Kalman Step Signals [AlgoAlpha]',
              recordOnly: true,
              frames,
              cells: cells({
                '15m': {
                  entries: 2,
                  last: {
                    at: at - 120_000,
                    kind: 'entry',
                    side: 'short',
                    action: 'rejected:record only: this scanner is recorded, not traded',
                  },
                },
              }),
            },
          ],
        },
      },
    })
  })
  await page.goto('/eth-scalping/families?tf=5m')
  await expect(
    page.getByRole('navigation', { name: 'ETH workspace' }).getByRole('link', { name: 'Scanner chart' }),
  ).toHaveAttribute('aria-current', 'page')
  expect(hours).toBe('24')
  const tabs = page.getByRole('tablist', { name: 'Script families' })
  await expect(tabs.getByRole('tab')).toHaveText([
    /Willy\s*1 scanners/,
    /Zeiierman\s*0 scanners/,
    /AlgoAlpha\s*1 scanners/,
  ])
  await expect(tabs.getByRole('tab', { name: /Willy/ })).toHaveAttribute('aria-selected', 'true')

  // Willy: a scanner on two frames; frames it is not assigned to are marked, not empty.
  const board = page.getByRole('tabpanel', { name: 'Willy scanners' })
  await expect(board).toContainText('1 of 1 scanners signalled · 4 entry signals · 1 taken')
  const sniper = board.getByRole('row', { name: /Precision Sniper/ })
  await expect(
    sniper.getByRole('button', { name: 'Precision Sniper on 1m: ▲ long, 4 entry signals' }),
  ).toBeVisible()
  await expect(sniper.getByRole('cell').nth(3)).toHaveText('–') // 15m
  await expect(sniper.getByRole('button')).toHaveCount(2)

  // A family with nothing assigned says so.
  await tabs.getByRole('tab', { name: /Zeiierman/ }).click()
  await expect(page.getByText('No Zeiierman scanner is assigned to the ETH desk yet.')).toBeVisible()

  // AlgoAlpha: record-only, on all seven frames; selecting a cell puts it on the chart.
  await tabs.getByRole('tab', { name: /AlgoAlpha/ }).click()
  await expect(page).toHaveURL(/tab=algoalpha/)
  const aa = page.getByRole('tabpanel', { name: 'AlgoAlpha scanners' })
  const kalman = aa.getByRole('row', { name: /Kalman Step Signals/ })
  await expect(kalman).toContainText('record only')
  await expect(kalman.getByRole('button')).toHaveCount(7)
  const cell = kalman.getByRole('button', {
    name: 'Kalman Step Signals [AlgoAlpha] on 15m: ▼ short, 2 entry signals',
  })
  await expect(cell).toHaveAttribute('title', 'Recorded, not traded')
  await cell.click()
  await expect(page).toHaveURL(/tf=15m/)
  await expect(page).toHaveURL(/add=kalman-step-signals/)
  await expect(cell).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('region', { name: 'Scanner chart' })).toContainText(
    'Kalman Step Signals [AlgoAlpha] 15m',
  )
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: test.info().outputPath('families.png'), fullPage: true })
})
