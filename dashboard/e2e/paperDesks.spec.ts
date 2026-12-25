import { test, expect } from './fixtures'

test('Separate Paper desks switch timeframe, show only checked receipts and expire without writes', async ({
  page,
  writes,
  faults,
}) => {
  void faults
  const frames = ['1m', '3m', '5m', '15m', '30m']
  const roles = ['SCOUT', 'SIGNAL', 'WHALE', 'RUG', 'SHILL', 'SNIPER', 'RISK', 'CHIEF', 'EXIT', 'JOURNAL']
  const scanner = 'strat-trap-vwap-engine-author-native'
  await page.route('**/api/config', (r) =>
    r.fulfill({
      json: {
        runtimeProfile: 'eth-scalping',
        execution: { mode: 'paper', allowProduction: false },
        paper: {},
        symbols: ['ETHUSD'],
        timeframes: frames,
        scanners: {},
      },
    }),
  )
  await page.route('**/api/paper/eth/agents**', (r) => {
    const at = Date.now(),
      tf = new URL(r.request().url()).searchParams.get('tf')
    return r.fulfill({
      json: {
        at,
        servedAt: at,
        tf,
        scanner: null,
        mode: 'paper',
        symbol: 'ETHUSD',
        roles: roles.map((role) => ({
          role,
          tone: 'neutral',
          call: role + ' reading ' + tf,
          at,
          detail: 'Observed',
        })),
        frames: frames.map((tf) => ({ tf, live: 8, assigned: 9 })),
      },
    })
  })
  let expired = false
  await page.route('**/api/paper/desks/eth', (r) => {
    const at = Date.now(),
      trade = {
        scanner,
        tf: '1m',
        at,
        side: 'long',
        action: 'opened',
        price: 1700,
        stop: 1680,
        verdict: { plan: 'First book', points: 4, reasons: ['Book support'] },
      }
    const fill = { at, qty: 17, reason: 'entry', price: 1701.23, fee: 0.1234, source: 'depth' }
    return r.fulfill({
      json: {
        desk: 'eth',
        mode: 'paper',
        at,
        servedAt: at + (expired ? 9000 : 0),
        rows: [
          { ...trade, id: 1, stage: 'open', fills: [{ ...fill, id: 891 }] },
          { ...trade, id: 2, stage: 'unverified', side: 'short', fills: [{ ...fill, id: 998 }] },
        ],
        capacity: 0,
        total: 2,
        overlap: 0,
        studies: [],
      },
    })
  })
  const arm = { skips: 0, closed: 1, wins: 1, net: 0.32, cut: 0, wr: 100 }
  const group = {
    group: 'All',
    total: 1,
    paired: 1,
    stopsAvoided: 0,
    actual: arm,
    entry: arm,
    exit: arm,
    joint: arm,
    stress: arm,
    reserve: arm,
  }
  await page.route('**/api/paper/desks/study', (r) =>
    r.fulfill({
      json: [
        { start: 1000, through: 8000, groups: [group], scanners: [{ ...group, group: scanner + ' / 1m' }] },
      ],
    }),
  )
  let mixed = false
  await page.route('**/api/paper/desks/solana', (r) => {
    const at = Date.now(),
      trial = { cash: 100000000, receipts: [], net: 0, wins: 0, closed: 0, blocked: 1 }
    return r.fulfill({
      json: {
        desk: mixed ? 'eth' : 'solana',
        mode: 'research',
        at,
        servedAt: at,
        slot: 5001,
        discovered: 300,
        rows: [],
        excluded: [],
        terms: { cash: 100000000, ticket: 10000000 },
        baseline: trial,
        candidate: trial,
      },
    })
  })
  const fits = async () => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expect(
      await page.locator('.pd-node').evaluateAll((ns) => {
        const boxes = ns.map((x) => x.getBoundingClientRect())
        return boxes.every((a, i) =>
          boxes
            .slice(i + 1)
            .every((b) => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top),
        )
      }),
    ).toBe(true)
  }
  const nav = page.getByRole('navigation', { name: 'Trading desks' })
  const eth = nav.getByRole('link', { name: 'ETH Paper' })
  const account = page
    .getByRole('navigation', { name: 'ETH workspace' })
    .getByRole('link', { name: 'Account' })
  const sol = nav.getByRole('link', { name: 'Solana Paper' })
  const origin = '/eth-scalping?tf=5m'
  async function linksFit() {
    const bounds = await nav.getByRole('link').evaluateAll((items) =>
      items.map((el) => {
        const r = el.getBoundingClientRect()
        return [r.left, r.right, r.top, innerWidth, r.bottom]
      }),
    )
    expect(bounds).toHaveLength(3)
    await expect(nav.getByRole('link', { name: 'Meme Paper' })).toHaveAttribute('href', '/desks/meme')
    for (const [i, [left, right, top, width]] of bounds.entries()) {
      void width
      const columns = 3
      expect(top).toBe(bounds[i - (i % columns)][2])
      expect(left).toBeGreaterThanOrEqual(i % columns ? bounds[i - 1][1] : 0)
      if (i >= columns) expect(top).toBeGreaterThanOrEqual(bounds[i - columns][4])
      expect(right).toBeLessThanOrEqual(width)
    }
  }
  await page.goto(origin)
  await expect(eth).toHaveAttribute('aria-current', 'page')
  await expect(nav.getByRole('link', { name: 'Workspace' })).toHaveCount(0)
  await expect(sol).toBeInViewport()
  await linksFit()
  await expect(page.getByRole('button', { name: 'Pause entries' })).toBeVisible()
  await expect(eth).toHaveAttribute('href', /^\/eth-scalping\?tf=5m(&|$)/)
  await expect(sol).toHaveAttribute('href', '/desks/solana')
  await sol.click()
  await expect(sol).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('heading', { name: 'Solana spot' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Pause entries' })).toHaveCount(0)
  await expect(page).toHaveTitle(/Solana Paper/)
  await linksFit()
  // The desk link returns to the view and frame that were left, and Account is a view of the same workspace.
  await eth.click()
  await expect(eth).toHaveAttribute('aria-current', 'page')
  await expect(page).toHaveURL(
    (url) => url.pathname === '/eth-scalping' && url.searchParams.get('tf') === '5m',
  )
  await account.click()
  await expect(account).toHaveAttribute('aria-current', 'page')
  await expect(eth).toHaveAttribute('aria-current', 'page')
  await expect(page.getByText('Signal decisions · 5m')).toBeVisible()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Account')
  await expect(page).toHaveTitle(/Account · ETHUSD 5m/)
  await expect(page.getByRole('button', { name: 'Pause entries' })).toBeVisible()
  // The former standalone address lands on the same view.
  await page.goto('/desks/eth?tf=1m')
  await expect(page).toHaveURL(
    (url) => url.pathname === '/eth-scalping/account' && url.searchParams.get('tf') === '1m',
  )
  await expect(page.getByText('CHIEF reading 1m')).toBeVisible()
  await page.getByLabel('Study timeframe and scanner').selectOption(scanner + ' / 1m')
  await expect(page.getByText('Scanner only')).toBeVisible()
  await fits()
  await page.locator('.pd-node').filter({ hasText: 'EXIT' }).click()
  await expect(page.getByText('EXIT reading 1m')).toBeVisible()
  await page.locator('.pd-row summary').first().click()
  await expect(page.getByText(/fee \$0\.1234/)).toBeVisible()
  await expect(page.getByText(/#998/)).toHaveCount(0)
  await page.getByLabel('Direction').selectOption('short')
  await page.locator('.pd-row summary').click()
  await expect(page.getByText('No verified fill')).toBeVisible()
  await page.getByLabel('Decision type').selectOption('fills')
  await expect(page.locator('.pd-row')).toHaveCount(0)
  for (const tf of frames.slice(1)) {
    await page
      .locator('.pd-frames button')
      .filter({ hasText: new RegExp('^' + tf) })
      .click()
    await expect(page.getByText('Signal decisions · ' + tf)).toBeVisible()
    await expect(page.getByText(tf + ' · Observing', { exact: true })).toBeVisible()
  }
  await page.setViewportSize({ width: 320, height: 720 })
  await linksFit()
  await fits()
  await page.setViewportSize({ width: 768, height: 1024 })
  await linksFit()
  await fits()
  await page.getByRole('link', { name: 'Solana Paper' }).click()
  await expect(page.getByText('Solana spot')).toBeVisible()
  await expect(page.locator('.pd-node')).toHaveCount(0)
  await expect(page.getByText(/891|Open margin|Pause entries/)).toHaveCount(0)
  await fits()
  await expect(eth).toHaveAttribute('href', /^\/eth-scalping\/account\?tf=30m(&|$)/)
  await eth.click()
  await expect(page.getByText('Signal decisions · 30m')).toBeVisible()
  await sol.click()
  mixed = true
  await page.reload()
  await expect(page.getByText(/Latest observations unavailable/)).toBeVisible()
  expired = true
  await page.getByRole('link', { name: 'ETH Paper' }).click()
  await expect(page.getByText(/Snapshot expired/)).toBeVisible()
  await expect(page.locator('.pd-row')).toHaveCount(0)
  expect(writes).toEqual([])
})

test('A quiet ETH timeframe shows the whole book, the margin shortfall and the latest decision', async ({
  page,
  writes,
  faults,
}) => {
  void faults
  const scanner = 'strat-trap-vwap-engine-author-native'
  const reason = 'margin funds only 12% of the intended size (min 50%)'
  let available = 6.44
  let feesKnown = false
  await page.route('**/api/config', (r) =>
    r.fulfill({
      json: {
        runtimeProfile: 'eth-scalping',
        execution: { mode: 'paper', allowProduction: false },
        paper: feesKnown ? { feeRatePct: 0.05, feeTaxPct: 18 } : {},
        symbols: ['ETHUSD'],
        timeframes: ['1m', '3m', '5m', '15m', '30m'],
        scanners: {},
        ethScannerPaper: { minMarginUsd: 50, minLeverage: 5 },
      },
    }),
  )
  await page.route('**/api/risk', (r) =>
    r.fulfill({
      json: {
        at: Date.now(),
        halted: false,
        day: { tripped: false },
        week: { tripped: false },
        // The workspace's account ribbon reads the same snapshot, so the mock carries the whole portfolio.
        ethPortfolio: {
          available,
          openMargin: 712.83,
          pendingMargin: 0,
          pendingFees: 0,
          wallet: 719.27,
          gross: 25122.6,
          net: -25122.6,
          long: 0,
          short: 25122.6,
        },
      },
    }),
  )
  const position = {
    symbol: 'ETHUSD',
    scannerId: scanner,
    tf: '3m',
    side: 'short',
    qtyOpen: 17,
    entryPrice: 1477.8,
    sl: 1484.25,
    tp: [1471.75, 1465.55, 1459.3],
    legs: [0, 0, 17],
    tpHit: [false, false, false],
  }
  await page.route('**/api/positions', (r) =>
    r.fulfill({
      json: [
        { ...position, id: 7 },
        { ...position, id: 8, symbol: 'BTCUSD' },
        { ...position, id: 9, qtyOpen: 0 },
      ],
    }),
  )
  await page.route('**/api/paper/desks/eth', (r) => {
    const at = Date.now()
    return r.fulfill({
      json: {
        desk: 'eth',
        mode: 'paper',
        at,
        servedAt: at,
        rows: [
          {
            id: 47,
            scanner,
            tf: '1m',
            side: 'long',
            at,
            stage: 'blocked',
            capacity: true,
            action: 'rejected:' + reason,
            verdict: { reasons: [] },
            fills: [],
          },
          {
            id: 46,
            scanner,
            tf: '3m',
            side: 'short',
            at: at - 60000,
            stage: 'open',
            action: 'opened',
            verdict: { reasons: [] },
            fills: [],
          },
        ],
        studies: [],
        capacity: 1,
        total: 2,
        overlap: 0,
      },
    })
  })
  await page.route('**/api/paper/desks/study', (r) => r.fulfill({ json: [] }))
  await page.goto('/desks/eth?tf=30m&bookScope=paper')
  const activity = page.getByRole('region', { name: 'ETH Paper activity' })
  await expect(activity).toContainText('New entries blocked by margin')
  await expect(activity).toContainText('$6.44 available · $50.00 minimum · Need $43.56 more')
  await expect(activity).toContainText('1 open across all frames · 0 long · 1 short')
  await expect(activity).toContainText('0 on 30m')
  await expect(activity).toContainText(reason)
  await activity.locator('summary').click()
  const row = activity.locator('.pd-position')
  await expect(row).toHaveCount(1)
  await expect(row).toContainText('#7 · 17 contracts')
  await expect(row).toContainText('TP3')
  await expect(row).not.toContainText(/TP1|TP2/)
  await expect(row.getByText('Vela chart ↗')).toHaveAttribute('href', /tf=3m/)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.getByLabel('Direction').selectOption('short')
  await page.getByLabel('Decision type').selectOption('fills')
  await activity.getByRole('button', { name: 'View 1m signals' }).click()
  await expect(page.getByText('Signal decisions · 1m')).toBeVisible()
  await expect(page.locator('.pd-row')).toHaveCount(1)
  await expect(page).toHaveURL(
    (url) => url.searchParams.get('tf') === '1m' && url.searchParams.get('bookScope') === 'paper',
  )
  available = 50
  await page.reload()
  await expect(activity).toContainText('Paper account · All timeframes')
  await expect(activity).not.toContainText('blocked by margin')
  feesKnown = true
  available = 50.1188292927136
  await page.reload()
  await expect(activity).toContainText('Market entries blocked by margin')
  await expect(activity).toContainText(
    '$50.12 available · Market orders need at least $50.15 including the entry fee.',
  )
  await expect(activity).toContainText('Whole contracts can require more.')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  // Exact lower bound, even when the display still rounds to $50.15.
  available = 50.1475
  await page.reload()
  await expect(activity).toContainText('Paper account · All timeframes')
  await expect(activity).not.toContainText('blocked by margin')
  expect(writes).toEqual([])
})

test('ETH analytic views preserve timeframe, distinguish measured prints and never write to the engine', async ({
  page,
  writes,
  faults,
}, info) => {
  void faults
  const timeframes = ['1m', '3m', '5m', '15m', '30m']
  await page.route('**/api/config', (r) =>
    r.fulfill({
      json: {
        runtimeProfile: 'eth-scalping',
        execution: { mode: 'paper', allowProduction: false },
        symbols: ['ETHUSD'],
        timeframes,
        paper: {},
        scanners: {},
      },
    }),
  )
  await page.route('**/api/paper/desks/eth', (r) => {
    const at = Date.now()
    return r.fulfill({
      json: {
        desk: 'eth',
        mode: 'paper',
        at,
        servedAt: at,
        rows: [],
        studies: [],
        capacity: 0,
        total: 0,
        overlap: 0,
      },
    })
  })
  await page.route('**/api/paper/desks/study', (r) => r.fulfill({ json: [] }))
  const at = Date.now()
  const frames = timeframes.map((tf) => {
    const step = parseInt(tf) * 60000
    return {
      tf,
      bars: Array.from({ length: 48 }, (_, j) => {
        const price = 1480 + Math.sin(j / 4) * 4 + j * 0.25,
          close = price + 0.8 * Math.sin(j * 2.6)
        return {
          time: Math.floor(at / step) * step - (48 - j) * step,
          open: price,
          close,
          low: Math.min(price, close) - 0.4,
          high: Math.max(price, close) + 0.8,
          volume: 1000 + Math.cos(j * 9) * 800,
        }
      }),
    }
  })
  await page.route('**/api/paper/eth/market', (r) => r.fulfill({ json: { at, frames } }))
  await page.route('**/api/paper/eth/depth', (r) => {
    const t = Date.now()
    const levels = (sign: number) =>
      Array.from({ length: 20 }, (_, j) => ({
        price: 1488 + sign * (j + 1) * 0.05,
        size: Math.round(114 + Math.sin(4 * j) * 80 + (j % 7) * 52),
      }))
    return r.fulfill({
      json: { at: t, book: { exchangeAt: t - 80, receivedAt: t, bids: levels(-1), asks: levels(1) } },
    })
  })
  await page.route('**/api/footprints**', (r) =>
    r.fulfill({
      json: frames[0].bars.slice(-4).map((b) => ({
        openTime: b.time,
        levels: Array.from({ length: 12 }, (_, i) => ({
          price: 1485 + i * 0.5,
          buyVolume: i * 13,
          sellVolume: 120 - i * 8,
        })),
      })),
    }),
  )
  await page.goto('/desks/eth?tf=1m&bookScope=paper')
  const panel = page.getByRole('region', { name: 'ETH market analytics' })
  const click = async (name: string) => {
    await panel.getByRole('button', { name, exact: true }).click()
  }
  await expect(panel.getByRole('img')).toHaveAccessibleName('ETHUSD closed candles on 1m')
  await expect(panel).toContainText('Spread 0.10')
  const check = async () => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  }
  await check()
  if (process.env.ETH_ANALYTICS_CAPTURE)
    await panel.screenshot({ path: process.env.ETH_ANALYTICS_CAPTURE + '/' + info.project.name + '.png' })
  const screen = page.viewportSize()
  if (screen && info.project.name === 'desktop') {
    await page.setViewportSize({ width: 820, height: 1024 })
    await check()
    if (process.env.ETH_ANALYTICS_CAPTURE)
      await panel.screenshot({ path: process.env.ETH_ANALYTICS_CAPTURE + '/tablet.png' })
    await page.setViewportSize(screen)
  }
  await click('Zoom')
  await expect(panel).toContainText('20 closed candles')
  await click('TPO')
  await expect(panel).toContainText('POC')
  await check()
  await click('Volume')
  await expect(panel).toContainText('4/48 covered bars')
  await click('Footprint')
  await expect(panel).toContainText('Sell · Price · Buy')
  await check()
  await click('Depth 3D')
  await expect(panel.getByLabel('Rotate depth')).toBeVisible()
  await check()
  await click('Compare')
  await click('30m')
  await expect(page).toHaveURL(/tf=30m/)
  await click('Candles')
  await expect(panel.getByRole('img', { name: 'ETHUSD closed candles on 30m' })).toBeVisible()
  await panel.getByLabel('Analytics theme').selectOption('Carbon')
  await click('Footprint')
  await expect(panel).toContainText('No fully covered ETH footprint')
  await page.route('**/api/paper/eth/depth', (r) => r.fulfill({ json: { at: Date.now(), book: null } }))
  await page.reload()
  await click('Depth 3D')
  await expect(panel).toContainText('Waiting for a fresh ETH order book.')
  await expect(panel.getByLabel('Analytics theme')).toHaveValue('Carbon')
  await check()
  expect(writes).toEqual([])
})
