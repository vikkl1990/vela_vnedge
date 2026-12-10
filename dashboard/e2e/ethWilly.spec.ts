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
  await expect(page.getByText('Synapse SOL')).toHaveCount(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  expect(writes).toEqual([])
})
