import { test, expect } from './fixtures'

test('workspace views fit phone, tablet and laptop screens without document overflow', async ({
  page,
  writes,
  faults,
}, info) => {
  void faults
  test.skip(info.project.name !== 'desktop', 'This matrix includes phone and tablet sizes directly')
  test.setTimeout(90000)
  await page.route('**/api/context', (route) =>
    route.fulfill({
      json: {
        global: {
          at: Date.now(),
          bias: { BTC: { h4: 1, d1: -1 }, ETH: { h4: -1, d1: 1 } },
          fundingSkewPct: 0.001,
          cohort: { wallets: 150 },
          sources: { delta: 'failed', hyperliquid: 'ok' },
          session: 'new-york',
        },
        markets: ['BTC', 'ETH'].map((coin) => ({
          coin,
          smart: { netUsd: -285600000, longs: 16, shorts: 68 },
        })),
      },
    }),
  )
  const results = []
  for (const width of [320, 360, 768, 1024, 1440, 1920, 2300]) {
    await page.setViewportSize({ width, height: width === 320 ? 640 : 800 })
    for (const route of [
      '/overview',
      '/monitor',
      '/trades',
      '/signals?view=flat',
      '/scanners',
      '/chart',
      '/settings',
    ]) {
      await page.goto(route)
      await expect(page.locator('.main')).toBeVisible()
      await page.getByRole('heading', { level: 1 }).waitFor()
      await page.evaluate(() => document.fonts.ready)
      // Include delayed query renders and the sidebar's resize transition in this visual audit.
      await page.waitForTimeout(300)
      const metrics = await page.evaluate(() => ({
        overflow: document.documentElement.scrollWidth > innerWidth,
        sideways: [...document.querySelectorAll('.context-bar, .settings-nav, .table-wrap')]
          .filter((el) => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 2)
          .map((el) => el.className),
        clippedControls: [...document.querySelectorAll('.topbar button, .topbar input, .topbar select')]
          .filter((el) => {
            const r = el.getBoundingClientRect()
            return r.width > 0 && r.height > 0 && (r.right > innerWidth + 1 || r.left < -1)
          })
          .map((el) => el.getAttribute('aria-label') || el.textContent),
        nested: [...document.querySelectorAll('.main *')]
          .filter((el) => {
            const css = getComputedStyle(el)
            return (
              ['auto', 'scroll'].includes(css.overflowY) &&
              el.scrollHeight > el.clientHeight + 2 &&
              el.clientHeight > 0
            )
          })
          .map((el) => ({ cls: el.className, height: el.clientHeight, scroll: el.scrollHeight })),
      }))
      results.push({ width, route, ...metrics })
      if (route === '/monitor' || route === '/overview')
        await page.screenshot({ path: info.outputPath(`${route.slice(1)}-${width}.png`), fullPage: true })
    }
  }
  await info.attach('layout-audit', {
    body: JSON.stringify(results, null, 2),
    contentType: 'application/json',
  })
  expect(results.filter((r) => r.overflow)).toEqual([])
  expect(results.filter((r) => r.sideways.length)).toEqual([])
  expect(results.filter((r) => r.clippedControls.length)).toEqual([])
  expect(
    results.filter(
      (r) =>
        ['/overview', '/signals?view=flat'].includes(r.route) &&
        r.nested.some((n) => ['table-wrap', 'alerts-body'].includes(String(n.cls))),
    ),
  ).toEqual([])
  expect(writes).toEqual([])
})

test('the home signal preview is paged without an inner scroll trap', async ({
  page,
  writes,
  faults,
}, info) => {
  void faults
  await page.goto('/overview')
  const feed = page.locator('.alerts')
  await expect(feed.locator('.alert-card')).toHaveCount(info.project.name === 'phone' ? 3 : 5)
  await expect(feed.locator('.alert-card').first()).toContainText('Scanner 000')
  await feed.getByRole('button', { name: 'Next live signals page' }).click()
  await expect(feed.locator('.alert-card').first()).toContainText(
    info.project.name === 'phone' ? 'Scanner 003' : 'Scanner 005',
  )
  expect(await feed.locator('.alerts-body').evaluate((el) => el.scrollHeight <= el.clientHeight + 1)).toBe(
    true,
  )
  const order = await page.evaluate(() => {
    const positions = [...document.querySelectorAll('.panel')].find((el) =>
      el.textContent?.includes('Open positions, paper'),
    )
    return (
      !!positions &&
      !!(
        positions.compareDocumentPosition(document.querySelector('.home-research')!) &
        Node.DOCUMENT_POSITION_FOLLOWING
      )
    )
  })
  expect(order).toBe(true)
  expect(writes).toEqual([])
})

test('age updates do not remeasure table columns and wheel scrolling reaches the page', async ({
  page,
  faults,
  writes,
}, info) => {
  void faults
  test.skip(info.project.name !== 'desktop', 'Desktop table layout regression')
  await page.setViewportSize({ width: 2300, height: 1000 })
  await page.clock.install()
  await page.goto('/monitor')
  await expect(page.getByRole('gridcell')).toHaveCount(48)
  await page.evaluate(() => document.fonts.ready)
  await page.clock.runFor(1000)
  expect(
    await page
      .locator('.main th[data-key]')
      .evaluateAll(
        (headers) =>
          headers.length > 0 &&
          headers.every((header) => parseFloat((header as HTMLElement).style.minWidth) > 0),
      ),
  ).toBe(true)
  await page.evaluate(() => {
    const original = Element.prototype.getBoundingClientRect
    Object.assign(window, { tableMeasurements: 0 })
    Element.prototype.getBoundingClientRect = function () {
      if (this.tagName === 'TH') (window as unknown as { tableMeasurements: number }).tableMeasurements++
      return original.call(this)
    }
  })
  await page.clock.fastForward(3500)
  expect(
    await page.evaluate(() => (window as unknown as { tableMeasurements: number }).tableMeasurements),
  ).toBe(0)
  await page.goto('/signals?view=flat')
  await expect(page.locator('.main tbody tr')).toHaveCount(25)
  await page.locator('.main table').hover()
  const beforeScroll = await page.evaluate(() => window.scrollY)
  await page.mouse.wheel(0, 450)
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(beforeScroll + 100)
  expect(writes).toEqual([])
})
