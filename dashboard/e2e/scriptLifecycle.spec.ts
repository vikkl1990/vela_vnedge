import type { Vela } from '@luxalgo/vela'
import { test, expect, scanners } from './fixtures'
import { tfMs } from '../src/lib/timeframes'

const maker = 'liquidity-trail-matrix-atr-maker'
const sniper = 'precision-sniper'
const T = Date.UTC(2026, 10, 12)
const FRAMES = ['1m', '3m', '5m', '15m', '30m']
const bars = (tf: string) =>
  Array.from({ length: 200 }, (_, i) => ({
    time: T + i * tfMs(tf),
    open: 1460 + i * 0.1,
    high: 1462 + i * 0.1,
    low: 1459 + i * 0.1,
    close: 1461 + i * 0.1,
    volume: 1000,
  }))
/** A short that reached TP1, moved its stop and was stopped at break-even; then a long still open. */
const lifecycle = (scanner: string, tf: string) => {
  const at = (bar: number) => T + bar * tfMs(tf)
  return {
    scannerId: scanner,
    sourceScannerId: 'liquidity-trail-matrix-author-native',
    symbol: 'ETHUSD',
    tf,
    status: 'ok',
    reason: null,
    from: at(0),
    through: at(198),
    bars: 199,
    reader: 'author',
    // The author reader also lists its raw entry and exit events; the folded lifecycle is what is drawn.
    signals: [
      {
        kind: 'entry',
        side: 'short',
        time: at(150),
        price: 1469.2,
        stop: 1475.97,
        targets: [1462.43, 1455.66, 1448.88],
        score: 71,
        label: '',
        exitType: null,
      },
      {
        kind: 'exit',
        side: 'short',
        time: at(153),
        price: 1462.43,
        stop: null,
        targets: [],
        score: null,
        label: '',
        exitType: 'tp1',
      },
    ],
    trades: [
      {
        id: `${at(150)}:short`,
        side: 'short',
        entryTime: at(150),
        entryPrice: 1469.2,
        stop: 1475.97,
        targets: [1462.43, 1455.66, 1448.88],
        score: 71,
        events: [
          { type: 'tp1', time: at(153), price: 1462.43 },
          { type: 'stop_update', time: at(153), price: 1469.2 },
          { type: 'be', time: at(156), price: null },
        ],
        exit: { type: 'be', time: at(156), price: null },
      },
      {
        id: `${at(180)}:long`,
        side: 'long',
        entryTime: at(180),
        entryPrice: 1479,
        stop: 1473,
        targets: [1485, 1491, 1497],
        score: null,
        events: [],
        exit: null,
      },
    ],
  }
}
/** The bot entered the short one bar after the script reported it, with its own stop. */
const botRow = (tf: string) => ({
  id: 901,
  book: 'paper',
  status: 'closed',
  scannerId: maker,
  sourceScannerId: maker,
  sourceHash: 'willy-hash',
  scannerName: 'Liquidity Trail Matrix · ATR Maker',
  symbol: 'ETHUSD',
  tf,
  side: 'short',
  entryAt: T + 151 * tfMs(tf) + 2000,
  exitAt: T + 154 * tfMs(tf),
  entryPrice: 1470,
  exitPrice: 1472.65,
  slOriginal: 1481.55,
  sl: 1481.55,
  qty: 2,
  qtyOpen: 0,
  net: -0.6,
  r: -0.2,
  commission: 0.2,
  funding: 0,
  policyId: 'p1',
  exitReason: 'sl',
  fills: [
    { at: T + 151 * tfMs(tf) + 2000, price: 1470, qty: 2, reason: 'entry', fee: 0.1, pnl: 0 },
    { at: T + 154 * tfMs(tf), price: 1472.65, qty: 2, reason: 'sl', fee: 0.1, pnl: -0.6 },
  ],
})

type Page = Parameters<Parameters<typeof test>[2]>[0]['page']
async function market(page: Page, ids: string[]) {
  await page.route('**/api/scanners?view=lite', (r) =>
    r.fulfill({
      json: ids.map((id, i) => ({
        ...scanners[i],
        id,
        name: id === maker ? 'Liquidity Trail Matrix · ATR Maker' : 'Precision Sniper',
      })),
    }),
  )
  await page.route('**/api/scanners/*/source', (r) => {
    const id = ids.find((x) => r.request().url().includes(`/${x}/`)) ?? ids[0]
    return r.fulfill({
      json: {
        id,
        name: id,
        patched: `//@version=5\nindicator("${id}", overlay=true)\nplot(close, "Close")\n`,
        sourceHash: 'willy-hash',
        inputs: {},
        timezone: 'UTC',
      },
    })
  })
  await page.route('**/api/candles?**', (r) => {
    const q = new URL(r.request().url()).searchParams
    const from = Number(q.get('from') ?? 0),
      to = Number(q.get('to') ?? Infinity)
    return r.fulfill({ json: bars(q.get('tf') ?? '15m').filter((b) => b.time >= from && b.time < to) })
  })
  await page.route('**/api/signals?**', (r) => r.fulfill({ json: [] }))
}
const marksIn = (page: Page, group: string) =>
  page.evaluate((group) => {
    const chart = (window as unknown as { __vnChart?: Vela }).__vnChart
    return (chart?.marks.all() ?? []).filter((m) => m.group === group).length
  }, group)
const lifecycleMarks = (page: Page) => marksIn(page, 'script-lifecycle')
const signalMarks = (page: Page) => marksIn(page, 'script-signals')

test('a Willy script draws its own reported lifecycle on the 5m ETH chart beside the bot trade', async ({
  page,
  faults,
  writes,
}, info) => {
  test.setTimeout(60000)
  void faults
  await market(page, [maker])
  const asked: string[] = []
  await page.route('**/api/chart/script-lifecycle?**', (r) => {
    const q = new URL(r.request().url()).searchParams
    asked.push([q.get('scanner'), q.get('symbol'), q.get('tf')].join(' '))
    return r.fulfill({ json: lifecycle(q.get('scanner')!, q.get('tf')!) })
  })
  await page.route('**/api/journal?**', (r) => {
    const q = new URL(r.request().url()).searchParams
    const rows = q.get('status') === 'closed' && q.get('scanner') === maker ? [botRow('5m')] : []
    return r.fulfill({
      json: { at: Date.now(), book: 'paper', total: rows.length, offset: 0, limit: 200, rows, summary: {} },
    })
  })
  await page.goto(`/eth-scalping/chart?tf=5m&family=willy&add=${maker}`)
  // Embedded in the workspace the chart has no heading of its own, and its Timeframe select is the only frame control.
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('ETH scalping')
  await expect(page).toHaveTitle('VN EDGE · ETH scalping')
  await expect(page.getByRole('combobox', { name: 'Timeframe', exact: true })).toHaveValue('5m')
  await expect(page.getByRole('group', { name: 'Scalping timeframe' })).toHaveCount(0)
  await expect(page.getByRole('navigation', { name: 'Chart sections' })).toBeVisible()
  const toggle = page.getByRole('checkbox', { name: 'Script signals and lifecycle' })
  await expect(toggle).toBeChecked()
  // Entry, TP1, stop moved and exit for the short; entry for the open long.
  await expect.poll(() => lifecycleMarks(page), { timeout: 30000 }).toBe(5)
  // An author-reader script keeps its lifecycle drawing: its raw events are not marked a second time.
  expect(await signalMarks(page)).toBe(0)
  expect(new Set(asked)).toEqual(new Set([`${maker} ETHUSD 5m`]))
  const mark = await page.evaluate(() => {
    const chart = (window as unknown as { __vnChart: Vela }).__vnChart
    return chart.marks.all().find((m) => m.group === 'script-lifecycle' && m.glyph.letter === 'S')?.tooltip
  })
  expect(mark).toContain('Script-reported · not a bot fill')
  await expect
    .poll(() =>
      page.evaluate(() => {
        const chart = (window as unknown as { __vnChart: Vela }).__vnChart
        const drawn = chart.inspect().indicators.find((i) => i.nativeType === 'vnedge.script-lifecycle')
        return drawn ? [drawn.lines, drawn.labels, drawn.priceLines] : null
      }),
    )
    .toEqual([11, 3, 0])

  const ledger = page.locator('.chart-ledger')
  await expect(ledger).toContainText('Script lifecycle · 5m', { timeout: 30000 })
  await expect(ledger).toContainText(
    'Script-reported levels and outcomes replayed by the server on closed bars. Not bot fills, not a backtest.',
  )
  await expect(ledger).toContainText('2 of 2 script trades shown')
  await expect(ledger).toContainText('TP1 · stop moved · BE stop-out')
  await expect(ledger).toContainText('1,475.97')
  await expect(ledger).toContainText('1,462.43 / 1,455.66 / 1,448.88')
  await expect(ledger).toContainText('#901')
  await expect(ledger).toContainText('Entry 1,470 · stop 1,481.55')
  await expect(ledger).toContainText('sl · 1,472.65')
  await expect(ledger).toContainText('open')
  // The replayed trades are older than the seven-day journal window: the bot is not said to have skipped them.
  await expect(ledger).toContainText('Bot trades are paired from the loaded paper journal only')
  await expect(ledger).toContainText('outside the loaded trade window')
  await expect(ledger).not.toContainText('no bot trade')
  await expect(ledger).not.toContainText('no paper trade loaded')
  // On a phone each trade card adds its own "More details" summary; the ledger's heading is the first.
  await expect(ledger.locator('summary').first()).toContainText(
    'indicator · script lifecycle from the server',
  )
  await expect(ledger).not.toContainText('This indicator has no strategy round trips')
  await expect(ledger).not.toContainText('Script signals · 5m')
  await expect(page.getByText('Script lifecycle · read-only')).toHaveCount(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: info.outputPath('script-lifecycle.png'), fullPage: true })

  // Another timeframe draws its own replay, never the previous frame's.
  const drawn = () =>
    page.evaluate(() => {
      const chart = (window as unknown as { __vnChart?: Vela }).__vnChart
      const found = chart?.inspect().indicators.find((i) => i.nativeType === 'vnedge.script-lifecycle')
      const first = chart?.marks.all().find((m) => m.group === 'script-lifecycle')
      return found && first ? [found.lines, found.labels, first.time] : null
    })
  await page.getByLabel('Timeframe', { exact: true }).selectOption('15m')
  await expect.poll(drawn, { timeout: 30000 }).toEqual([11, 3, T + 150 * tfMs('15m')])
  await expect(ledger).toContainText('Script lifecycle · 15m', { timeout: 30000 })
  expect(new Set(asked)).toEqual(new Set([`${maker} ETHUSD 5m`, `${maker} ETHUSD 15m`]))

  await toggle.uncheck()
  await expect.poll(() => lifecycleMarks(page)).toBe(0)
  await expect(ledger).toContainText('This indicator has no strategy round trips')
  expect(
    await page.evaluate(() =>
      (window as unknown as { __vnChart: Vela }).__vnChart
        .inspect()
        .indicators.some((i) => i.nativeType === 'vnedge.script-lifecycle'),
    ),
  ).toBe(false)
  expect(writes).toEqual([])
})

test('a Willy script without a validated adapter says so and draws nothing', async ({
  page,
  faults,
  writes,
}) => {
  test.setTimeout(60000)
  void faults
  await market(page, [sniper])
  await page.route('**/api/chart/script-lifecycle?**', (r) => {
    const q = new URL(r.request().url()).searchParams
    return r.fulfill({
      json: {
        scannerId: q.get('scanner'),
        sourceScannerId: null,
        symbol: 'ETHUSD',
        tf: q.get('tf'),
        status: 'unsupported',
        reason: 'No validated author lifecycle adapter for Precision Sniper.',
        from: null,
        through: null,
        bars: 0,
        trades: [],
      },
    })
  })
  await page.route('**/api/journal?**', (r) =>
    r.fulfill({
      json: { at: Date.now(), book: 'paper', total: 0, offset: 0, limit: 200, rows: [], summary: {} },
    }),
  )
  await page.goto(`/eth-scalping/chart?tf=15m&family=willy&add=${sniper}`)
  const ledger = page.locator('.chart-ledger')
  await expect(ledger).toContainText(
    'Script lifecycle · 15m: No validated author lifecycle adapter for Precision Sniper; no author fills are invented.',
    { timeout: 30000 },
  )
  // No lifecycle exists for this script, so the heading does not claim one.
  await expect(ledger.locator('summary')).toContainText('indicator · no strategy ledger')
  await expect(ledger.locator('summary')).not.toContainText('script lifecycle from the server')
  expect(await lifecycleMarks(page)).toBe(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  expect(writes).toEqual([])
})

test('a script read through its configured reading marks its reported signals and lists them', async ({
  page,
  faults,
  writes,
}, info) => {
  test.setTimeout(60000)
  void faults
  await market(page, [sniper])
  const asked: string[] = []
  const at = (bar: number) => T + bar * tfMs('15m')
  const signal = (bar: number, patch: Record<string, unknown>) => ({
    kind: 'entry',
    side: 'long',
    time: at(bar),
    price: 1470 + bar * 0.1,
    stop: null,
    targets: [],
    score: null,
    label: '',
    exitType: null,
    ...patch,
  })
  await page.route('**/api/chart/script-lifecycle?**', (r) => {
    const q = new URL(r.request().url()).searchParams
    asked.push([q.get('scanner'), q.get('symbol'), q.get('tf')].join(' '))
    return r.fulfill({
      json: {
        scannerId: q.get('scanner'),
        sourceScannerId: q.get('scanner'),
        symbol: 'ETHUSD',
        tf: q.get('tf'),
        status: 'ok',
        reason: null,
        from: at(0),
        through: at(198),
        bars: 199,
        reader: 'configured',
        trades: [],
        signals: [
          signal(120, { stop: 1476.5, targets: [1488.25, 1494], score: 64, label: 'Sniper Long' }),
          signal(141, { kind: 'exit', exitType: 'tp1', price: 1488.25, label: 'TP1 hit' }),
          signal(170, { side: 'short', label: 'Sniper Short' }),
          // 24 more entries: the table shows the newest 20 of all 27 and says so.
          ...Array.from({ length: 24 }, (_, i) => signal(171 + i, { side: i % 2 ? 'short' : 'long' })),
        ],
      },
    })
  })
  await page.route('**/api/journal?**', (r) =>
    r.fulfill({
      json: { at: Date.now(), book: 'paper', total: 0, offset: 0, limit: 200, rows: [], summary: {} },
    }),
  )
  await page.goto(`/eth-scalping/chart?tf=15m&family=willy&add=${sniper}`)
  const toggle = page.getByRole('checkbox', { name: 'Script signals and lifecycle' })
  await expect(toggle).toBeChecked()
  await expect.poll(() => signalMarks(page), { timeout: 30000 }).toBe(27)
  expect(await lifecycleMarks(page)).toBe(0)
  expect(new Set(asked)).toEqual(new Set([`${sniper} ETHUSD 15m`]))
  const marks = await page.evaluate(() => {
    const chart = (window as unknown as { __vnChart: Vela }).__vnChart
    return chart.marks
      .all()
      .filter((m) => m.group === 'script-signals')
      .sort((a, b) => a.time - b.time)
      .slice(0, 3)
      .map((m) => ({ time: m.time, letter: m.glyph.letter, tooltip: m.tooltip }))
  })
  expect(marks.map((m) => [m.time, m.letter])).toEqual([
    [at(120), '▲'],
    [at(141), '×'],
    [at(170), '▼'],
  ])
  expect(marks[0].tooltip).toBe(
    [
      'SCRIPT SIGNAL · Precision Sniper · 15m',
      'long entry',
      'price 1,482 · stop 1,476.5 · targets 1,488.25 / 1,494 · score 64',
      'Label: Sniper Long',
      'Script-reported · not a bot fill',
    ].join('\n'),
  )
  expect(marks[1].tooltip).toContain('long exit · tp1')
  expect(marks[2].tooltip).toContain('stop not reported')
  // No lifecycle is folded for a configured reading: no level lines or labels are drawn for it.
  expect(
    await page.evaluate(() => {
      const chart = (window as unknown as { __vnChart: Vela }).__vnChart
      const drawn = chart.inspect().indicators.find((i) => i.nativeType === 'vnedge.script-lifecycle')
      return drawn ? drawn.lines + drawn.labels : 0
    }),
  ).toBe(0)

  const ledger = page.locator('.chart-ledger')
  await expect(ledger).toContainText('Script signals · 15m', { timeout: 30000 })
  await expect(ledger).toContainText(
    "Read with the scanner's configured reading on closed bars. No lifecycle is modelled for this script.",
  )
  await expect(ledger).toContainText('20 of 27 script signals shown, newest first · 199 closed bars')
  await expect(ledger).toContainText('Script-reported, not bot fills.')
  await expect(ledger.locator('summary').first()).toContainText('indicator · script signals from the server')
  await expect(ledger).not.toContainText('This indicator has no strategy round trips')
  await expect(ledger).not.toContainText('no author fills are invented')
  await expect(ledger).not.toContainText('Script lifecycle · 15m')
  // Newest first: the last replayed entry leads, the three oldest signals are beyond the 20 shown.
  const table = ledger.locator('table, .data-cards').first()
  await expect(table).toContainText(`${new Date(at(194)).toISOString().slice(0, 16).replace('T', ' ')}`)
  await expect(table).not.toContainText('Sniper Long')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: info.outputPath('script-signals.png'), fullPage: true })

  await toggle.uncheck()
  await expect.poll(() => signalMarks(page)).toBe(0)
  await expect(ledger).toContainText('This indicator has no strategy round trips')
  expect(writes).toEqual([])
})

test('a lifecycle state stays visible when the script has no ledger block to carry it', async ({
  page,
  faults,
  writes,
}) => {
  test.setTimeout(60000)
  void faults
  await market(page, [maker])
  // The chart run of this script fails, so the comparison panel never gets a ledger for it.
  await page.route('**/api/scanners/*/source', (r) =>
    r.fulfill({
      json: {
        id: maker,
        name: maker,
        patched: '//@version=5\nindicator("broken", overlay=true)\nplot(noSuchSeries +)\n',
        sourceHash: 'broken-hash',
        inputs: {},
        timezone: 'UTC',
      },
    }),
  )
  await page.route('**/api/chart/script-lifecycle?**', (r) =>
    r.fulfill({ status: 503, json: { error: 'Script replay queue is full; retry shortly' } }),
  )
  await page.route('**/api/journal?**', (r) =>
    r.fulfill({
      json: { at: Date.now(), book: 'paper', total: 0, offset: 0, limit: 200, rows: [], summary: {} },
    }),
  )
  await page.goto(`/eth-scalping/chart?tf=5m&family=willy&add=${maker}`)
  await expect(page.getByRole('checkbox', { name: 'Author comparison' })).toBeChecked()
  const own = page
    .locator('section, .section, .panel')
    .filter({ hasText: 'Script lifecycle · read-only' })
    .last()
  await expect(own.getByRole('alert')).toContainText(
    'Script lifecycle · 5m: unavailable (Script replay queue is full; retry shortly). No author fills are invented.',
    { timeout: 45000 },
  )
  // The chart run really failed: one script error, and the comparison panel has no ledger block for it.
  await expect(page.getByText('1 error(s)')).toBeVisible({ timeout: 30000 })
  await expect(page.locator('.chart-ledger')).toHaveCount(1)
  await expect(own.locator('.chart-ledger')).toHaveCount(1)
  expect(await lifecycleMarks(page)).toBe(0)
  expect(writes).toEqual([])
})

test('the ETH Frames view replays the script on all five scalping frames and reports a failed one', async ({
  page,
  faults,
  writes,
}) => {
  test.setTimeout(120000)
  void faults
  await market(page, [maker])
  const asked = new Set<string>()
  await page.route('**/api/chart/script-lifecycle?**', (r) => {
    const q = new URL(r.request().url()).searchParams
    expect(q.get('scanner')).toBe(maker)
    expect(q.get('symbol')).toBe('ETHUSD')
    asked.add(q.get('tf')!)
    return q.get('tf') === '1m'
      ? r.fulfill({ status: 503, json: { error: 'Replay worker busy' } })
      : r.fulfill({ json: lifecycle(maker, q.get('tf')!) })
  })
  await page.route('**/api/journal?**', (r) =>
    r.fulfill({
      json: { at: Date.now(), book: 'paper', total: 0, offset: 0, limit: 200, rows: [], summary: {} },
    }),
  )
  await page.goto(`/eth-scalping/chart?tf=15m&family=willy&add=${maker}`)
  await page.getByRole('button', { name: 'Frames', exact: true }).click()
  await expect(page.locator('.chart-frame')).toHaveCount(5)
  for (const tf of FRAMES)
    await expect(page.locator('.chart-frame-tag').filter({ hasText: `ETHUSD · ${tf}` })).toHaveCount(1)
  await expect.poll(() => [...asked].sort(), { timeout: 30000 }).toEqual([...FRAMES].sort())
  const ledgers = page.locator('.chart-ledger')
  for (const tf of FRAMES.slice(1))
    await expect(
      ledgers.filter({ has: page.locator('summary').filter({ hasText: new RegExp(`· ${tf} ·`) }) }),
    ).toContainText(`Script lifecycle · ${tf}`, { timeout: 90000 })
  await expect(
    ledgers.filter({ has: page.locator('summary').filter({ hasText: /· 1m ·/ }) }).getByRole('alert'),
  ).toContainText('Script lifecycle · 1m: unavailable (Replay worker busy). No author fills are invented.', {
    timeout: 90000,
  })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  expect(writes).toEqual([])
})
