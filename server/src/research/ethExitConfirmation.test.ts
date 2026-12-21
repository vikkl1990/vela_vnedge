import assert from 'node:assert/strict';
import test from 'node:test';
import { ExitConfirmation, topFlow, type ConfirmationRule } from './ethExitConfirmation.ts';

const T = 1800000000000;
const basis = {
  entry: 1500,
  initialStop: 1490,
  entryAt: T,
  side: 'long' as const,
  firstTarget: 1508,
  secondTarget: 1516,
  unitsPerRisk: 0.1,
};
function quote(second: number, move: number, dir = 1) {
  const at = T + second * 1000,
    price = 1500 + move * dir;
  return {
    at,
    exchangeAt: at - 100,
    receivedAt: at - 50,
    bid: dir === 1 ? price : price - 0.05,
    ask: dir === 1 ? price + 0.05 : price,
    bidSize: 30,
    askSize: 30,
    price,
    netR: (move - 1) / 10,
    stop: 1500,
    stopNetR: -0.1,
  };
}
function monitor(dir = 1, rule: ConfirmationRule = 'earned-turn') {
  return new ExitConfirmation(
    {
      ...basis,
      side: dir === 1 ? 'long' : 'short',
      initialStop: 1500 - dir * 10,
      firstTarget: 1500 + dir * 8,
      secondTarget: 1500 + dir * 16,
    },
    rule,
  );
}
test('failed TP1 needs a live fee gap, full net R, several fresh observations and sustained weakness', () => {
  for (const dir of [1, -1]) {
    const m = monitor(dir);
    assert(!m.observe(quote(1, 12, dir)));
    for (let i = 2; i < 7; i++) assert(!m.observe(quote(i, 7, dir)));
    const decision = m.observe(quote(7, 6.8, dir));
    assert(decision);
    assert.equal(decision.at - decision.since, 5000);
    assert.equal(decision.samples, 6);
    assert(decision.imbalance < 0);
    assert(!m.observe(quote(8, 6, dir)));
  }
});
test('gross break-even is insufficient when the scanner has not tightened or already covers fees', () => {
  for (const args of [{ stop: 1499.9 }, { stopNetR: 0 }, { stopNetR: 0.01 }]) {
    const m = monitor();
    for (let i = 1; i <= 15; i++) assert(!m.observe({ ...quote(i, i === 1 ? 12 : 7), ...args }));
  }
});
test('no premature guard below +1R or above TP1, even when a large peak was recorded', () => {
  for (const [peak, mark] of [
    [10.99, 6],
    [15.9, 8.2],
    [12, 1.05],
    [16, 6],
  ]) {
    const m = monitor();
    for (let i = 1; i <= 15; i++) assert(!m.observe(quote(i, i === 1 ? peak : mark)));
  }
});
test('a TP1 recovery, book gap or stale quote cancels pending confirmation', () => {
  for (const bad of [
    quote(5, 8.1),
    { ...quote(5, 6), receivedAt: T + 3000 },
    { ...quote(5, 6), exchangeAt: T + 8000 },
    { ...quote(5, 6), bidSize: 0 },
    { ...quote(5, 6), bid: 1510 },
  ]) {
    const m = monitor();
    m.observe(quote(1, 12));
    m.observe(quote(2, 7));
    m.observe(quote(4, 6.9));
    assert(!m.observe(bad));
    assert(!m.observe(quote(6, 6.6)));
    assert(!m.observe(quote(7, 6.2)));
  }
  const m = monitor();
  m.observe(quote(1, 12));
  m.observe(quote(2, 7));
  m.observe(quote(3, 6.9));
  assert(!m.observe(quote(7, 6.2)));
});
test('delayed or repeated exchange books do not confirm a second observation', () => {
  const m = monitor();
  m.observe(quote(1, 12));
  m.observe(quote(2, 7));
  for (let i = 0; i < 30; i++) assert(!m.observe(quote(2, 7)));
  assert(!m.observe(quote(7, 6)));
});
test('a fresh target print between observations leaves TP2 and TP3 to the scanner', () => {
  for (const dir of [1, -1]) {
    const m = monitor(dir);
    m.observe(quote(1, 12, dir));
    m.observe(quote(2, 7, dir));
    m.observeTrade(1500 + 16 * dir, T + 2050, T + 2100);
    for (let i = 3; i <= 12; i++) assert(!m.observe(quote(i, 6, dir)));
  }
});
test('a future or stale trade cannot take away protection or create a profit observation', () => {
  const m = monitor();
  m.observeTrade(1516, T - 10, T + 2500);
  m.observeTrade(1516, T + 3500, T + 3000);
  m.observe(quote(1, 12));
  for (let i = 2; i < 7; i++) m.observe(quote(i, 7));
  assert(m.observe(quote(7, 6)));
  const bare = monitor();
  bare.observeTrade(1512, T + 100, T + 200);
  for (let i = 1; i < 10; i++) assert(!bare.observe(quote(i, 6)));
});
test('top-of-book flow accounts for best price changes, replenishment and cancellation', () => {
  const p = quote(1, 10);
  assert.deepEqual(topFlow(p, p), { net: 0, activity: 0 });
  assert.deepEqual(topFlow(p, { ...p, bidSize: 50, askSize: 10 }), { net: 40, activity: 40 });
  assert.deepEqual(topFlow(p, quote(2, 11)), { net: 60, activity: 60 });
  assert.deepEqual(topFlow(p, quote(2, 9)), { net: -60, activity: 60 });
});
test('the flow alternative can refuse a retracement with strong same-side replenishment', () => {
  for (const rule of ['earned-flow', 'earned-turn'] as const) {
    const m = monitor(1, rule);
    m.observe(quote(1, 12));
    m.observe(quote(2, 7));
    for (let i = 3; i < 7; i++) m.observe({ ...quote(i, 7), bidSize: i * 200 });
    assert.equal(!!m.observe({ ...quote(7, 7), bidSize: 1400 }), rule === 'earned-turn');
  }
});
test('invalid ladder geometry is rejected and an absent ladder cannot manufacture a signal', () => {
  assert.throws(() => new ExitConfirmation({ ...basis, initialStop: 1501 }, 'earned-turn'));
  assert.throws(() => new ExitConfirmation({ ...basis, secondTarget: 1507 }, 'earned-flow'));
  const m = new ExitConfirmation(
    { ...basis, firstTarget: undefined, secondTarget: undefined },
    'earned-turn',
  );
  for (let i = 1; i <= 10; i++) assert(!m.observe(quote(i, i === 1 ? 12 : 6)));
});
