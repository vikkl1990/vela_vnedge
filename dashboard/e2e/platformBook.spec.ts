import { test, expect } from './fixtures'

const day = (offset = 0) => new Date(Date.now() + 19_800_000 - offset * 86_400_000).toISOString().slice(0, 10)
test('one journal and one performance page cover the three Paper desks and never count an unread desk as zero', async ({
  page,
  writes,
}) => {
  await page.route('**/api/config', (r) =>
    r.fulfill({
      json: {
        runtimeProfile: 'eth-scalping',
        execution: { mode: 'paper', allowProduction: false },
        timeframes: ['1m', '3m', '5m', '15m', '30m'],
        symbols: ['ETHUSD'],
        scanners: {},
        paper: {},
      },
    }),
  )
  const asked: URLSearchParams[] = []
  let solana = true
  await page.route('**/api/paper/platform/book**', (r) => {
    const q = new URL(r.request().url()).searchParams
    asked.push(q)
    const at = Date.now()
    const trade = (desk: string, id: string, net: number, extra = {}) => ({
      desk,
      id,
      market: desk === 'eth' ? 'ETHUSD' : desk === 'meme' ? 'DOGEUSD' : 'BONK pool',
      strategy: desk === 'eth' ? 'Trend reader' : desk === 'meme' ? 'Breakout' : 'Reserve inflow',
      tf: desk === 'solana' ? null : '5m',
      side: 'long',
      entryAt: at - 600_000,
      exitAt: at - 300_000,
      entryPrice: desk === 'solana' ? null : 100,
      exitPrice: desk === 'solana' ? null : 101,
      fees: 0.25,
      net,
      r: desk === 'solana' ? null : net / 2,
      reason: net > 0 ? 'Target' : 'Stop',
      ...extra,
    })
    const state = (desk: string, net: number, ok = true) => ({
      desk,
      ok,
      at: ok ? at : null,
      currency: desk === 'solana' ? 'USDC' : 'USD',
      closed: ok ? 1 : 0,
      wins: ok && net > 0 ? 1 : 0,
      net: ok ? net : 0,
      fees: ok ? 0.25 : 0,
      pending: 0,
      tradesFrom: ok ? at - 86_400_000 : null,
    })
    const desks = [state('eth', 4.5), state('meme', -1.25), state('solana', 0.75, solana)].filter(
      (d) => !q.get('desk') || d.desk === q.get('desk'),
    )
    const trades = [trade('eth', '7', 4.5), trade('meme', 'm-1', -1.25), trade('solana', '55', 0.75)].filter(
      (t) =>
        desks.some((d) => d.desk === t.desk && d.ok) &&
        (!q.get('strategy') || t.strategy === q.get('strategy')),
    )
    return r.fulfill({
      json: {
        at,
        from: q.get('from'),
        to: q.get('to'),
        desks,
        days: desks
          .filter((d) => d.ok)
          .map((d) => ({ desk: d.desk, date: q.get('to'), closed: 1, wins: d.wins, net: d.net, fees: 0.25 })),
        strategies: trades.map((t) => ({
          desk: t.desk,
          strategy: t.strategy,
          tf: t.tf,
          closed: 1,
          wins: t.net > 0 ? 1 : 0,
          net: t.net,
          fees: 0.25,
          sumR: t.r,
        })),
        trades,
        total: trades.length,
      },
    })
  })

  await page.goto('/book/journal')
  await expect(page.getByRole('heading', { name: 'Trade journal' })).toBeVisible()
  // Today, in IST, across all three desks: 4.50 − 1.25 + 0.75.
  expect([asked[0].get('from'), asked[0].get('to')]).toEqual([day(), day()])
  const main = page.getByRole('main')
  await expect(main.getByText('Net after fees · all desks')).toBeVisible()
  await expect(main.getByText('+$4.00').first()).toBeVisible()
  await expect(main.getByText('USDC counted as USD')).toBeVisible()
  await expect(main.getByText('One book for the ETH, Meme, Solana and Trend Paper desks.')).toBeVisible()
  for (const text of ['ETHUSD', 'DOGEUSD', 'BONK pool'])
    await expect(main.getByText(text).first()).toBeVisible()
  await expect(main.getByRole('link', { name: 'Trade #7 ↗' })).toHaveAttribute(
    'href',
    /\/eth-scalping\/journal\?.*trade=7/,
  )

  // A desk that cannot be read is named and left out; the total is not presented as complete.
  solana = false
  await page.getByLabel('Period').selectOption('7d')
  await expect(main.getByText('Solana could not be read')).toBeVisible()
  await expect(main.getByText('Without Solana')).toBeVisible()
  await expect(main.getByText('+$3.25').first()).toBeVisible()
  expect(asked.at(-1)!.get('from')).toBe(day(6))
  solana = true

  await page
    .getByRole('navigation', { name: 'Book views' })
    .getByRole('link', { name: 'Performance' })
    .click()
  await expect(page).toHaveURL(/\/book\/performance\?.*period=7d/)
  await expect(page.getByRole('heading', { name: 'Performance' })).toBeVisible()
  await page.getByLabel('Period').selectOption('30d')
  const grid = main.getByRole('table').first()
  await expect(grid.getByRole('columnheader', { name: 'All desks' })).toBeVisible()
  await expect(grid.getByRole('row', { name: new RegExp(day()) })).toContainText('+$4.00')
  // Best to worst: the ETH reader first, the losing Meme scanner last.
  const ranking = main.getByRole('link', { name: /^(Trend reader|Breakout|Reserve inflow)$/ })
  await expect(ranking).toHaveText(['Trend reader', 'Reserve inflow', 'Breakout'])
  await main.getByRole('link', { name: 'Breakout' }).click()
  await expect(page).toHaveURL(/\/book\/journal\?.*desk=meme.*strategy=Breakout/)
  await expect(main.getByText('DOGEUSD').first()).toBeVisible()
  await expect(main.getByText('ETHUSD')).toHaveCount(0)

  // The header reaches both pages from anywhere in the Paper platform.
  const header = page.getByRole('banner', { name: 'Paper workspace' })
  await expect(header.getByRole('link', { name: 'Journal', exact: true })).toHaveAttribute(
    'aria-current',
    'page',
  )
  await expect(header.getByRole('link', { name: 'Performance' })).toHaveAttribute('href', '/book/performance')
  expect(writes).toEqual([])
})
