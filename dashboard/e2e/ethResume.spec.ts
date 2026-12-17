import { test, expect } from './fixtures'

test('ETH operator pause and resume use the manual-only route and respect an active loss limit', async ({
  page,
  faults,
}) => {
  void faults
  await page.route('**/api/config', (r) =>
    r.fulfill({
      json: {
        runtimeProfile: 'eth-scalping',
        execution: { mode: 'paper' },
        paper: {},
        symbols: ['ETHUSD'],
        timeframes: ['1m', '3m', '5m', '15m', '30m'],
        scanners: {},
      },
    }),
  )
  let paused = false,
    limited = false
  const calls: string[] = []
  const state = () => ({
    enabled: true,
    halted: paused || limited,
    manualHalt: paused ? { at: Date.now(), reason: 'operator pause' } : null,
    day: { tripped: limited },
    week: { tripped: false },
  })
  await page.route('**/api/risk', (r) => r.fulfill({ json: state() }))
  await page.route('**/api/risk/*', (r) => {
    const path = new URL(r.request().url()).pathname
    calls.push(path)
    if (path === '/api/risk/kill') {
      expect(r.request().postDataJSON().closeAll).toBe(false)
      paused = true
    } else if (path === '/api/risk/resume') paused = false
    else return r.fulfill({ status: 409, json: { error: 'blocked' } })
    return r.fulfill({ json: state() })
  })
  await page.goto('/eth-scalping?tf=5m')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('Pause entries').click()
  await button('Pause').click()
  await button('Resume entries').click()
  await button('Resume').click()
  await expect(button('Pause entries')).toBeEnabled()
  limited = true
  await page.reload()
  await expect(button('Loss limit active')).toBeDisabled()
  await expect(page.getByText(/Daily loss limit active/)).toBeVisible()
  expect(calls).toEqual(['/api/risk/kill', '/api/risk/resume'])
})
