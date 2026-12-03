import { test, expect } from './fixtures'
import type { Page } from '@playwright/test'

async function settingsSection(page: Page, label: string, value: string) {
  const picker = page.getByRole('combobox', { name: 'Settings section', exact: true })
  if (await picker.isVisible()) await picker.selectOption(value)
  else
    await page
      .getByRole('navigation', { name: 'Settings sections' })
      .getByRole('link', { name: label })
      .click()
}

test('Settings shows one group, preserves drafts and honours connection deep links', async ({
  page,
  faults,
  writes,
}, info) => {
  void faults
  await page.goto('/settings#settings-sizing')
  const margin = page.getByLabel('Margin budget per trade (USD)', { exact: false })
  await expect(margin).toHaveValue('150')
  await expect(page.locator('section.settings-group')).toHaveCount(1)
  await margin.fill('125')
  await settingsSection(page, 'Funding protection', 'settings-funding')
  await expect(margin).toHaveCount(0)
  await settingsSection(page, 'Account and sizing', 'settings-sizing')
  await expect(margin).toHaveValue('125')
  await expect(page.getByRole('region', { name: 'Unsaved changes' })).toBeVisible()
  await page.goBack()
  await expect(page.locator('#settings-funding')).toBeVisible()
  await page.screenshot({ path: info.outputPath('settings-one-group.png'), fullPage: true })
  expect(writes).toEqual([])
})

test('Chart searches the whole catalogue with bounded controls and keyboard dismissal', async ({
  page,
  faults,
  writes,
}, info) => {
  void faults
  await page.goto('/chart')
  const picker = page.getByRole('group', { name: 'Overlay scripts', exact: true })
  const summary = picker.locator('summary')
  await summary.focus()
  await summary.press('Enter')
  await expect(picker.getByRole('checkbox')).toHaveCount(20)
  await picker.getByRole('searchbox', { name: 'Search scripts' }).fill('Scanner 205')
  await expect(picker.getByRole('checkbox')).toHaveCount(1)
  await picker.getByRole('checkbox', { name: 'Scanner 205' }).check()
  await expect(picker.getByRole('button', { name: 'Remove Scanner 205' })).toBeVisible()
  await picker.getByRole('searchbox').press('Escape')
  await expect(summary).toBeFocused()
  await expect(picker.locator('details')).not.toHaveAttribute('open')
  await expect(page.getByText(/tradesloaded/)).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('chart-picker.png'), fullPage: true })
  expect(writes).toEqual([])
})

test('Scanner cards are bounded on phones, breadcrumbs follow Strategies, and light theme remains usable', async ({
  page,
  faults,
  writes,
}, info) => {
  void faults
  await page.goto('/scanners?view=cards')
  await page.evaluate(() => (document.documentElement.dataset.theme = 'light'))
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText('Work')
  await expect(page.locator('.sc-cards > *')).toHaveCount(info.project.name === 'phone' ? 10 : 60)
  const metrics = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth > innerWidth,
    tiny: [...document.querySelectorAll('.main span, .main button, .main p')].filter(
      (el) => (el as HTMLElement).offsetWidth > 0 && parseFloat(getComputedStyle(el).fontSize) < 11,
    ).length,
  }))
  expect(metrics).toEqual({ overflow: false, tiny: 0 })
  await page.screenshot({ path: info.outputPath('scanners-light.png'), fullPage: true })
  expect(writes).toEqual([])
})

test('Home reports a failed ladder instead of leaving a loading state and keeps retry separate', async ({
  page,
  faults,
  writes,
}, info) => {
  void faults
  await page.route('**/api/incubator', (route) =>
    route.fulfill({ status: 500, json: { error: 'Fixture unavailable' } }),
  )
  await page.goto('/overview')
  await expect(page.getByText('The ladder could not be loaded.')).toBeVisible({ timeout: 20000 })
  await expect(page.getByText('Loading the ladder', { exact: true })).toHaveCount(0)
  const banner = page.locator('.query-freshness')
  await expect(banner.getByRole('button', { name: 'Retry data' })).toBeVisible()
  const bannerBox = await banner.boundingBox(),
    headingBox = await page.locator('.page > .ph').boundingBox()
  expect(Math.abs(bannerBox!.x - headingBox!.x)).toBeLessThan(2)
  const b = await banner.getByRole('button').boundingBox(),
    t = await banner.locator(':scope > span').boundingBox()
  expect(b && t && (b.y >= t.y + t.height || b.x >= t.x + t.width)).toBeTruthy()
  await page.screenshot({ path: info.outputPath('home-failure.png'), fullPage: true })
  expect(writes).toEqual([])
})

test('Workspace uses the shared header and readable labels without overflowing', async ({
  page,
  faults,
  writes,
}, info) => {
  void faults
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1, name: 'Workspace' })).toBeVisible()
  await expect(page.getByText('Precision in every decision')).toHaveCount(0)
  const metrics = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth > innerWidth,
    tiny: [...document.querySelectorAll('.main span, .main button, .main small')].filter(
      (el) => (el as HTMLElement).offsetWidth > 0 && parseFloat(getComputedStyle(el).fontSize) < 11,
    ).length,
  }))
  expect(metrics).toEqual({ overflow: false, tiny: 0 })
  await page.screenshot({ path: info.outputPath('workspace.png'), fullPage: true })
  expect(writes).toEqual([])
})

test('Hidden invalid Settings drafts stay blocked and point back to the field', async ({
  page,
  faults,
  writes,
}) => {
  void faults
  await page.goto('/settings#settings-sizing')
  await page.getByLabel('Margin budget per trade (USD)', { exact: false }).fill('0')
  await settingsSection(page, 'Funding protection', 'settings-funding')
  await expect(page.getByRole('button', { name: 'Review and save' }).first()).toBeDisabled()
  await page.getByRole('button', { name: 'Fix 1 invalid field', exact: true }).click()
  await expect(page.getByLabel('Margin budget per trade (USD)', { exact: false })).toHaveValue('0')
  await expect(page.locator('.field-err')).toBeVisible()
  expect(writes).toEqual([])
})

test('Empty position title and hint share a centre', async ({ page, faults, writes }, info) => {
  void faults
  if (info.project.name === 'desktop') await page.setViewportSize({ width: 2300, height: 1000 })
  await page.goto('/overview')
  const td = page.locator('.row-empty td').filter({ hasText: 'No open positions' })
  if (await td.isVisible()) {
    await expect(td).toBeVisible()
    const bounds = await td.evaluate((el) => {
      const hint = el.querySelector('.empty-hint')!.getBoundingClientRect(),
        cell = el.getBoundingClientRect()
      return { hint: hint.x + hint.width / 2, cell: cell.x + cell.width / 2 }
    })
    expect(Math.abs(bounds.hint - bounds.cell)).toBeLessThan(2)
  } else {
    const empty = page.locator('.position-cards:visible > p')
    await expect(empty).toHaveText('No open positions')
    expect(await empty.evaluate((el) => getComputedStyle(el).textAlign)).toBe('center')
  }
  expect(writes).toEqual([])
})
