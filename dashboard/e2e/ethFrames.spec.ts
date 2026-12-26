import { test, expect } from './fixtures'

test('the desk offers 1h and 4h, and says how entries are placed on the selected frame', async ({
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
        ethScannerPaper: {
          minMarginUsd: 50,
          maxMarginUsd: 100,
          minLeverage: 5,
          maxLeverage: 50,
          limitEntry: { frames: ['15m', '30m'], waitMs: 30000 },
        },
        execution: { mode: 'paper' },
        paper: {},
        scanners: {},
      },
    }),
  )
  const row = (scannerId: string, tf: string, paused = false) => ({
    scannerId,
    name: scannerId,
    tf,
    scheduled: true,
    held: null,
    paused,
  })
  await page.route('**/api/paper/eth/allocations', (route) =>
    route.fulfill({
      json: { rows: [row('a', '1m', true), row('b', '1m', true), row('a', '15m'), row('b', '15m', true)] },
    }),
  )
  const frames: (string | null)[] = []
  await page.route('**/api/journal?**', (route) => {
    frames.push(new URL(route.request().url()).searchParams.get('tf'))
    return route.fulfill({ json: { rows: [], total: 0, summary: { closed: 0, net: 0 } } })
  })
  await page.goto('/eth-scalping?tf=15m')
  const read = page.getByLabel('Figures read at')
  await expect(read).toContainText(
    'Entries on 15m: resting limit, cancelled unfilled after 30 s · 1 of 2 scanners paused',
  )
  const picker = page.getByRole('group', { name: 'Timeframe' })
  await expect(picker.getByRole('button')).toHaveText(['1m', '3m', '5m', '15m', '30m', '1h', '4h'])
  await picker.getByRole('button', { name: '4h' }).click()
  await expect(page).toHaveURL(/tf=4h/)
  // A frame with no scanner, or with every scanner paused, must not claim an order style.
  await expect(read).toContainText('No scanner is assigned to 4h: nothing can enter on this frame')
  await picker.getByRole('button', { name: '1m', exact: true }).click()
  await expect(read).toContainText('Entries on 1m are paused by the operator (all 2 scanners)')
  await expect(read).not.toContainText('market order')
  await expect.poll(() => frames.includes('4h')).toBe(true)
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  expect(writes).toEqual([])
})
