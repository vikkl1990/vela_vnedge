import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rewardLabel, skippedLabel } from '../src/lib/selectorNote.ts'

test('a decision row shows reward after costs and, only for a refused signal, what it went on to do', () => {
  assert.equal(rewardLabel({ reward: 2.636, outcome: null, outcomeR: null }), '2.6R')
  assert.equal(rewardLabel({ reward: -0.42, outcome: null, outcomeR: null }), '−0.4R')
  assert.equal(rewardLabel({ reward: null, outcome: null, outcomeR: null }), '–')
  assert.equal(rewardLabel(undefined), '–')
  const stop = { reward: 1, outcome: 'stop', outcomeR: -1 }
  assert.equal(skippedLabel(stop, false), 'Not taken · hit its stop (−1.0R)')
  assert.equal(skippedLabel(stop, true), '', 'a taken signal has a real result instead')
  assert.equal(
    skippedLabel({ reward: 1, outcome: 'target', outcomeR: 1 }, false),
    'Not taken · reached its first target (1.0R after fees)',
  )
  // A target closer than the fees: reached, and still a loss.
  assert.equal(
    skippedLabel({ reward: -0.48, outcome: 'target', outcomeR: -0.48 }, false),
    'Not taken · reached its first target (−0.5R after fees)',
  )
  assert.equal(
    skippedLabel({ reward: 1, outcome: 'expired', outcomeR: 0.02 }, false),
    'Not taken · neither level in 4 h (0.0R)',
  )
  assert.equal(
    skippedLabel({ reward: 1, outcome: 'unknown', outcomeR: null }, false),
    'Not taken · outcome unknown',
  )
  assert.equal(skippedLabel({ reward: 1, outcome: null, outcomeR: null }, false), '', 'still being followed')
})
