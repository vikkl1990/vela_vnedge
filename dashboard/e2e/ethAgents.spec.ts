import { test, expect } from './fixtures'

test('Paper agents separate observations, rejections and fills on every layout without mutations', async ({
  page,
  writes,
  faults,
}) => {
  void faults
  const scanner = 'strat-trap-vwap-engine-author-native'
  const frames = ['1m', '3m', '5m', '15m', '30m']
  await page.route('**/api/config', (r) =>
    r.fulfill({
      json: {
        runtimeProfile: 'eth-scalping',
        execution: { mode: 'paper', allowProduction: false },
        paper: {},
        symbols: ['ETHUSD'],
        timeframes: frames,
        scanners: { [scanner]: { enabled: true, pairs: frames.map((tf) => ({ tf, symbol: 'ETHUSD' })) } },
      },
    }),
  )
  let expired = false
  await page.route('**/api/paper/eth/agents**', (r) => {
    const q = new URL(r.request().url()).searchParams
    const tf = q.get('tf'),
      at = Date.now()
    const roles = ['SCOUT', 'SIGNAL', 'WHALE', 'RUG', 'SHILL', 'SNIPER', 'RISK', 'CHIEF', 'EXIT', 'JOURNAL']
    const fill = { id: 913, at, reason: 'entry', price: 1552.05, qty: 17, source: 'depth', fee: 0.1556 }
    return r.fulfill({
      json: {
        mode: 'paper',
        symbol: 'ETHUSD',
        tf,
        scanner: q.get('scanner'),
        at,
        servedAt: at + (expired ? 6500 : 0),
        tickAt: at,
        roles: roles.map((role) => ({
          role,
          call: role === 'RISK' ? 'Entry blocked' : tf + ' reading',
          detail: 'Verified source',
          tone: 'neutral',
          at,
        })),
        scanners: [{ id: scanner, name: 'STRAT Trap', live: true, crossed: false }],
        frames: frames.map((tf) => ({ tf, assigned: 10, live: 10, crossed: 2 })),
        decisions: [
          {
            id: 28,
            scanner,
            tf,
            at,
            side: 'short',
            action: 'rejected:Opposing reservation',
            stage: 'blocked',
            fills: [],
            net: null,
          },
          {
            id: 27,
            scanner,
            tf,
            at,
            side: 'long',
            action: 'opened',
            stage: 'open',
            price: 1552,
            stop: 1548,
            fills: [fill],
            open: 17,
            net: null,
            position: 998,
          },
        ],
        changes: [{ role: 'SCOUT', at, call: 'Setup armed', detail: 'Waiting for close' }],
        latestFill: { scanner, tf, position: 998, signal: 27, fill },
      },
    })
  })
  await page.goto('/eth-scalping/agents?tf=1m')
  const desk = page.locator('.agent-workspace')
  await expect(desk.getByRole('article')).toHaveCount(10)
  await expect(page.getByRole('link', { name: 'Agents', exact: true })).toHaveAttribute(
    'aria-current',
    'page',
  )
  await expect(desk).toContainText('Opposing reservation')
  await desk.getByRole('button', { name: 'With fills' }).click()
  await desk.locator('summary').click()
  await expect(desk).toContainText('fee $0.155600')
  await expect(desk.getByRole('link', { name: 'Vela chart' })).toHaveAttribute(
    'href',
    /tf=1m.*add=strat-trap/,
  )
  await desk.getByRole('button', { name: 'Agent changes' }).click()
  await expect(desk).toContainText('Setup armed')
  await desk.getByLabel('Agent scanner').selectOption(scanner)
  await expect(page).toHaveURL(/scanner=strat-trap/)
  await desk.getByRole('navigation').getByRole('link', { name: /^5m/ }).click()
  await expect(desk.getByRole('article', { name: 'SCOUT' })).toContainText('5m reading')
  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 })
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
      .toBeLessThanOrEqual(1)
    await expect(desk.getByRole('article', { name: 'JOURNAL' })).toBeVisible()
  }
  expired = true
  await expect(page.getByText(/Snapshot expired/)).toBeVisible()
  await expect(desk).toHaveCount(0)
  expect(writes).toEqual([])
})
