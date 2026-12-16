import { test, expect } from './fixtures'

test('desk follows confirmed STRAT levels and displays independent order receipts across sizes', async ({
  page,
  writes,
  faults,
}) => {
  void faults
  const scannerId = 'strat-trap-vwap-engine-author-native',
    tf = '5m',
    symbol = 'ETHUSD',
    span = 300000
  await page.route('**/api/config', (r) =>
    r.fulfill({
      json: {
        runtimeProfile: 'eth-scalping',
        execution: { mode: 'paper' },
        paper: {},
        symbols: [symbol],
        timeframes: ['1m', '3m', '5m', '15m', '30m'],
        incubator: { paperOnlyCells: [{ symbol, tf }] },
        scanners: {
          [scannerId]: { enabled: true, inputs: { entryModeInput: 'Both' }, pairs: [{ symbol, tf }] },
        },
      },
    }),
  )
  await page.route('**/api/markets', (r) =>
    r.fulfill({ json: [{ symbol, tickSize: 0.05, contractValue: 0.01, description: 'ETH' }] }),
  )
  await page.route('**/api/paper/eth/frame-timing', (r) => {
    const at = Math.floor(Date.now() / 1800000) * 1800000 + 12000
    return r.fulfill({
      json: {
        at,
        frames: ['1m', '3m', '5m', '15m', '30m'].map((tf) => ({
          tf,
          closeAt: at - 12000,
          assigned: 1,
          timed: 1,
          firstStartMs: 258,
          maxQueueMs: 17,
        })),
        overlap: { closeAt: at - 12000, due: 5, peak: 5 },
      },
    })
  })
  await page.route('**/api/paper/eth/live?**', (r) => {
    const at = Date.now(),
      closeAt = Math.floor(at / span) * span,
      barTime = closeAt - span
    const message = JSON.stringify({
      ind: 'STRAT',
      v: '1.9.0',
      action: 'setup_bull',
      trig: 1401,
      stop: 1390,
      tf: '5',
      sym: symbol,
      expiryBars: 3,
      setupTime: barTime,
      pattern: '2-1-2 Cont',
    })
    return r.fulfill({
      json: {
        at,
        tf,
        closeAt,
        rows: [
          {
            scannerId,
            source: 'live',
            completedAt: at,
            quiet: null,
            decisions: [],
            lastFill: null,
            contexts: [
              {
                scannerId,
                tf,
                symbol,
                barTime,
                at,
                id: 131,
                kind: 'info',
                label: 'Author context',
                action: 'info',
                message,
              },
            ],
          },
        ],
      },
    })
  })
  await page.route('**/api/paper/eth/lifecycle?**', (r) => {
    expect(new URL(r.request().url()).searchParams.get('tf')).toBe(tf)
    const at = Date.now()
    return r.fulfill({
      json: {
        tf,
        at,
        rows: [
          {
            id: 55,
            scannerId,
            scannerName: 'STRAT Trap & VWAP',
            side: 'short',
            kind: 'entry',
            stage: 'closed',
            setup: { id: 53, at: at - 2 * span, trigger: 1410, stop: 1415 },
            at: at - span,
            action: 'opened',
            positionId: 9,
            message: '{"action":"trigger_bear","fallback":true}',
            net: 1.58,
            fills: [
              {
                id: 91,
                at: at - span + 1500,
                price: 1409.75,
                reason: 'entry',
                receipt: 'depth',
                qty: 10,
                fee: 0.083,
              },
              { id: 92, at: at - 3000, price: 1393.1, reason: 'tp3', receipt: null, qty: 10, fee: 0 },
            ],
          },
        ],
      },
    })
  })
  await page.route('**/api/scanners/*/chart-receipt?**', (r) => {
    const close = Math.floor(Date.now() / span) * span
    return r.fulfill({
      json: {
        scannerId,
        symbol,
        tf,
        barTime: close - span,
        at: close,
        inputs: { entryModeInput: 'Both', vnPaperState: 1 },
      },
    })
  })
  await page.goto('/eth-scalping?tf=5m')
  const area = page.getByRole('region', { name: 'Signal lifecycle' })
  await expect(area).toContainText('Long armed')
  await expect(area).toContainText('Pattern after failed trap')
  await expect(area).toContainText('Filled 1,409.75')
  await expect
    .poll(async () => {
      await page.evaluate(() =>
        window.dispatchEvent(
          new CustomEvent('fixture-sse', {
            detail: { name: 'tick', data: { symbol: 'ETHUSD', price: 1402, time: Date.now() } },
          }),
        ),
      )
      return area.innerText()
    })
    .toContain('Crossed')
  await area.getByText('Fills & fees', { exact: false }).first().click()
  await expect(area).toContainText('depth')
  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 })
    expect(
      await area.evaluate(
        (e) => e.scrollWidth <= e.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true)
  }
  await page.getByRole('link', { name: 'Signal lifecycle ↗' }).click()
  await expect(page).toHaveURL(/eth-scalping\/lifecycle\?tf=5m$/)
  await expect(page.getByRole('region', { name: 'STRAT Paper sync' })).toContainText('At scan · Flat')
  await expect(page.getByRole('region', { name: 'Willy scanner coverage' })).toContainText('1 assigned')
  await expect(area).toContainText('Pattern after failed trap')
  const frames = page.getByRole('region', { name: 'Timeframe activity' })
  await expect(frames).toContainText('5 frames ran in parallel')
  await expect(frames.getByRole('link')).toHaveCount(5)
  await expect(frames.locator('[aria-current=page]')).toContainText('5m')
  const halfHour = frames.getByRole('link', { name: /^30m/ })
  await expect(halfHour).toHaveAttribute('href', '/eth-scalping/lifecycle?tf=30m')
  await expect(halfHour).toContainText('+258ms')
  await expect(halfHour).toContainText('17ms')
  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 })
    expect(
      await frames.evaluate(
        (e) => e.scrollWidth <= e.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true)
  }
  expect(writes).toEqual([])
})
