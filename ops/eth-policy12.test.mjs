import test from 'node:test';
import assert from 'node:assert/strict';
import {
  rankRequests,
  protection,
  runnerProtection,
  metrics,
  review,
  matrix,
  protectPath,
  excursion,
  validatePrediction,
} from './eth-policy12.mjs';

const forecast = {
  status: 'scored',
  priority: 0.3,
  threshold: 0.45,
  preferred: false,
  pReverse: 0.6,
  pTP: 0.2,
  netUSD: -0.2,
  peakR: 0.4,
  valid: true,
  fitN: 500,
  calN: 360,
  fitEnd: 2,
  calStart: 3,
  calEnd: 7,
  fold: 10,
  lastExit: 9,
  marketAt: 15,
  at: 19,
  side: 'long',
  aligned: 0.4,
  calibratedUp: 0.4,
  knnUp: 0.4,
  logisticUp: 0.4,
  kelly: 0,
  tailUSD: 1,
};

test('clock, direction, sample size and finite outputs are verified before scoring', () => {
  validatePrediction(forecast);
  for (const patch of [
    { fitN: 249 },
    { side: 'short' },
    { marketAt: 19 },
    { calEnd: 10 },
    { fitEnd: 3 },
    { lastExit: 10 },
    { at: 20016 },
    { priority: NaN },
    { netUSD: Infinity },
  ]) {
    assert.throws(() => validatePrediction({ ...forecast, ...patch }));
  }
});
test('capital rank cannot anticipate a later decision, reserve cash, or net off opposite signals', () => {
  const r = { ...forecast, available: 52, cash: 51, busy: false };
  const original = [
    { ...r, id: 1, at: 1 },
    { ...r, side: 'short', id: 2, at: 2, priority: 0.2 },
    { ...r, id: 3, at: 2, busy: true },
  ];
  const later = [...original, { ...r, id: 4, priority: 0.9, at: 1002 }];
  const a = rankRequests(original);
  assert.deepEqual(a, rankRequests(later).slice(0, 3));
  assert.deepEqual(
    rankRequests(later).map((x) => x.rank),
    [1, 2, null, 1],
  );
  assert(a[1].tight && a[1].available === 52);
  assert(protection(a[1]).arm < protection(a[0]).arm);
});
test('no alternate exit for a strong, unscored, or profitable forecast', () => {
  for (const patch of [{ status: 'warmup' }, { preferred: true }, { netUSD: 0 }, { pTP: 0.7 }])
    assert.equal(protection({ ...forecast, ...patch }), null);
  assert.equal(runnerProtection({ ...forecast, regime: 'trend' }), null);
  assert.deepEqual(protection(forecast), protection({ ...forecast, label: { actual: 50 } }));
});
const t = 1800000100000;
function sample(side = 'long') {
  const d = side === 'long' ? 1 : -1;
  const p = {
    side,
    entryAt: t,
    entryPrice: 100,
    contractValue: 1,
    qty: 1,
    riskAmount: 1,
    slOriginal: 100 - d,
    exitAt: t + 11000,
    symbol: 'ETHUSD',
    fills: [
      { reason: 'entry', at: t, qty: 1, fee: 0.01 },
      { reason: 'sl', at: t + 11000 },
    ],
  };
  const events = [0.6, 0.45, 0.2, 0.18, 0.17, 0.15, 0.15, 0.14, 0.13, 0.12].map((r, i) => {
    const at = t + (i + 1) * 1000,
      px = 100 + d * r;
    return {
      at,
      kind: 'book',
      bidUsed: 1,
      askUsed: 1,
      book: {
        exchangeAt: at - 100,
        receivedAt: at - 50,
        bids: [{ price: side === 'long' ? px : px - 0.01, size: 2 }],
        asks: [{ price: side === 'short' ? px : px + 0.01, size: 2 }],
      },
    };
  });
  const cfg = { latencyMs: 1500, feeRatePct: 0.01 };
  return { item: { p, cfg, cell: { actual: -1.02 }, market: new Map(), stops: [] }, events };
}
for (const side of ['long', 'short']) {
  test(side + ' full delayed residual fills pay for both sides and stress cannot reuse depth', () => {
    const { item, events } = sample(side);
    const use = new Map(),
      a = protectPath(item, protection(forecast), events, use);
    assert(a.triggered);
    assert.equal(a.triggerAt, t + 3000);
    assert.equal(a.base.at, t + 5000);
    assert.equal(a.adverse.at, t + 8000);
    assert(a.base.used === 1 && a.adverse.used === 1);
    assert(Math.abs(a.candidate - (0.17 - 0.01 - a.base.fee)) < 1e-8);
    assert(a.stress < a.candidate);
    const next = protectPath(item, protection(forecast), events, use);
    assert.equal(next.base.at, t + 6000);
    assert.equal(next.adverse.at, t + 9000);
    const last = protectPath(item, protection(forecast), events, use);
    assert.equal(last.base.at, t + 7000);
    assert.equal(last.adverse.at, t + 10000);
    assert.match(protectPath(item, protection(forecast), events, use).error, /fresh post-arrival/);
    assert.equal(excursion(item, events).reverse, 1);
    assert.equal(
      protectPath(item, runnerProtection(forecast), events, new Map()).candidate,
      item.cell.actual,
    );
  });
}
test('native protection wins races and discontinuous evidence stays missing', () => {
  const { item, events } = sample();
  item.market.set(0, { trigger: t + 5500 });
  assert.match(protectPath(item, protection(forecast), events, new Map()).error, /native fill/);
  events[1] = { kind: 'gap', at: t + 2000 };
  assert.equal(excursion(item, events), null);
  assert.match(protectPath(item, protection(forecast), events, new Map()).error, /interrupted/);
});
test('matrix retains empty frames and directions without inventing wins or net', () => {
  const assignments = Array.from({ length: 66 }, (_, i) => [
    'scanner' + i,
    ['1m', '3m', '5m', '15m', '30m'][i % 5],
  ]);
  const all = matrix(assignments, [], []);
  assert.equal(all.length, 132);
  assert(all.every((r) => r.closed === 0 && r.wr === null && r.net === null && r.modelWR === null));
});
test('missing evidence and abstentions cannot become profits or improve coverage', () => {
  const r = {
    scanner: 'strat',
    tf: '1m',
    side: 'long',
    policy: 'x',
    source: 'a',
    model: 'one',
    id: 1,
    entryAt: t,
    exitAt: t + 1,
    actual: -1,
    fees: 0.1,
    risk: 1,
    scored: true,
    triggered: true,
    sl: true,
    candidate: 0.1,
    stress: -0.1,
    pathComplete: true,
  };
  const g = [r, { ...r, id: 2, error: 'gap' }, { ...r, id: 3, scored: false }];
  assert.equal(metrics(g, []).paired, 1);
  assert.equal(metrics(g, []).net, -3);
  const [gate] = review(g);
  assert.equal(gate.coverage, 1 / 3);
  assert(!gate.reviewReady);
  assert.equal(gate.action, 'keep-current');
  assert.equal(
    review([...g, { ...r, side: 'short' }, { ...r, source: 'b' }, { ...r, policy: 'z' }]).length,
    4,
  );
});
