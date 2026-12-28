import { readFileSync } from 'node:fs'
import { test, expect, scanners } from './fixtures'

const tfs = ['1m', '3m', '5m', '15m', '30m']
const id = 'liquidity-trail-matrix-author-native'
const other = 'liquidity-trail-matrix-atr-maker'
const assignment = (...frames: string[]) => ({
  enabled: true,
  pairs: frames.map((tf) => ({ symbol: 'ETHUSD', tf })),
})
const sample: Record<string, ReturnType<typeof assignment>> = {
  [id]: assignment('1m', '3m', '5m'),
  [other]: assignment('15m', '30m'),
  ...Object.fromEntries(scanners.slice(0, 12).map((s) => [s.id, assignment('1m')])),
}
const config: typeof sample = process.env.ETH_DIRECTORY_ROWS
  ? JSON.parse(readFileSync(process.env.ETH_DIRECTORY_ROWS, 'utf-8'))
  : sample
const pairs = Object.entries(config)
  .flatMap(([scanner, s]) => s.pairs.map((p) => scanner + '/' + p.tf))
  .sort()
const entries = Object.keys(config).map((key) => ({ ...scanners[0], name: key, id: key }))
const algo = 'adaptive-macd-deluxe'
const library = [
  ...entries,
  ...scanners.slice(20).map((s) => ({ ...s, active: false, enabled: false })),
  { ...scanners[0], id: 'machine-learning-rsi', name: 'Machine Learning RSI', active: false, enabled: false },
]
const origin = process.env.ETH_DIRECTORY_URL ?? ''
test.beforeEach(async ({ page, writes }) => {
  void writes
  await page.route('**/api/config', (route) =>
    route.fulfill({
      json: {
        runtimeProfile: 'eth-scalping',
        execution: { mode: 'paper' },
        paper: {},
        symbols: ['ETHUSD'],
        timeframes: tfs,
        incubator: { paperOnlyCells: tfs.map((tf) => ({ symbol: 'ETHUSD', tf })) },
        scanners: config,
      },
    }),
  )
  await page.route('**/api/scanners?view=lite', (route) => route.fulfill({ json: library }))
})
test('all ETH Paper assignments are visible before a close, including distinct readers', async ({
  page,
  writes,
  faults,
}) => {
  void faults
  await page.goto(origin + '/eth-scalping/scanners?tf=30m')
  const dir = page.getByRole('region', { name: 'Scanner directory' })
  await expect(dir.getByRole('heading')).toHaveText(
    Object.keys(config).length + ' Paper scanners · ' + pairs.length + ' assignments',
  )
  await expect(
    page.getByRole('navigation', { name: 'ETH workspace' }).getByRole('link', { name: 'All scanners' }),
  ).toHaveAttribute('aria-current', 'page')
  const links = dir.locator('.ed-assignments a')
  await expect(links).toHaveCount(pairs.length)
  expect(
    await links.evaluateAll((nodes) =>
      nodes
        .map((node) => {
          const u = new URL((node as HTMLAnchorElement).href)
          return u.pathname + '/' + u.searchParams.get('scanner') + '/' + u.searchParams.get('tf')
        })
        .sort(),
    ),
  ).toEqual(pairs.map((p) => '/eth-scalping/' + p))
  for (const width of [320, 375, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 950 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(
      1,
    )
    expect(
      await dir
        .locator('button,a,input')
        .evaluateAll((nodes) =>
          nodes
            .filter((n) => n.scrollWidth > n.clientWidth + 2 && n.clientWidth > 0 && n.tagName !== 'INPUT')
            .map((n) => n.textContent),
        ),
    ).toEqual([])
    if (process.env.ETH_DIRECTORY_SHOTS && [375, 1440].includes(width))
      await page.screenshot({ path: process.env.ETH_DIRECTORY_SHOTS + '/scanners-' + width + '.png' })
  }
  const frames = dir.getByRole('group', { name: 'Filter Paper assignments' })
  for (const tf of tfs) {
    await frames.getByRole('button', { name: new RegExp('^' + tf + ' ') }).click()
    await expect(links).toHaveCount(pairs.filter((p) => p.endsWith('/' + tf)).length)
  }
  await dir.getByRole('button', { name: 'Reset filters' }).click()
  await expect(links).toHaveCount(pairs.length)
  await dir.getByRole('button', { name: 'Willy Algo 52' }).click()
  await dir.getByRole('searchbox').fill('Trader Assistant Pro')
  await expect(dir.locator('article')).toHaveCount(1)
  await expect(dir.locator('article')).toContainText('Restricted')
  await expect(links).toHaveCount(0)
  await dir.getByRole('searchbox').clear()
  await dir.getByRole('button', { name: 'Zeiierman 243' }).click()
  await dir.getByRole('searchbox').fill('ML RSI')
  await expect(dir.locator('article')).toContainText('Held')
  await expect(links).toHaveCount(0)
  await dir.getByRole('button', { name: 'Reset filters' }).click()
  await dir.getByRole('searchbox').fill('Scanner 205')
  await expect(dir.locator('article')).toHaveCount(1)
  await expect(dir.locator('article')).toContainText('Chart only')
  await expect(links).toHaveCount(0)
  expect(writes).toEqual([])
})

test('scanner shortcut preserves the reader and pins it above other live rows', async ({
  page,
  writes,
  faults,
}) => {
  void faults
  const target = pairs.find((p) => p.endsWith('/1m'))!.split('/')[0]!
  await page.route('**/api/paper/eth/live?**', (route) => {
    const at = Date.now(),
      closeAt = Math.floor(at / 60000) * 60000
    const ids = pairs.filter((p) => p.endsWith('/1m')).map((p) => p.split('/')[0])
    return route.fulfill({
      json: {
        at,
        closeAt,
        tf: '1m',
        rows: ids.map((scannerId) => ({
          scannerId,
          source: 'live',
          completedAt: closeAt,
          decisions: [],
          lastFill: null,
        })),
      },
    })
  })
  await page.goto(origin + '/scanners?tf=30m')
  await page
    .locator('[data-reader="' + target + '"] .ed-assignments a')
    .filter({ hasText: /^1m$/ })
    .click()
  await expect(page).toHaveURL(/eth-scalping\?tf=1m&scanner=/)
  await expect(page.locator('.desk-scan').first()).toHaveAttribute('title', target)
  await page
    .getByRole('region', { name: 'Scanner feed' })
    .getByRole('link', { name: /All scanners/ })
    .click()
  await expect(page.locator('.ed-assignments a')).toHaveCount(pairs.length)
  expect(writes).toEqual([])
})

test('AlgoAlpha scanners have their own filter and are marked record only', async ({ page }) => {
  test.skip(!!process.env.ETH_DIRECTORY_ROWS, 'uses the sample library')
  // Later routes win, so this test alone sees one AlgoAlpha scanner.
  await page.route('**/api/config', (route) =>
    route.fulfill({
      json: {
        runtimeProfile: 'eth-scalping',
        execution: { mode: 'paper' },
        paper: {},
        symbols: ['ETHUSD'],
        timeframes: tfs,
        incubator: { paperOnlyCells: tfs.map((tf) => ({ symbol: 'ETHUSD', tf })) },
        scanners: { ...config, [algo]: { ...assignment('5m'), recordOnly: true } },
      },
    }),
  )
  await page.route('**/api/scanners?view=lite', (route) =>
    route.fulfill({
      json: [...library, { ...scanners[0], id: algo, name: 'Adaptive MACD Deluxe', author: 'AlgoAlpha' }],
    }),
  )
  await page.goto('/eth-scalping/scanners?tf=5m')
  const dir = page.getByRole('region', { name: 'Scanner directory' })
  await dir.getByRole('button', { name: 'AlgoAlpha 1' }).click()
  await expect(dir.locator('article')).toHaveCount(1)
  await expect(dir.locator('article')).toContainText('Adaptive MACD Deluxe')
  await expect(dir.locator('article')).toContainText('AlgoAlpha · record only')
})

test('a row opens its entry and exit rules in plain words', async ({ page }) => {
  test.skip(!!process.env.ETH_DIRECTORY_ROWS, 'uses the sample library')
  await page.route('**/api/scanners/*/contract', (route) =>
    route.fulfill({
      json: {
        summary: { intent: 'Trades the trail flip.' },
        author: {
          entries: [
            { side: 'long', marker: 'LONG', condition: 'Close above the Band 3 trail.' },
            { side: 'short', marker: 'SHORT', condition: 'Close below the Band 3 trail.' },
          ],
          stop: { has: true, how: 'wick of the entry bar' },
          targets: { has: false, how: 'none' },
          exit: { has: false, how: 'none; opposite signal only' },
        },
        policy: { exitMode: 'both' },
      },
    }),
  )
  await page.goto('/eth-scalping/scanners?tf=5m')
  const row = page.locator('article[data-reader="' + id + '"]')
  await row.getByRole('button', { name: 'Entry / exit' }).click()
  const rules = row.getByRole('region', { name: 'Entry and exit rules' })
  await expect(rules).toContainText('Close above the Band 3 trail.')
  await expect(rules).toContainText('Close below the Band 3 trail.')
  await expect(rules).toContainText('Wick of the entry bar')
  await expect(rules).toContainText('the desk sets its own targets')
  await expect(rules).toContainText('whichever comes first')
  await row.getByRole('button', { name: 'Entry / exit' }).click()
  await expect(rules).toHaveCount(0)
})
