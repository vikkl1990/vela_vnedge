import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildLadder, distancePct } from '../src/lib/ladder.ts'

test('the ladder is centred on the spread, with size shares, running totals and imbalance', () => {
  const l = buildLadder({
    bids: [
      { price: 99.9, size: 30 },
      { price: 100, size: 10 },
      { price: 99.8, size: 60 },
    ],
    asks: [
      { price: 100.2, size: 20 },
      { price: 100.1, size: 5 },
      { price: 100.3, size: 0 }, // an empty level is not a level
    ],
  })!
  assert.deepEqual(
    l.asks.map((r) => r.price),
    [100.2, 100.1],
    'asks run down to the best ask',
  )
  assert.deepEqual(
    l.bids.map((r) => r.price),
    [100, 99.9, 99.8],
  )
  assert.deepEqual([l.bid, l.ask], [100, 100.1])
  assert.equal(+l.spreadBps.toFixed(2), 10)
  assert.deepEqual(
    l.bids.map((r) => r.cumulative),
    [10, 40, 100],
  )
  assert.equal(l.asks[0].cumulative, 25, 'the far ask carries the total resting at or better than it')
  assert.equal(l.bids[2].share, 1, 'the largest level shown is the full bar')
  assert.equal(+l.imbalance.toFixed(2), 0.6, '100 bid against 25 ask')
  assert.equal(
    buildLadder({ bids: [{ price: 100, size: 1 }], asks: [{ price: 100, size: 1 }] }),
    null,
    'crossed',
  )
  assert.equal(buildLadder({ bids: [], asks: [{ price: 100, size: 1 }] }), null)
  assert.equal(buildLadder(null), null)
  assert.equal(
    buildLadder(
      {
        bids: [
          { price: 99, size: 1 },
          { price: 98, size: 1 },
        ],
        asks: [{ price: 100, size: 1 }],
      },
      1,
    )!.bids.length,
    1,
  )
})

test('distance from the mark is signed and unknown without both prices', () => {
  assert.equal(+distancePct(99, 100)!.toFixed(2), -1)
  assert.equal(+distancePct(101.5, 100)!.toFixed(2), 1.5)
  assert.equal(distancePct(null, 100), null)
  assert.equal(distancePct(99, 0), null)
})
