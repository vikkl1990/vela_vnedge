import { test } from 'node:test'
import assert from 'node:assert/strict'
import { familyTotals, moveMark, moveOutcome, orderScanners, scoreText } from '../src/lib/families.ts'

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

test('a score shows its average after costs and its sample, and is not coloured when too thin', () => {
  assert.deepEqual(scoreText(undefined).text, '–')
  const good = scoreText({ scannerId: 'a', n: 40, meanBps: 6.23, winRate: 55, thin: false })
  assert.deepEqual([good.text, good.tone], ['+6.2 bps · 40', 'gain'])
  assert.equal(good.title, '40 entries · 55% finished above the cost')
  const bad = scoreText({ scannerId: 'a', n: 40, meanBps: -12.86, winRate: 31, thin: false })
  assert.deepEqual([bad.text, bad.tone], ['−12.9 bps · 40', 'loss'])
  const thin = scoreText({ scannerId: 'a', n: 3, meanBps: 80, winRate: 100, thin: true })
  assert.deepEqual([thin.text, thin.tone], ['+80.0 bps · 3', ''])
  assert.match(thin.title, /too few to judge/)
})

test('best score first puts thin samples after real ones and unscored scanners last', () => {
  const sc = (id: string) => ({ id, name: id, recordOnly: true, frames: [], blocked: {}, cells: {} })
  const list = [sc('a'), sc('b'), sc('c'), sc('d')]
  const scores = new Map([
    ['a', { scannerId: 'a', n: 30, meanBps: -4, winRate: 40, thin: false }],
    ['b', { scannerId: 'b', n: 2, meanBps: 90, winRate: 100, thin: true }],
    ['c', { scannerId: 'c', n: 30, meanBps: 3, winRate: 52, thin: false }],
  ])
  assert.deepEqual(
    orderScanners(list, scores, true).map((s) => s.id),
    ['c', 'a', 'b', 'd'],
  )
  assert.deepEqual(
    orderScanners(list, scores, false).map((s) => s.id),
    ['a', 'b', 'c', 'd'],
  )
})
