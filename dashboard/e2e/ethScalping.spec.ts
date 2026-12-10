import { test, expect } from './fixtures'

test('ETH desk keeps paper fills, signals and chart on the selected scalp frame', async ({
  page,
  faults,
  writes,
}) => {
  void faults
  const seen = new Set<string>()
  for (const path of ['candles', 'journal', 'signals']) {
    await page.route('**/api/' + path + '?**', async (route) => {
      const q = new URL(route.request().url()).searchParams
      expect(q.get('symbol')).toBe('ETHUSD')
      const tf = q.get('tf')
      seen.add(path + ':' + tf)
      if (path === 'journal') {
        expect(q.get('book')).toBe('paper')
        const closed = q.get('status') === 'closed'
        expect(q.has('from')).toBe(closed)
        return route.fulfill({ json: { total: 0, rows: [], summary: { closed: 0, net: 0, winRate: null } } })
      }
      return route.fulfill({
        json:
          path === 'candles'
            ? [1, 2, 3].map((i) => ({
                time: i * 60000,
                open: 101,
                high: 103,
                low: 100,
                close: 102,
                volume: 7,
              }))
            : [],
      })
    })
  }
  await page.goto('/eth-scalping')
  await expect(page.getByRole('heading', { name: 'ETH scalping' })).toBeVisible()
  await expect(page.getByText('No ETHUSD signals recorded on 15m.')).toBeVisible()
  await page.getByRole('button', { name: '5m', exact: true }).click()
  await expect(page.getByText('No closed ETHUSD trades on 5m in the last 24 hours.')).toBeVisible()
  await expect(page.getByRole('img', { name: /ETHUSD, 3 price candles/ })).toBeVisible()
  await expect(page).toHaveURL(/tf=5m/)
  for (const tf of ['15m', '5m'])
    for (const path of ['candles', 'journal', 'signals']) expect(seen.has(path + ':' + tf)).toBe(true)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  expect(writes).toEqual([])
})
