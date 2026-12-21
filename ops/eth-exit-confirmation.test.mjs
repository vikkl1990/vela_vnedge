import test from 'node:test';
import assert from 'node:assert/strict';
import { feeFor } from '../server/src/paper/logic.ts';
import { start, observe } from './eth-combined-study.mjs';
import { metrics, primary } from './eth-exit-confirmation-report.mjs';

const T = 1800000100000;
function startGuard(stressed = false, tf = '1m') {
  const cfg = { quoteMaxAgeMs: 10000, feeRatePct: 0.05, feeTaxPct: 18, latencyMs: 1500 };
  const p = {
    id: 1,
    tf,
    side: 'long',
    symbol: 'ETHUSD',
    entryAt: T,
    openedAt: T,
    entryPrice: 1500,
    contractValue: 0.01,
    marginLeverage: 5,
    riskAmount: 2,
    qty: 20,
    slOriginal: 1492,
    tp: [1508, 1516, 1524],
    fills: [{ qty: 20, fee: feeFor(1500, 20, 0.01, cfg), price: 1500, reason: 'entry', at: T }],
  };
  const state = { stop: 1500, item: { p, cfg, cell: { partialEligible: true } } };
  const run = start(state, primary, stressed);
  function tick(at, px, usage = new Map(), size = 100) {
    const e = {
      kind: 'book',
      at: T + at,
      bidUsed: 0,
      askUsed: 0,
      book: {
        receivedAt: T + at - 10,
        exchangeAt: T + at - 20,
        bids: [{ price: px, size }],
        asks: [{ price: px + 0.05, size }],
      },
    };
    observe(state, run, e, usage, new Map());
  }
  tick(1000, 1513);
  for (let i = 2; i <= 7; i++) tick(i * 1000, 1507);
  assert.equal(run.guard.trigger, T + 7000);
  assert.equal(run.x.qtyOpen, 20);
  assert(!run.fast && !run.partial);
  return { run, tick, state };
}
test('failed TP1 keeps all size until real post-arrival depth and charges both unwaived fees', () => {
  const { run, tick, state } = startGuard();
  tick(8500, 1506);
  assert(!run.exit);
  tick(9000, 1504);
  const fee = feeFor(1504, 20, 0.01, state.item.cfg);
  assert.equal(run.exit.price, 1504);
  assert.equal(run.exit.fee, fee);
  assert(Math.abs(run.exit.net - (0.8 - run.x.fees - fee)) < 1e-9);
  assert.equal(state.item.p.fills.length, 1);
  assert.equal(state.item.p.slOriginal, 1492);
});
test('stress carries the additional delay and adversely reprices the observed book', () => {
  const { run, tick } = startGuard(true);
  tick(9000, 1506);
  tick(11000, 1504);
  assert(!run.exit);
  tick(12000, 1500);
  assert.equal(run.exit.price, 1500 * 0.9995);
  assert(run.exit.net < 0);
});
test('independent timeframes still share market liquidity and cannot assume another fill', () => {
  const a = startGuard(false, '1m'),
    b = startGuard(false, '15m'),
    pool = new Map();
  a.tick(9000, 1504, pool, 30);
  b.tick(9000, 1504, pool, 30);
  assert(a.run.exit);
  assert(!b.run.exit);
  assert.match(b.run.error, /Insufficient shared/);
});
test('matched metrics identify damaged big winners and exclude a missing stress fill', () => {
  const trial = { actual: 2, reason: 'tp3', risk: 2, exitAt: T + 10000, fees: 0.1 };
  function cell(value, error) {
    const base = { value, fees: 0.1, terminal: T + 8000, changed: true, retreat: {} };
    return { ...trial, results: { [primary]: { base, stress: { ...base, error } } } };
  }
  const a = metrics([cell(0.25), cell(0, 'gap')], primary);
  assert.equal(a.excluded, 1);
  assert.equal(a.big, 1);
  assert.equal(a.bigCut, 1);
  assert.equal(a.tp3Cut, 1);
  assert.equal(a.valueGivenUp, 1.75);
  assert.equal(a.winnersLost, 0);
  assert.equal(metrics([], primary).testWR, null);
});
