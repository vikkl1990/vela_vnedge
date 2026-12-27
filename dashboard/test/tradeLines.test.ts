import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  defaultDraft,
  draftLines,
  draftRefusal,
  draftReward,
  menuItems,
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

test('a position draws a locked entry, a draggable stop and only targets that can still fill', () => {
  const lines = positionLines(pos, 1)
  assert.deepEqual(
    lines.map((l) => [l.id, l.label, l.draggable, l.align]),
    [
      ['pos:7:entry', '#7 long', false, 'center'],
      ['pos:7:sl', '#7 stop', true, 'center'],
      ['pos:7:tp:1', '#7 T2', true, 'center'],
    ],
  )
  // Neighbouring positions put their labels in different places along the line.
  assert.deepEqual(
    [0, 1, 2, 3].map((slot) => positionLines(pos, slot)[0].align),
    ['right', 'center', 'left', 'right'],
  )
})

test('a right-click offers a ticket with its stop there, or a level for the open ticket', () => {
  assert.deepEqual(menuItems(1494, 1500, null), [
    { label: 'New long · stop 1494', draft: { side: 'long', sl: 1494, tp: [1506, 1512] } },
  ])
  assert.deepEqual(menuItems(1503, 1500, null)[0].draft, { side: 'short', sl: 1503, tp: [1497, 1494] })
  assert.deepEqual(menuItems(1500.01, 1500, null), [])
  assert.deepEqual(menuItems(1494, undefined, null), [])
  const d = { side: 'long' as const, sl: 1494, tp: [1506, 1512] }
  assert.deepEqual(menuItems(1496, 1500, d), [{ label: 'Stop at 1496', draft: { ...d, sl: 1496 } }])
  assert.deepEqual(
    menuItems(1508, 1500, d).map((i) => [i.label, i.draft.tp]),
    [
      ['Target 1 at 1508', [1508, 1512]],
      ['Target 2 at 1508', [1506, 1508]],
    ],
  )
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
