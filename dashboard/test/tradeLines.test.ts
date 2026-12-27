import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  defaultDraft,
  draftLines,
  draftRefusal,
  draftReward,
  moveRefusal,
  parseMove,
  pendingLines,
  positionLines,
  toTick,
} from '../src/lib/tradeLines.ts'

const pos = {
  id: 7,
  side: 'long',
  entryPrice: 100,
  sl: 99,
  tp: [101, 102, 103],
  tpHit: [true, false, false],
  legs: [1, 1, 0],
} as never

test('a position draws a locked entry, a draggable stop and only unfilled targets', () => {
  const lines = positionLines(pos)
  assert.deepEqual(
    lines.map((l) => [l.id, l.draggable]),
    [
      ['pos:7:entry', false],
      ['pos:7:sl', true],
      ['pos:7:tp:1', true],
      ['pos:7:tp:2', false],
    ],
  )
  assert.match(lines[3].label, /no size/)
})

test('a pending entry draws only when it rests at a price', () => {
  const lines = pendingLines([
    { id: 3, side: 'short', pending: { price: 1500.5 } },
    { id: 4, side: 'long', pending: { price: null } },
  ])
  assert.deepEqual(
    lines.map((l) => l.id),
    ['pend:3'],
  )
  assert.equal(lines[0].draggable, false)
})

test('a dragged line maps to its order, and a locked one to nothing', () => {
  assert.deepEqual(parseMove('pos:7:sl', 99.5), { kind: 'stop', positionId: 7, price: 99.5 })
  assert.deepEqual(parseMove('pos:7:tp:1', 102.5), { kind: 'target', positionId: 7, index: 1, price: 102.5 })
  assert.deepEqual(parseMove('draft:tp:1', 5), { kind: 'draft', field: 'tp', index: 1, price: 5 })
  assert.equal(parseMove('pos:7:entry', 100), null)
  assert.equal(parseMove('pend:3', 100), null)
  assert.equal(parseMove('pos:7:sl', NaN), null)
})

test('a stop only tightens and a target keeps its place', () => {
  assert.match(moveRefusal(pos, { kind: 'stop', positionId: 7, price: 98 }, 100.5)!, /towards the price/)
  assert.match(moveRefusal(pos, { kind: 'stop', positionId: 7, price: 100.6 }, 100.5)!, /through the current/)
  assert.equal(moveRefusal(pos, { kind: 'stop', positionId: 7, price: 99.6 }, 100.5), null)
  assert.match(moveRefusal(pos, { kind: 'target', positionId: 7, index: 0, price: 101.5 }, 100.5)!, /filled/)
  assert.match(moveRefusal(pos, { kind: 'target', positionId: 7, index: 1, price: 103.5 }, 100.5)!, /inside/)
  assert.equal(moveRefusal(pos, { kind: 'target', positionId: 7, index: 1, price: 102.4 }, 100.5), null)
})

test('a new ticket starts on the tick with a 1:1 first target, and is checked before sending', () => {
  const d = defaultDraft('short', 1500, 0.05)
  assert.deepEqual(d, { side: 'short', sl: 1506, tp: [1494, 1488] })
  assert.equal(draftRefusal(d, 1500), null)
  assert.equal(draftReward(d, 1500), 1)
  assert.match(draftRefusal({ ...d, sl: 1490 }, 1500)!, /wrong side/)
  assert.match(draftRefusal({ ...d, tp: [1488, 1494] }, 1500)!, /in order/)
  assert.match(draftRefusal(d, undefined)!, /No live price/)
  assert.deepEqual(
    draftLines(d).map((l) => l.id),
    ['draft:sl', 'draft:tp:0', 'draft:tp:1'],
  )
  assert.equal(toTick(1500.03, 0.05), 1500.05)
})
