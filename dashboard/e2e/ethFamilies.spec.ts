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
              blocked: {},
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
              blocked: { '1m': 'Timeframe 5 is not lower than or equal to chart timeframe 1' },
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
  await page.route('**/api/paper/eth/scorecard', (route) =>
    route.fulfill({
      json: {
        at,
        horizonMin: 60,
        costBps: 11.8,
        hours: 15,
        scores: [
          { scannerId: 'kalman-step-signals', n: 31, meanBps: -9.4, winRate: 39, thin: false },
          { scannerId: 'precision-sniper', n: 4, meanBps: 22.5, winRate: 75, thin: true },
        ],
      },
    }),
  )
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
    /VN Edge\s*0 scanners/,
  ])
  await expect(tabs.getByRole('tab', { name: /Willy/ })).toHaveAttribute('aria-selected', 'true')

  // Willy: a scanner on two frames; frames it is not assigned to are marked, not empty.
  const board = page.getByRole('tabpanel', { name: 'Willy scanners' })
  await expect(board).toContainText('1 of 1 scanners signalled · 4 entry signals · 1 taken')
  const sniper = board.getByRole('row', { name: /Precision Sniper/ })
  await expect(
    sniper.getByRole('button', { name: 'Precision Sniper on 1m: ▲ long, 4 entry signals' }),
  ).toBeVisible()
  await expect(sniper.getByRole('cell').nth(4)).toHaveText('–') // 15m, after the score column
  await expect(sniper.getByRole('button')).toHaveCount(2)
  // Four entries are too few to judge: the figure is shown without a verdict colour.
  await expect(sniper.locator('.fam-score')).toHaveText('+22.5 bps · 4')
  await expect(sniper.locator('.fam-score b.gain')).toHaveCount(0)

  // A family with nothing assigned says so.
  await tabs.getByRole('tab', { name: /Zeiierman/ }).click()
  await expect(page.getByText('No Zeiierman scanner is assigned to the ETH desk yet.')).toBeVisible()

  // The in-house family has its own tab, and tolerates a report from a server without it.
  await tabs.getByRole('tab', { name: /VN Edge/ }).click()
  await expect(page).toHaveURL(/tab=vnedge/)
  await expect(page.getByText('No VN Edge scanner is assigned to the ETH desk yet.')).toBeVisible()

  // AlgoAlpha: record-only, on all seven frames; selecting a cell puts it on the chart.
  await tabs.getByRole('tab', { name: /AlgoAlpha/ }).click()
  await expect(page).toHaveURL(/tab=algoalpha/)
  const aa = page.getByRole('tabpanel', { name: 'AlgoAlpha scanners' })
  const kalman = aa.getByRole('row', { name: /Kalman Step Signals/ })
  await expect(kalman).toContainText('record only')
  // A frame the script cannot run on is marked and takes no button; the others keep theirs.
  await expect(kalman.getByRole('cell').nth(1)).toHaveText('n/a')
  await expect(kalman.getByRole('button')).toHaveCount(6)
  // The scorecard: the next hour after a round trip, with its sample.
  await expect(kalman.locator('.fam-score')).toHaveText('−9.4 bps · 31')
  await expect(kalman.locator('.fam-score b.loss')).toBeVisible()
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
