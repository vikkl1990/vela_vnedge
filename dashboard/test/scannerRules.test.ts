import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ScannerContractDetail } from '../../shared/scannerContracts.ts'
import { deskExit, ruleSummary } from '../src/lib/scannerRules.ts'

const detail = (over: Partial<ScannerContractDetail['author']> = {}, exitMode = 'both') =>
  ({
    summary: { intent: 'Adaptive  MACD idea.' },
    author: {
      entries: [
        { side: 'long', marker: 'Bull', condition: 'MACD crosses over signal.' },
        { side: 'long', marker: 'Bull shape', condition: 'macd crosses over signal.' },
        { side: 'long', marker: 'Long', condition: 'Same crossover as above.' },
        { side: 'short', marker: 'Bear' },
      ],
      stop: { has: false, how: 'none' },
      targets: { has: true, how: 'projected D' },
      exit: { has: false, how: 'none; opposite signal only' },
      ...over,
    },
    policy: { exitMode },
  }) as unknown as ScannerContractDetail

test('conditions are split by side, deduplicated, and fall back to the marker', () => {
  const r = ruleSummary(detail())
  assert.deepEqual(r.long, ['MACD crosses over signal.'])
  assert.deepEqual(r.short, ['Bear'])
  assert.equal(r.idea, 'Adaptive MACD idea.')
})
test('a script without a stop says the desk sets its own; a declared target is quoted', () => {
  const r = ruleSummary(detail())
  assert.match(r.stop, /desk sets its own stop/)
  assert.equal(r.target, 'Projected D')
  assert.equal(r.exit, 'None; opposite signal only')
})
test('desk exit follows the exit mode, and record-only scanners have none', () => {
  assert.match(deskExit('levels', false), /levels only/)
  assert.match(deskExit('script', false), /signal only/)
  assert.match(deskExit('both', false), /whichever comes first/)
  assert.match(ruleSummary(detail({}, 'both'), true).desk, /Record only/)
})
test('an unreviewed intent is left blank and missing entries give empty lists', () => {
  const d = detail({ entries: [] })
  d.summary.intent = 'Source intent requires review.'
  const r = ruleSummary(d)
  assert.equal(r.idea, '')
  assert.deepEqual([r.long, r.short], [[], []])
})
