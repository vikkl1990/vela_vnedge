import { test, expect } from './fixtures'

test('Daily Paper opens exactly the same IST day, scanner and frame scope', async ({
  page,
  writes,
  faults,
}) => {
  void faults
  const scanner = 'precision-sniper'
  await page.route('**/api/config', (r) =>
    r.fulfill({
      json: {
        runtimeProfile: 'eth-scalping',
        execution: { mode: 'paper' },
        paper: {},
        symbols: ['ETHUSD'],
        timeframes: ['1m', '3m', '5m', '15m', '30m'],
        scanners: { [scanner]: { enabled: true, pairs: [{ symbol: 'ETHUSD', tf: '3m' }] } },
      },
    }),
  )
  await page.route('**/api/paper/eth/performance?**', (r) =>
    r.fulfill({
      json: {
        summary: { closes: 0, net: 0, gross: 0, commission: 0, funding: 0, wins: 0, losses: 0, stops: 0 },
        groups: [],
        truncated: false,
      },
    }),
  )
  await page.route('**/api/journal?**', (r) =>
    r.fulfill({
      json: {
        total: 0,
        rows: [],
        summary: {
          closed: 0,
          commission: 0,
          net: 0,
          winRate: null,
          profitFactor: null,
          avgR: null,
          sumR: null,
        },
      },
    }),
  )
  for (const selected of [false, true]) {
    await page.goto(
      '/eth-scalping/performance?date=2026-12-17&tf=3m&scanner=' +
        scanner +
        (selected ? '&frames=selected' : ''),
    )
    const request = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/journal')
    await page.getByRole('link', { name: 'Review trade journal' }).click()
    const q = new URL((await request).url()).searchParams
    expect(q.get('tf')).toBe(selected ? '3m' : null)
    expect(q.get('scanner')).toBe(scanner)
    expect(q.get('book')).toBe('paper')
    expect(q.get('symbol')).toBe('ETHUSD')
    expect(q.get('from')).toBe('1797445800000')
    expect(q.get('to')).toBe('1797532200000')
    expect(q.get('dateBy')).toBe('exit')
    await expect(page.getByRole('option', { name: 'Today (IST)' })).toHaveCount(1)
  }
  expect(writes).toEqual([])
})

test('protected 401 stops polling and streams until successful login, preserving the route', async ({
  page,
  writes,
  faults,
}) => {
  void faults
  const url = '/eth-scalping/journal?period=today&tf=5m'
  let calls = 0,
    login = false
  await page.route('**/api/journal?**', (r) => {
    calls++
    return login
      ? r.fulfill({
          json: {
            total: 0,
            rows: [],
            summary: {
              closed: 0,
              commission: 0,
              net: 0,
              winRate: null,
              profitFactor: null,
              avgR: null,
              sumR: null,
            },
          },
        })
      : r.fulfill({ status: 401, json: { error: 'Session expired' } })
  })
  await page.route('**/api/auth/login', (r) => {
    login = true
    return r.fulfill({ json: { ok: true } })
  })
  await page.goto(url)
  await expect(page.getByLabel('Username')).toBeVisible()
  await page.waitForTimeout(1500)
  expect(calls).toBe(1)
  await page.getByLabel('Username').fill('fixture')
  await page.getByLabel('Password', { exact: true }).fill('fixture')
  await page.locator('form button[type=submit]').click()
  await expect(page.getByRole('option', { name: 'Today (IST)' })).toHaveCount(1)
  expect(page.url()).toContain(url)
  expect(calls).toBe(2)
  expect(writes).toEqual([])
})
