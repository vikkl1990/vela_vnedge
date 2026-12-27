import { test, expect } from './fixtures'

const now = Math.floor(Date.now() / 1000)
const setup = (id: string, status: string, extra: object = {}) => ({
  id,
  rule: 'sweep-ifvg-cisd-30m',
  title: 'Sweep + IFVG + CISD retest, 30m',
  side: 'long',
  at: now - 3600,
  seenAt: now - 3500,
  entry: 1580.5,
  stop: 1572.25,
  target: 1597,
  expireMin: 600,
  holdMin: 10080,
  riskBps: 52.2,
  status,
  ...extra,
})

test('the setups page shows what is waiting, what is in a trade and how the ended ones went, and says it places nothing', async ({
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
  let ledger: object = { goLive: null, setups: [] }
  await page.route('**/api/paper/eth/setups', (route) => route.fulfill({ json: ledger }))
  await page.goto('/eth-scalping/setups?tf=5m')
  await expect(
    page.getByRole('navigation', { name: 'ETH workspace' }).getByRole('link', { name: 'Setups' }),
  ).toHaveAttribute('aria-current', 'page')
  const region = page.getByRole('region', { name: 'Live setups' })
  await expect(region).toContainText('Record-only · no order is placed')
  await expect(region).toContainText('The setup watcher has not run yet.')

  ledger = {
    goLive: now - 86400,
    updatedAt: now - 60,
    lastBar: now - 120,
    priceError: null,
    setups: [
      setup('a', 'won', {
        at: now - 80000,
        entryT: now - 79000,
        exitT: now - 70000,
        exitPx: 1597,
        r: 2,
        netBps: 99.7,
      }),
      setup('b', 'lost', { at: now - 60000, side: 'short', exitPx: 1572.25, r: -1, netBps: -60.4 }),
      setup('c', 'missed', { at: now - 50000, reason: 'not filled in time' }),
      setup('d', 'open', {
        entryT: now - 1800,
        title: 'Trend, gap pullback, reclaim and retest: Day 4h → 1h → 5m',
      }),
      setup('e', 'waiting'),
    ],
  }
  await page.reload()
  const tiles = region.getByRole('group', { name: 'Since go-live' }).or(region.locator('.su-tiles'))
  await expect(tiles).toContainText('Seen5')
  await expect(tiles).toContainText('2 · 1 won · 1 lost')
  await expect(tiles).toContainText('+1.00 R')
  await expect(tiles).toContainText('+19.7 bps')
  const waiting = region.getByRole('region', { name: 'Waiting at a level' })
  await expect(waiting.getByRole('row')).toHaveCount(2)
  await expect(waiting).toContainText('1,580.5')
  await expect(waiting).toContainText('52 bps')
  await expect(region.getByRole('region', { name: 'In a trade' })).toContainText('Day 4h → 1h → 5m')
  const ended = region.getByRole('region', { name: 'Ended' })
  await expect(ended.getByRole('row')).toHaveCount(4)
  await expect(ended.getByRole('row').nth(1)).toContainText('Missed: not filled in time')
  await expect(ended.getByRole('row').nth(2)).toContainText('Stop')
  await expect(ended.getByRole('row').nth(2)).toContainText('-1.00 R')
  await expect(ended.getByRole('row').nth(3)).toContainText('+99.7 bps')
  await expect(region.getByRole('alert')).toHaveCount(0)
  if (!isMobile && process.env.SHOT) await page.screenshot({ path: process.env.SHOT })

  // A watcher that has stopped, or could not refresh prices, is said plainly.
  ledger = { ...(ledger as object), updatedAt: now - 3600, priceError: 'HTTP 503' }
  await page.reload()
  await expect(region.getByRole('alert')).toContainText('has not checked for over 15 minutes')
  await expect(region.getByRole('alert')).toContainText('HTTP 503')
})
