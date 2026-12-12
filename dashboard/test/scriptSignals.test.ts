import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ScriptLifecycle, ScriptSignal } from '../src/api/types'
import {
  MAX_SIGNAL_MARKS,
  SCRIPT_SIGNALS_GROUP,
  newestScriptSignals,
  scriptSignalMarks,
  showsScriptSignals,
  signalLevels,
  signalTitle,
} from '../src/chart/scriptSignals.ts'

const T = Date.UTC(2026, 10, 12)
const signal = (patch: Partial<ScriptSignal> = {}): ScriptSignal => ({
  kind: 'entry',
  side: 'long',
  time: T,
  price: 3401.5,
  stop: 3390.25,
  targets: [3411, 3421],
  score: 62,
  label: 'Buy',
  exitType: null,
  ...patch,
})
const reply = (patch: Partial<ScriptLifecycle> = {}): ScriptLifecycle => ({
  scannerId: 'precision-sniper',
  sourceScannerId: 'precision-sniper',
  symbol: 'ETHUSD',
  tf: '5m',
  status: 'ok',
  reason: null,
  from: T,
  through: T + 300_000,
  bars: 2,
  trades: [],
  ...patch,
})
const trade = {
  id: 'a',
  side: 'long' as const,
  entryTime: T,
  entryPrice: 1,
  stop: 0.5,
  targets: [2, 3, 4] as [number, number, number],
  score: null,
  events: [],
  exit: null,
}
const ctx = { scannerId: 'precision-sniper', title: 'Precision Sniper', tf: '5m' }

test('a configured reading is shown as signals; an author lifecycle is not', () => {
  assert.equal(showsScriptSignals(undefined), false)
  assert.equal(showsScriptSignals(reply({ status: 'unsupported', reader: 'configured' })), false)
  assert.equal(showsScriptSignals(reply({ reader: 'configured', signals: [] })), true)
  assert.equal(showsScriptSignals(reply({ reader: 'author', signals: [signal()], trades: [trade] })), false)
  // An older server sends neither field: the lifecycle table stays.
  assert.equal(showsScriptSignals(reply()), false)
  // Signals with no folded trade are still worth showing, whatever the reader is called.
  assert.equal(showsScriptSignals(reply({ reader: 'author', signals: [signal()] })), true)
})

test('marks carry side, levels, label and the not-a-bot-fill note in their own group', () => {
  const marks = scriptSignalMarks(
    [
      signal(),
      signal({ side: 'short', time: T + 300_000, targets: [], score: null, label: '' }),
      signal({ kind: 'exit', side: 'long', time: T + 600_000, price: null, stop: null, exitType: 'tp1' }),
      signal({ side: null, time: T + 900_000 }),
    ],
    ctx,
  )
  assert.equal(marks.length, 4)
  assert.ok(marks.every((m) => m.group === SCRIPT_SIGNALS_GROUP))
  assert.deepEqual(
    marks.map((m) => m.glyph.letter),
    ['▲', '▼', '×', 'e'],
  )
  assert.deepEqual(
    marks.map((m) => m.time),
    [T, T + 300_000, T + 600_000, T + 900_000],
  )
  assert.equal(new Set(marks.map((m) => m.id)).size, 4)
  assert.equal(marks[0].title, 'Script long entry · Precision Sniper · 5m')
  assert.equal(
    marks[0].tooltip,
    [
      'SCRIPT SIGNAL · Precision Sniper · 5m',
      'long entry',
      'price 3,401.5 · stop 3,390.25 · targets 3,411 / 3,421 · score 62',
      'Label: Buy',
      'Script-reported · not a bot fill',
    ].join('\n'),
  )
  // Nothing is invented: a missing stop is said to be missing, missing targets are not listed.
  assert.match(marks[1].tooltip!, /short entry\nprice 3,401.5 · stop 3,390.25\nScript-reported/)
  assert.match(marks[2].tooltip!, /long exit · tp1\nprice not reported · targets 3,411 \/ 3,421 · score 62/)
  assert.equal(marks[2].glyph.color !== marks[0].glyph.color, true)
  assert.ok(marks.every((m) => m.tooltip!.endsWith('Script-reported · not a bot fill')))
})

test('titles and levels read plainly', () => {
  assert.equal(signalTitle(signal({ side: null })), 'entry')
  assert.equal(signalTitle(signal({ kind: 'exit', exitType: null })), 'long exit')
  assert.equal(
    signalLevels(signal({ stop: null, targets: [3411], score: null })),
    'price 3,401.5 · stop not reported · target 3,411',
  )
})

test('only the newest marks are drawn and malformed rows are skipped', () => {
  const many = Array.from({ length: MAX_SIGNAL_MARKS + 25 }, (_, i) => signal({ time: T + i * 60_000 }))
  const marks = scriptSignalMarks(many, ctx)
  assert.equal(marks.length, MAX_SIGNAL_MARKS)
  assert.equal(marks[0].time, T + 25 * 60_000)
  assert.equal(
    scriptSignalMarks([signal({ time: Number.NaN }), { ...signal(), kind: 'info' as 'entry' }], ctx).length,
    0,
  )
})

test('the table lists the newest signals first without reordering the reply', () => {
  const list = [signal({ time: T }), signal({ time: T + 2 }), signal({ time: T + 1 })]
  assert.deepEqual(
    newestScriptSignals(list, 2).map((s) => s.time),
    [T + 2, T + 1],
  )
  assert.deepEqual(
    list.map((s) => s.time),
    [T, T + 2, T + 1],
  )
})
