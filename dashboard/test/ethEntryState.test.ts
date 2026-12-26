import { test } from 'node:test'
import assert from 'node:assert/strict'
import { frameEntryLine, frameEntryNote, frameEntryState } from '../src/lib/ethEntryState.ts'

const row = (scannerId: string, tf: string, paused = false) => ({
  scannerId,
  name: scannerId,
  tf,
  scheduled: true,
  held: null,
  paused,
})
const rows = [
  row('a', '1m', true),
  row('b', '1m', true),
  row('a', '15m'),
  row('b', '15m', true),
  row('a', '30m'),
]
const limit = { frames: ['15m', '30m'], waitMs: 30000 }

test('a frame states an order style only when a scanner can still enter', () => {
  assert.equal(frameEntryState(undefined, '1m'), null)
  assert.match(
    frameEntryLine('1m', frameEntryState(rows, '1m'), limit),
    /paused by the operator \(all 2 scanners\)/,
  )
  assert.doesNotMatch(frameEntryLine('1m', frameEntryState(rows, '1m'), limit), /market order/)
  assert.equal(
    frameEntryLine('4h', frameEntryState(rows, '4h'), limit),
    'No scanner is assigned to 4h: nothing can enter on this frame',
  )
  assert.equal(
    frameEntryLine('15m', frameEntryState(rows, '15m'), limit),
    'Entries on 15m: resting limit, cancelled unfilled after 30 s · 1 of 2 scanners paused',
  )
  assert.equal(
    frameEntryLine('30m', frameEntryState(rows, '30m'), limit),
    'Entries on 30m: resting limit, cancelled unfilled after 30 s',
  )
  assert.equal(frameEntryLine('30m', frameEntryState(rows, '30m'), null), 'Entries on 30m: market order')
})

test('frame tiles flag only the frames that cannot fully enter', () => {
  assert.deepEqual(
    ['1m', '15m', '30m', '4h'].map((tf) => frameEntryNote(frameEntryState(rows, tf))),
    ['entries paused', '1 paused', '', 'no scanners'],
  )
})
