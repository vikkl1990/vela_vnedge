import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decisionRefreshKeys } from '../src/sse/decisionRefresh.ts'

test('delayed fills and cancellations refresh decisions without waiting for a new signal', () => {
  for (const event of ['signal', 'order', 'pending', 'trade', 'position']) {
    const keys = decisionRefreshKeys(event, 'opened').flat()
    for (const key of ['signals', 'signal-activity', 'scanners', 'incubator']) assert.ok(keys.includes(key))
  }
  assert.deepEqual(decisionRefreshKeys('position', 'updated'), [])
  assert.deepEqual(decisionRefreshKeys('tick'), [])
})

test('ETH desk updates signals and fills even after delayed decisions, without polling on every price', () => {
  for (const cause of ['order', 'pending', 'trade', 'position', 'accounting']) {
    const keys = decisionRefreshKeys(cause, 'opened').map((k) => k.join('/'))
    for (const view of ['eth-paper/live', 'eth-paper/fills', 'eth-paper/performance', 'eth-scalping/journal'])
      assert.ok(keys.includes(view))
  }
  const keys = decisionRefreshKeys('signal').map((k) => k.join('/'))
  for (const view of ['eth-paper/decisions', 'eth-paper/gates', 'eth-scalping/signals', 'eth-paper/live'])
    assert.ok(keys.includes(view))
  assert.ok(!keys.includes('eth-paper/fills'))
})
