import { expect, test, scanners } from './fixtures'

const maker = 'liquidity-trail-matrix-atr-maker'
const synapse = 'synapse-trail-pro'

test('Willy workspace opens the correct scanner and frozen ETH cohort in Vela', async ({
  page,
  writes,
  faults,
}) => {
  void faults
  await page.route('**/api/scanners?view=lite', (route) =>
    route.fulfill({
      json: [
        { ...scanners[0], id: maker, name: 'Liquidity Trail Matrix · ATR Maker' },
        { ...scanners[1], id: synapse, name: 'Synapse Trail Pro', enabled: false },
        { ...scanners[2], id: 'precision-sniper', name: 'Precision Sniper' },
      ],
    }),
  )
  await page.route('**/api/chart/cohorts?*', (route) => {
    const query = new URL(route.request().url()).searchParams
    expect(query.get('symbol')).toBe('ETHUSD')
    expect(query.get('tf')).toBe('15m')
    const base = {
      symbol: 'ETHUSD',
      tf: '15m',
      signature: 'frozen-source',
      revision: 2,
      planId: 'eth-synapse',
      role: 'research',
      sourceScannerId: synapse,
    }
    return route.fulfill({
      json: [
        { ...base, id: 'plan:eth-synapse:v2:frozen', label: 'Synapse ETH' },
        { ...base, id: 'plan:sol-synapse:v2:frozen', label: 'Synapse SOL', symbol: 'SOLUSD' },
      ],
    })
  })
  await page.goto('/eth-scalping/willy?tf=15m')
  await expect(page.getByRole('link', { name: 'Open scanner on Vela' })).toHaveAttribute(
    'href',
    '/eth-scalping/chart?tf=15m&family=willy&add=' + maker,
  )
  // A script with a validated author adapter links straight to each scalping frame.
  for (const frame of ['1m', '3m', '5m', '15m', '30m'])
    await expect(page.getByRole('link', { name: `Open on ${frame}`, exact: true })).toHaveAttribute(
      'href',
      `/eth-scalping/chart?tf=${frame}&family=willy&add=${maker}`,
    )
  await page.getByRole('searchbox', { name: 'Find a script' }).fill('Synapse')
  await page.getByRole('button', { name: /Synapse Trail Pro/ }).click()
  await expect(page.getByRole('link', { name: 'Open scanner on Vela' })).toHaveAttribute(
    'href',
    '/eth-scalping/chart?tf=15m&family=willy&add=' + synapse,
  )
  await expect(page.getByRole('link', { name: 'Synapse ETH · v2' })).toHaveAttribute(
    'href',
    '/eth-scalping/chart?tf=15m&family=willy&cohort=plan%3Aeth-synapse%3Av2%3Afrozen',
  )
  await expect(page.getByRole('link', { name: 'Open on 5m', exact: true })).toHaveAttribute(
    'href',
    `/eth-scalping/chart?tf=5m&family=willy&add=${synapse}`,
  )
  await expect(page.getByText('Synapse SOL')).toHaveCount(0)
  // Without a validated adapter there is no script lifecycle to open per frame.
  await page.getByRole('searchbox', { name: 'Find a script' }).fill('Precision Sniper')
  await page.getByRole('button', { name: /Precision Sniper/ }).click()
  await expect(page.getByRole('link', { name: 'Open scanner on Vela' })).toHaveAttribute(
    'href',
    '/eth-scalping/chart?tf=15m&family=willy&add=precision-sniper',
  )
  await expect(page.getByRole('link', { name: /^Open on \d+m$/ })).toHaveCount(0)
  // The script list is a bounded scroll area and each script states its role.
  await page.getByRole('searchbox', { name: 'Find a script' }).fill('')
  const list = page.getByRole('list', { name: 'Willy Algo scripts' })
  await expect(list.getByRole('button', { pressed: true })).toContainText('Precision Sniper')
  expect(await list.getByRole('button').count()).toBeGreaterThan(10)
  const box = await list.evaluate((el) => ({ own: el.clientHeight, content: el.scrollHeight }))
  expect(box.content).toBeGreaterThan(box.own)
  if ((page.viewportSize()?.width ?? 0) < 600) {
    // On a phone the selected script starts within two screens, not after every script button.
    expect(box.own).toBeLessThanOrEqual(240)
    const top = await page
      .getByRole('link', { name: 'Open scanner on Vela' })
      .evaluate((el) => el.getBoundingClientRect().top + window.scrollY)
    expect(top).toBeLessThan(2 * (page.viewportSize()?.height ?? 0))
  }
  await expect(page.getByRole('group', { name: 'Scalping timeframe' })).toBeVisible()
  await expect(page).toHaveTitle('VN EDGE · ETH scalping')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('ETH scalping')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  // No role pill is cut off: the list never scrolls sideways, including the narrow two-pane width.
  const clipped = () =>
    list.evaluate(
      (el) =>
        el.scrollWidth > el.clientWidth ||
        [...el.querySelectorAll('.pill')].some(
          (pill) => pill.getBoundingClientRect().right > el.getBoundingClientRect().right + 1,
        ),
    )
  expect(await clipped()).toBe(false)
  if ((page.viewportSize()?.width ?? 0) > 1000) {
    await page.setViewportSize({ width: 1024, height: 768 })
    await expect(list.getByRole('button', { pressed: true })).toBeVisible()
    expect(await clipped()).toBe(false)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  }
  expect(writes).toEqual([])
})
