import { test } from 'node:test'
import assert from 'node:assert/strict'
import { contextNote, costly } from '../src/lib/signalContext.ts'

test('the note names the stop, the fee share, the hour and the direction against the signal', () => {
  const c = { stopBps: 13.9, feeShare: 0.849, volBps: 3.2, moveBps: -40 }
  assert.equal(contextNote(c, 'long'), 'stop 14 bps · fees 85% of risk · quiet hour · against the hour')
  assert.equal(
    contextNote({ ...c, volBps: 9, moveBps: -40 }, 'short'),
    'stop 14 bps · fees 85% of risk · active hour · with the hour',
  )
  assert.equal(
    contextNote({ stopBps: 7.64, feeShare: 1.54, volBps: 6, moveBps: 2 }, 'long'),
    'stop 7.6 bps · fees 154% of risk · ordinary hour · flat hour',
  )
})

test('missing parts are left out, and nothing recorded gives an empty note', () => {
  assert.equal(contextNote(undefined, 'long'), '')
  assert.equal(contextNote({ stopBps: null, feeShare: null, volBps: null, moveBps: null }, 'long'), '')
  assert.equal(contextNote({ stopBps: null, feeShare: null, volBps: 8, moveBps: 30 }, null), 'active hour')
})

test('a trade is costly when fees take half the risk or more', () => {
  assert.equal(costly({ stopBps: 20, feeShare: 0.59, volBps: null, moveBps: null }), true)
  assert.equal(costly({ stopBps: 60, feeShare: 0.2, volBps: null, moveBps: null }), false)
  assert.equal(costly(undefined), false)
})
