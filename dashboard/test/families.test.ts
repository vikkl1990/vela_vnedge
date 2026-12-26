import { test } from 'node:test'
import assert from 'node:assert/strict'
import { familyTotals, moveMark, moveOutcome } from '../src/lib/families.ts'

const cell = (over: object = {}) => ({ entries: 0, exits: 0, info: 0, taken: 0, last: null, ...over })
const last = (kind: string, side: string | null, action: string) => ({ at: 1, kind, side, action })

test('a cell marks its last move with a shape and a word', () => {
  assert.deepEqual(moveMark(cell()), { text: '·', tone: '' })
  assert.deepEqual(moveMark(cell({ last: last('entry', 'long', 'opened') })), {
    text: '▲ long',
    tone: 'gain',
  })
  assert.deepEqual(moveMark(cell({ last: last('entry', 'short', 'rejected:x') })), {
    text: '▼ short',
    tone: 'loss',
  })
  assert.deepEqual(moveMark(cell({ last: last('exit', 'long', 'closed') })), { text: '■ exit', tone: '' })
  assert.deepEqual(moveMark(undefined), { text: '·', tone: '' })
})

test('the outcome says whether the last entry was taken, recorded only or refused', () => {
  assert.equal(moveOutcome(cell({ last: last('entry', 'long', 'opened') })), 'Taken')
  assert.equal(moveOutcome(cell({ last: last('entry', 'long', 'pending:limit') })), 'Taken')
  assert.equal(
    moveOutcome(
      cell({ last: last('entry', 'long', 'rejected:record only: this scanner is recorded, not traded') }),
    ),
    'Recorded, not traded',
  )
  assert.equal(
    moveOutcome(cell({ last: last('entry', 'short', 'rejected:risk regime: ATR 0.05% < 0.3%') })),
    'Not taken: risk regime: ATR 0.05% < 0.3%',
  )
  assert.equal(moveOutcome(cell({ last: last('exit', 'long', 'ignored:no position') })), 'Exit signal')
  assert.equal(moveOutcome(cell()), 'No entry or exit signal in this period')
})

test('tab totals count scanners, those that signalled, and entries', () => {
  const list = [
    {
      id: 'a',
      name: 'A',
      recordOnly: true,
      frames: ['1m', '5m'],
      cells: { '1m': cell({ entries: 3 }), '5m': cell({ info: 9 }) },
    },
    {
      id: 'b',
      name: 'B',
      recordOnly: false,
      frames: ['1m'],
      cells: { '1m': cell({ entries: 2, taken: 1, exits: 1 }) },
    },
    { id: 'c', name: 'C', recordOnly: true, frames: ['1m'], cells: { '1m': cell({ info: 4 }) } },
  ]
  assert.deepEqual(familyTotals(list), { scanners: 3, active: 2, entries: 5, taken: 1 })
  assert.deepEqual(familyTotals(undefined), { scanners: 0, active: 0, entries: 0, taken: 0 })
})
