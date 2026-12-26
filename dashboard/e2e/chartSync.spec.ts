import type { Vela } from '@luxalgo/vela'
import { test, expect, signals, scanners } from './fixtures'

const T = Date.UTC(2026, 11, 3),
  M = 900000
const bars = Array.from({ length: 200 }, (_, i) => ({
  time: T + i * M,
  open: 100,
  high: 103,
  low: 99,
  close: 101,
  volume: 1000,
}))
const position = (id: number, scannerId: string, tf: string) => ({
  id,
  scannerId,
  scannerName: scannerId,
  symbol: 'ETHUSD',
  tf,
  side: 'long',
  qty: 2,
  qtyOpen: 1,
  contractValue: 1,
  entryPrice: 100,
  entryAt: T + 50 * M + 2000,
  sl: 99,
  slOriginal: 99,
  tp: [105, 110, 115],
  tpHit: [true, false, false],
  legs: [1, 0, 1],
  breakEven: false,
  markPrice: 101,
  unrealizedPnl: 1,
  realizedPnl: 1,
  fees: 0.1,
  riskAmount: 2,
  rMultiple: 0.5,
})
const fill = (at: number, reason: string, qty = 1) => ({ at, reason, qty, price: 101, fee: 0.05, pnl: 1 })
const row = (id: number, scannerId: string, tf: string, status = 'open') => ({
  id,
  book: 'paper',
  scannerId,
  scannerName: scannerId,
  symbol: 'ETHUSD',
  tf,
  status,
  archived: false,
  side: 'long',
  entryAt: T + 50 * M + 2000,
  entryPrice: 100,
  qty: 2,
  qtyOpen: status === 'closed' ? 0 : 1,
  exitAt: status === 'closed' ? T + 52 * M : null,
  exitPrice: status === 'closed' ? 102 : null,
  fills: [
    fill(T + 50 * M + 2000, 'entry', 2),
    fill(T + 51 * M, 'tp1'),
    ...(status === 'closed' ? [fill(T + 52 * M, 'trail')] : []),
  ],
  net: status === 'closed' ? 2 : null,
  r: status === 'closed' ? 1 : null,
  commission: 0.1,
  funding: 0,
  policyId: 'frozen-policy',
  missingPosition: false,
})
const marks = (page: import('@playwright/test').Page) =>
  page.evaluate(() => (window as unknown as { __vnChart: Vela }).__vnChart?.marks.all() ?? [])

test('selected scanner and timeframe own the actual open, partial and final fill markers through live refreshes', async ({
  page,
  writes,
  faults,
}, info) => {
  // Imports a source module from the dev server, which a production build does not serve.
  test.skip(!!process.env.VNEDGE_E2E_BUILD, 'needs the dev server')
  void faults
  let closed = false
  const requests: Array<{ scanner: string | null; tf: string | null; status: string | null }> = []
  await page.route('**/api/positions', (r) =>
    r.fulfill({
      json: [...(!closed ? [position(701, 'scanner-0', '15m')] : []), position(702, 'scanner-1', '1h')],
    }),
  )
  await page.route('**/api/scanners/*/source', (r) =>
    r.fulfill({
      json: {
        patched: '//@version=5\nindicator("Scope fixture", overlay=true)\nplot(close)',
        sourceHash: 'fixture',
        inputs: {},
        timezone: 'UTC',
      },
    }),
  )
  await page.route('**/api/candles?**', (r) => r.fulfill({ json: bars }))
  await page.route('**/api/signals?**', (r) =>
    r.fulfill({
      json: [
        {
          ...signals[0],
          id: 10,
          scannerId: 'scanner-0',
          symbol: 'ETHUSD',
          tf: '15m',
          barTime: T + 49 * M,
          at: T + 50 * M,
          action: 'opened',
        },
        {
          ...signals[1],
          id: 11,
          scannerId: 'scanner-1',
          symbol: 'ETHUSD',
          tf: '15m',
          barTime: T + 49 * M,
          action: 'opened',
        },
        {
          ...signals[0],
          id: 12,
          scannerId: 'scanner-0',
          symbol: 'ETHUSD',
          tf: '1h',
          barTime: T + 49 * M,
          action: 'opened',
        },
      ],
    }),
  )
  await page.route('**/api/journal?**', (r) => {
    const q = new URL(r.request().url()).searchParams
    requests.push({ scanner: q.get('scanner'), tf: q.get('tf'), status: q.get('status') })
    const rows =
      q.get('status') === 'open'
        ? [row(702, 'scanner-1', '1h'), ...(!closed ? [row(701, 'scanner-0', '15m')] : [])]
        : [
            row(801, 'scanner-0', '15m', 'closed'),
            row(999, 'scanner-9', '15m', 'closed'),
            ...(closed ? [row(701, 'scanner-0', '15m', 'closed')] : []),
          ]
    return r.fulfill({ json: { rows, total: rows.length, offset: 0, limit: 200, summary: {} } })
  })
  await page.goto('/chart?symbol=ETHUSD&tf=15m')
  await expect.poll(async () => (await marks(page)).filter((m) => m.group === 'bot-fills').length).toBe(5)
  const first = await marks(page)
  expect(first.filter((m) => m.group === 'bot-decisions').map((m) => m.id)).toEqual(['signal-10'])
  expect(first.filter((m) => m.title?.includes('#701')).map((m) => m.time)).toEqual([
    T + 50 * M + 2000,
    T + 51 * M,
  ])
  expect(first.some((m) => m.title?.includes('#999') || m.title?.includes('#702'))).toBe(false)
  expect(requests.every((r) => r.scanner === 'scanner-0' && r.tf === '15m')).toBe(true)
  closed = true
  await page.evaluate(
    async (p) => {
      const path = '/src/sse/bus.ts'
      const { sseBus } = await import(/* @vite-ignore */ path)
      sseBus.emit('order', { reason: 'trail' })
      sseBus.emit('position', { type: 'closed', position: p })
    },
    position(701, 'scanner-0', '15m'),
  )
  await expect
    .poll(async () => (await marks(page)).some((m) => m.title?.startsWith('Bot exit #701')))
    .toBe(true)
  expect((await marks(page)).filter((m) => m.title?.includes('#701'))).toHaveLength(3)
  await page.getByRole('combobox', { name: 'Open position', exact: true }).selectOption('702')
  await expect(page.getByRole('combobox', { name: 'Timeframe', exact: true })).toHaveValue('1h')
  await expect
    .poll(async () => (await marks(page)).filter((m) => m.group === 'bot-fills').map((m) => m.title))
    .toEqual(['Bot entry #702', 'Bot partial exit #702'])
  expect(requests.some((r) => r.scanner === 'scanner-1' && r.tf === '1h')).toBe(true)
  expect(writes).toEqual([])
  expect(faults).toEqual([])
  await page.screenshot({ path: info.outputPath('synchronized-fill-context.png'), fullPage: false })
})

test('disabled historical scanners remain selectable without enabling trading', async ({
  page,
  writes,
  faults,
}) => {
  void faults
  const seen: string[] = []
  await page.route(/\/api\/scanners(?:\?.*)?$/, (r) =>
    r.fulfill({ json: [{ ...scanners[0], enabled: false, name: 'Historical scanner' }] }),
  )
  await page.route('**/api/positions', (r) => r.fulfill({ json: [] }))
  await page.route('**/api/candles?**', (r) => r.fulfill({ json: bars }))
  await page.route('**/api/scanners/*/source', (r) =>
    r.fulfill({
      json: {
        patched: '//@version=5\nindicator("History", overlay=true)\nplot(close)',
        inputs: {},
        timezone: 'UTC',
      },
    }),
  )
  await page.route('**/api/journal?**', (r) => {
    const q = new URL(r.request().url()).searchParams
    seen.push(q.get('scanner') ?? '')
    const rows = q.get('status') === 'closed' ? [row(801, 'scanner-0', '15m', 'closed')] : []
    return r.fulfill({ json: { rows, total: rows.length, offset: 0, limit: 200, summary: {} } })
  })
  await page.goto('/chart?symbol=ETHUSD&tf=15m')
  const picker = page.getByRole('group', { name: 'Overlay scripts', exact: true })
  await picker.locator('summary').click()
  await picker.getByRole('checkbox', { name: 'Historical scanner', exact: true }).check()
  await expect.poll(async () => (await marks(page)).filter((m) => m.group === 'bot-fills').length).toBe(3)
  expect(seen.length).toBeGreaterThan(0)
  expect(seen.every((id) => id === 'scanner-0')).toBe(true)
  expect(writes).toEqual([])
})
