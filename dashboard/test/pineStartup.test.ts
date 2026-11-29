import test from 'node:test'
import assert from 'node:assert/strict'
import { pineStartup } from '../src/chart/pineStartup.ts'

test('one failed registration can retry, concurrent callers share, and a successful load stays cached', async () => {
  let calls = 0
  const failures: boolean[] = []
  const retry = pineStartup(
    async () => {
      if (++calls === 1) throw Error('registration')
    },
    {
      active: () => true,
      failed: (_e, final) => failures.push(final),
      delays: [5],
    },
  )
  try {
    await Promise.all([retry.run(), retry.run()])
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(calls, 2)
    await retry.run()
    assert.equal(calls, 2)
    assert.deepEqual(failures, [false])
  } finally {
    retry.stop()
  }
})
test('stopping cancels retries; exhaustion allows a new explicit selection', async () => {
  let calls = 0,
    active = true
  const final: boolean[] = []
  const retry = pineStartup(
    async () => {
      calls++
      throw Error('import')
    },
    {
      active: () => active,
      failed: (_e, exhausted) => final.push(exhausted),
      delays: [],
    },
  )
  await retry.run()
  await retry.run()
  assert.equal(calls, 2)
  assert.deepEqual(final, [true, true])
  active = false
  await retry.run()
  assert.equal(calls, 2)
  retry.stop()
  active = true
  await retry.run()
  assert.equal(calls, 2)
  const stopped = pineStartup(
    async () => {
      calls++
      throw Error('worker')
    },
    { active: () => true, failed: () => {}, delays: [5] },
  )
  await stopped.run()
  stopped.stop()
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(calls, 3)
})
