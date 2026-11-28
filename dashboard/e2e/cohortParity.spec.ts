import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SignalReceipt, ChartCohort } from '../../shared/chartVerification'
import type { ScannerSource } from '../src/api/types'
import { test, expect } from './fixtures'
const T = Date.UTC(2026, 10, 12),
  M = 900000
const bars = Array.from({ length: 200 }, (_, i) => ({
  time: T + i * M,
  open: 100,
  high: 102,
  low: 99,
  close: 101,
  volume: 1000,
}))
const source = `//@version=6
indicator("Frozen reader", overlay=true)
plotshape(close > open, title="Buy", location=location.belowbar)
`
test('candidate/control use their own frozen reader and durable window; wrong cohorts cannot certify agreement', async ({
  page,
  faults,
  writes,
}, info) => {
  void faults
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vnedge-cohort-parity-'))
  try {
    const input = path.join(dir, 'input.json')
    writeFileSync(input, JSON.stringify({ source, bars: bars.slice(0, 199) }), { mode: 0o600 })
    execFileSync(
      process.execPath,
      ['--no-warnings', fileURLToPath(new URL('./cohortReceipt.mjs', import.meta.url)), input],
      { env: { ...process.env, VNEDGE_DATA_DIR: dir }, timeout: 15000, stdio: 'pipe' },
    )
    const data = JSON.parse(readFileSync(input + '.out.json', 'utf8')) as {
      cohorts: Array<ChartCohort & { id: string; role: string; label: string }>
      subjects: Record<string, ScannerSource>
      receipts: Record<string, SignalReceipt>
      windows: Record<string, { bars: typeof bars }>
    }
    const candidate = data.cohorts.find((c) => c.role === 'candidate')!,
      control = data.cohorts.find((c) => c.role === 'control')!
    expect(data.receipts[candidate.id].signals[0].side).toBe('short')
    expect(data.receipts[control.id].signals[0].side).toBe('long')
    const subjectId = (url: string) => decodeURIComponent(new URL(url).pathname.split('/')[3])
    await page.route('**/api/chart/cohorts?**', (r) => r.fulfill({ json: data.cohorts }))
    await page.route('**/api/scanners/*/source', (r) =>
      r.fulfill({ json: data.subjects[subjectId(r.request().url())] }),
    )
    await page.route('**/api/scanners/*/chart-receipt?**', (r) =>
      r.fulfill({ json: data.receipts[subjectId(r.request().url())] }),
    )
    await page.route('**/api/scanners/*/chart-window?**', (r) =>
      r.fulfill({ json: data.windows[subjectId(r.request().url())] }),
    )
    // The chart has advanced well past the saved cohort. Verification must use
    // its captured bar and exact old window, rather than substituting live bars.
    const liveBars = [
      ...bars,
      ...Array.from({ length: 20 }, (_, i) => ({ ...bars[0], time: T + (200 + i) * M })),
    ]
    await page.route('**/api/candles?**', (r) => r.fulfill({ json: liveBars }))
    await page.route('**/api/journal?**', (r) => {
      const q = new URL(r.request().url()).searchParams
      expect(q.get('book')).toBe('shadow')
      expect(q.get('scanner')).toMatch(/^plan:fixture-/)
      expect(q.get('scope')).toBe('plans')
      return r.fulfill({ json: { rows: [], total: 0, limit: 200, offset: 0 } })
    })
    await page.goto(`/chart?symbol=ETHUSD&tf=15m&cohort=${encodeURIComponent(candidate.id)}`)
    const picker = page.getByRole('combobox', { name: 'Shadow comparison cohort' }),
      panel = page.getByRole('region', { name: 'Chart versus bot signal checks' })
    await expect(picker).toHaveValue(candidate.id)
    await expect(page.getByRole('combobox', { name: 'Chart trade book' })).toHaveValue('shadow')
    await expect(page.getByRole('combobox', { name: 'Chart trade book' })).toBeDisabled()
    await expect(page.getByText('Recorded bot decisions', { exact: true })).toHaveCount(0)
    await expect(panel).toContainText('Closed-bar plots, alerts and labels agree; bot signals shown', {
      timeout: 25000,
    })
    await expect(panel).toContainText('entry short')
    await expect(panel).toContainText(candidate.signature)
    await picker.selectOption(control.id)
    await expect(panel).toContainText('entry long', { timeout: 25000 })
    await expect(panel).not.toContainText('entry short')
    await expect(panel).toContainText('Closed-bar plots, alerts and labels agree; bot signals shown')
    await page.screenshot({ path: info.outputPath('cohort-reader-agreement.png'), fullPage: true })
    data.receipts[candidate.id].cohort = { ...candidate, signature: 'wrong-cohort' }
    await page.goto(`/chart?symbol=ETHUSD&tf=15m&cohort=${encodeURIComponent(candidate.id)}`)
    await expect(panel).toContainText('Comparison cohort differs or is unverified', { timeout: 25000 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    expect(writes).toEqual([])
    await page.screenshot({ path: info.outputPath('cohort-reader-verification.png'), fullPage: true })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
