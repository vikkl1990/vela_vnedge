import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planCapital, fundedAfterSettlement, type CapitalDemand } from './ethDynamicCapital.ts';
const lot = {
  id: 1,
  entryAt: 100,
  frameMs: 60000,
  original: 17,
  remaining: 17,
  reduced: 0,
  marginEach: 3,
  netEach: 0.09,
  riskEach: 0.2,
};
const demand: CapitalDemand = {
  rule: 'demand',
  at: 60100,
  side: 'long',
  independentPaper: true,
  available: 50.12,
  ticket: 50.44,
  long: 0,
  short: 662,
  confirmations: 1,
  donors: [lot],
};
test('the last fraction of a dollar requires one real contract, no change to the rest', () => {
  assert.deepEqual(planCapital(demand), [{ id: 1, qty: 1 }]);
  assert.deepEqual(planCapital({ ...demand, available: 50.44 }), []);
  assert.equal(demand.donors[0].remaining, 17);
});
test('existing reductions count against the lifetime limit. Never plan an unfundable partial basket', () => {
  const donors = [
    { ...lot, reduced: 3, remaining: 14 },
    { ...lot, id: 2 },
  ];
  assert.deepEqual(planCapital({ ...demand, donors, available: 35.44 }), [
    { id: 1, qty: 1 },
    { id: 2, qty: 4 },
  ]);
  assert.deepEqual(planCapital({ ...demand, donors, available: 35 }), []);
  assert.deepEqual(planCapital({ ...demand, rule: 'single', donors, available: 46 }), []);
  assert.deepEqual(planCapital({ ...demand, donors: [lot, lot] }), []);
});
test('no forced close, profit borrowing, unqualified book, unconfirmed vote or young donor', () => {
  for (const change of [
    { independentPaper: false },
    { long: 400 },
    { side: 'short' as const },
    { rule: 'consensus' as const },
    { at: 60099 },
    { ticket: NaN },
  ])
    assert.deepEqual(planCapital({ ...demand, ...change }), []);
  for (const change of [
    { netEach: 0 },
    { netEach: -1 },
    { remaining: 1 },
    { marginEach: NaN },
    { riskEach: 0 },
    { netEach: 1000, marginEach: 0.01 },
  ])
    assert.deepEqual(planCapital({ ...demand, donors: [{ ...lot, ...change }] }), []);
  assert.deepEqual(planCapital({ ...demand, confirmations: 2, rule: 'consensus' }), [{ id: 1, qty: 1 }]);
});
test('deterministic ordering, no use of a new short to qualify a long before its own bar', () => {
  const lots = [
    { ...lot, id: 4, marginEach: 3.05 },
    { ...lot, id: 2, marginEach: 3.05 },
    { ...lot, id: 6, marginEach: 4, entryAt: 101 },
  ];
  for (const donors of [lots, [...lots].reverse()])
    assert.deepEqual(planCapital({ ...demand, donors }), [{ id: 2, qty: 1 }]);
});
test('only complete, fresh, unique receipts and recomputed free cash can authorize another sizing check', () => {
  const orders = [
      { id: 1, qty: 1 },
      { id: 2, qty: 3 },
    ],
    receipts = orders.map((x) => ({ ...x, at: 2 }));
  const enough = (xs: typeof receipts, wallet = 51) => fundedAfterSettlement(orders, xs, 2, 3, wallet, 51);
  assert.ok(enough(receipts));
  assert.ok(!enough(receipts, 50.99));
  for (const bad of [{ qty: 2 }, { id: 1 }, { at: 1 }, { at: 4 }, { qty: 0 }])
    assert.ok(!enough([receipts[0], { ...receipts[1], ...bad }]));
  assert.ok(!enough(receipts.slice(1)));
});
