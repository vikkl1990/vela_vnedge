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
    const frame = {
      tf,
      closedAt: at - 1000,
      close: 1550,
      ema8: 1554,
      ema21: 1557,
      rsi: 48.7,
      previousRsi: 51.2,
      relativeVolume: 1.2,
      vwap: 1554.5,
    }
    const trial = {
      arm: 'combined',
      total: 8,
      paired: 8,
      actual: -7,
      candidate: -4,
      stressDelta: -1,
      available: 6,
      skipped: 1,
      early: 2,
      avoided: 2,
      green: 1,
      cut: 1,
      lost: 0,
    }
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
        study: {
          cut: at - 86400000,
          through: at,
          all: [trial, { ...trial, arm: 'chief', skipped: 3 }],
          later: [{ ...trial, total: 0, paired: 0 }],
        },
        scanners: [{ id: scanner, name: 'STRAT Trap', live: true, crossed: false }],
        frames: frames.map((tf) => ({ tf, assigned: 10, live: 10, crossed: 2 })),
        decisions: [
          {
            id: 28,
            review: {
              at,
              indicators: {
                signal: frame,
                context: { ...frame, tf: '15m' },
                setup: 'wait',
                reason: 'Weak participation',
                history: { count: 24, days: 3, wins: 7, meanR: -0.28, weak: true },
              },
              opposed: true,
              against: 2,
              support: 1,
              frames: ['3m', '5m'],
              sideIds: [17, 18, 19],
              flow: -0.4,
              depth: -0.3,
              drop: 0.1,
              sniper: true,
              eligible: false,
            },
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
  const decision = desk.getByRole('region', { name: 'Execution decisions' })
  await expect(decision).toContainText('No order · #28 blocked')
  await expect(decision).not.toContainText('913')
  await expect(decision).toContainText('Observation only')
  await expect(decision).toContainText('7 wins in 24 similar 1m trades')
  await expect(decision).toContainText('RSI 51.2 → 48.7')
  await expect(decision).toContainText('15m context')
  await expect(decision).toContainText('Wait for a new signal')
  const study = desk.getByRole('region', { name: 'Agent comparison' })
  await expect(study).toContainText('No matched closed trades')
  await study.getByText('Full sample').click()
  await expect(study).toContainText('8/8 paired')
  await study.getByLabel('Agent test').selectOption('chief')
  await expect(study).toContainText('3 entries skipped')
  await expect(study).toContainText('5 / 8')
  await expect(study).toContainText('Net per retained trade')
  await expect(page.getByRole('group', { name: 'Scalping timeframe' })).toHaveCount(0)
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
  await expect(page).toHaveURL(/tf=5m&scanner=strat-trap/)
  await expect(desk.getByLabel('Agent scanner')).toHaveValue(scanner)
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

test('ETH operator views keep the desk and scanner controls on screen', async ({ page, writes, faults }) => {
  void faults
  const scanner = 'strat-trap-vwap-engine-author-native'
  await page.route('**/api/config', (r) =>
    r.fulfill({
      json: {
        runtimeProfile: 'eth-scalping',
        execution: { mode: 'paper', allowProduction: false },
        paper: {},
        risk: {},
        symbols: ['ETHUSD'],
        timeframes: ['5m'],
        scanners: { [scanner]: { enabled: true, pairs: [{ tf: '5m', symbol: 'ETHUSD' }] } },
      },
    }),
  )
  await page.route('**/api/learning', (r) =>
    r.fulfill({
      json: {
        golive: {
          checks: [{ key: 'trades', label: 'Compatible closes', ok: false, value: '89', need: '200' }],
        },
      },
    }),
  )
  let relayActive = false
  await page.route('**/api/ops', (r) =>
    r.fulfill({
      json: {
        alerts: {
          configured: false,
          active: ['paper.drawdown'],
          relay: { state: relayActive ? 'ready' : 'offline', lastSent: { at: Date.now(), delivered: true } },
        },
      },
    }),
  )
  await page.route('**/api/paper/eth/calibration', (r) =>
    r.fulfill({
      json: {
        cut: Date.now() - 3600000,
        through: Date.now(),
        cells: [
          {
            scanner,
            tf: '5m',
            train: 11,
            count: 5,
            days: 3,
            policy: 'abcd',
            stops: 2,
            actual: -1.38,
            entry: 'adx',
            exit: 'native',
            entries: [{ key: 'locked', available: 5, skipped: 2, missed: 1, delta: 0.42 }],
            exits: [
              { key: 'locked', paired: 5, changed: 0, stops: 0, cut: 0, delta: 0, stress: 0 },
              { key: '3m', paired: 5, changed: 2, stops: 2, cut: 0, delta: 0.08, stress: -0.34 },
            ],
          },
        ],
      },
    }),
  )
  await page.goto('/eth-scalping/operations?tf=5m')
  const ribbon = page.getByRole('link', { name: 'Account risk and readiness' })
  await expect(ribbon).toContainText('Offline')
  relayActive = true
  await expect(ribbon).toContainText('Relay ready', { timeout: 6500 })
  const nav = page.getByRole('navigation', { name: 'Account tools' })
  await nav.getByText('Live engine diagnostics').click()
  await expect(page.getByText('Compatible closes')).toBeVisible()
  await expect(page.getByText('paper.drawdown')).toBeVisible()
  await nav.getByText('Scanner tuning').click()
  await expect(page.getByText('Policy abcd · Hold')).toBeVisible()
  await expect(page.getByText(/2 skipped/)).toBeVisible()
  await page.getByLabel('Exit comparison').selectOption('3m')
  await expect(page.getByText(/2 stops replaced/)).toBeVisible()
  await expect(page.getByText('−$0.34')).toBeVisible()
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
    .toBeLessThanOrEqual(1)
  await nav.getByText('Account settings').click()
  await expect(page.getByText('Account profile')).toBeVisible()
  await nav.getByText('Logs').click()
  await expect(page).toHaveURL(/tool=logs/)
  await expect(page.locator('.eth-station')).toBeVisible()
  await nav.getByText('Entry gates').click()
  await expect(page).toHaveURL(/decisions.*mode=gates/)
  await page.goto('/eth-scalping/journal?tf=5m&book=shadow')
  await expect(page.getByRole('tab', { name: 'Paper journal' })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Shadow journal' })).toHaveCount(0)
  expect(writes).toEqual([])
})
