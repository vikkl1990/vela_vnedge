import assert from 'node:assert/strict';
import test from 'node:test';
import { limits, arrival, preflight, persistentFade, giveback } from './eth-runner.mjs';
import { checkFill, metrics, outcome, summary } from './eth-runner-report.mjs';
const t = 1800000000000;
function frame(side = 'long') {
  const long = side === 'long';
  const plan = limits(side, 100, long ? 90 : 110, 0.05);
  const book = {
    side,
    readyAt: t,
    receivedAt: t + 20,
    exchangeAt: t + 10,
    requestedQty: 5,
    consumedQty: 2,
    bids: [
      { price: 98.5, size: 20 },
      { price: 99, size: 7 },
    ],
    asks: [
      { price: 101.5, size: 20 },
      { price: 101, size: 7 },
    ],
  };
  const q = { bid: 99, ask: 101, quote_at: t + 4, quote_exchange_at: t + 2 };
  return { plan, book, q };
}
test('non-anticipating price boundaries mirror both directions and never infer a missing stop', () => {
  for (const side of ['long', 'short']) {
    const { plan } = frame(side);
    assert.equal(plan.cap, side === 'long' ? 101 : 99);
    assert.equal(plan.invalid, side === 'long' ? 97.5 : 102.5);
    assert.equal(limits(side, 100, null, 0.05), null);
    assert.equal(limits(side, 100, 100, 0.05), null);
  }
  assert.equal(limits('long', 100, 91.7, 0.05).cap, 100.8);
  assert.equal(limits('short', 100, 108.3, 0.05).cap, 99.2);
});
test('all units, consumed depth and independent quote must respect the price limit', () => {
  for (const side of ['long', 'short']) {
    const { plan, book, q } = frame(side);
    const run = () => arrival(plan, 5, book, q, t + 100, t);
    assert.equal(run().chase, false);
    book.consumedQty = 3;
    assert.equal(run().chase, true);
    book.consumedQty = 2;
    if (side === 'long') q.ask += 0.05;
    else q.bid -= 0.05;
    assert.equal(run().chase, true);
    book.consumedQty = 30;
    assert.equal(run().status, 'incomplete depth');
  }
});
test('stale or pre-ready observations cannot be scored as rejected losers', () => {
  const { plan, book, q } = frame();
  for (const change of [
    { receivedAt: t - 1 },
    { exchangeAt: t - 1 },
    { receivedAt: t + 101 },
    { readyAt: t - 10 },
    { side: 'short' },
  ]) {
    assert.equal(arrival(plan, 5, { ...book, ...change }, q, t + 100, t).status, 'unverified clock');
  }
  assert.equal(arrival(plan, 5, book, q, t + 1200, t).status, 'unverified clock');
  assert.equal(
    preflight(plan, { ask: 102, bid: 101, at: t, quote_at: t + 2, exchange_at: t }).status,
    'unverified quote',
  );
});
test('a move through the quarter-risk level must be confirmed by both prices', () => {
  const { plan, book, q } = frame();
  Object.assign(q, { ask: 97, bid: 96 });
  assert.equal(arrival(plan, 5, book, q, t + 100, t).faded, false);
  book.bids = [{ price: 96, size: 10 }];
  book.asks = [{ price: 97, size: 10 }];
  assert.equal(arrival(plan, 5, book, q, t + 100, t).faded, true);
});
test('second quote must worsen after arrival and use a distinct exchange tick', () => {
  const { plan, q } = frame();
  const d = { at: t - 20, quote_at: t - 30, exchange_at: t - 31, bid: 97, ask: 97.5 };
  const testQuote = (x) => persistentFade(plan, d, { ...q, bid: 96, ask: 97, ...x }, t, t + 100);
  assert.equal(testQuote({}).faded, true);
  assert.equal(testQuote({ ask: 97.5 }).faded, false);
  assert.equal(testQuote({ ask: 98 }).faded, false);
  assert.equal(testQuote({ quote_exchange_at: t - 31 }).status, 'missing fresh quote pair');
});
function points(values, side = 'long', rule = 'failure', edits = {}) {
  const state = {};
  return values.map((v, i) => {
    const at = t + i * 1000,
      price = 100 + (side === 'long' ? v : -v);
    return giveback(state, rule, {
      at,
      exchange: at - 5,
      netR: v,
      bid: price - 0.01,
      ask: price + 0.01,
      side,
      price,
      stop: side === 'long' ? 90 : 110,
      ...edits[i],
    });
  });
}
test('keeps the entire winning move, requiring two low observations only after a verified peak', () => {
  for (const side of ['long', 'short']) {
    assert.equal(points([0.25, 1, 1.7, 2.5, 2.1, 1.8, 1.1], side).filter(Boolean).length, 0);
    assert.equal(points([1.1, 0.9, 0.2], side).at(-1), undefined);
    const f = points([1.1, 0.9, 0.2, 0.1], side).at(-1);
    assert.equal(f.peak, 1.1);
    assert.equal(f.down, 3);
    assert.equal(points([0.95, 0.5, 0.2, 0.1], side).at(-1), undefined);
    assert.equal(points([2.2, 1.5, 1.1], side, 'hold2').at(-1).peak, 2.2);
    assert.equal(points([1, 0.7, 0.44], side, 'hold1').at(-1).peak, 1);
  }
});
test('a rebound, gap, stop change, repeated book or nonpositive turn cannot cash a stale peak', () => {
  assert.equal(points([2, 0.2, 0.21, 0.1]).at(-1), undefined);
  assert.equal(points([2, 0.2, -0.1]).at(-1), undefined);
  for (const change of [
    { exchange: t + 995 },
    { stop: 95 },
    { exchange: t + 5000, at: t + 5005 },
    { at: t + 3500 },
    { ask: 90 },
  ]) {
    assert.equal(points([2, 0.2, 0.1], 'long', 'failure', { 2: change }).at(-1), undefined);
  }
});
const sample = (id, actual, skip = false) => ({
  id,
  risk: 1,
  actual,
  fees: 0.1,
  entryAt: t + id,
  exitAt: t + 1000,
  reason: actual > 0 ? 'tp3' : 'sl',
  preflight: { status: 'checked', faded: skip },
  pair: { status: 'checked', faded: skip },
  arrival: { status: 'unverified clock' },
  results: {
    failure: {
      base: { value: actual, fees: 0.1, stopped: actual < 0 },
      stress: { value: actual, fees: 0.1, stopped: actual < 0 },
    },
  },
});
test('skipping an entry costs the entire forgone winner, never a fee credit or new trade', () => {
  const rows = [sample(1, 2, true), sample(2, -3, true), sample(3, 1), sample(4, -0.1)];
  const x = metrics(rows, 'confirmAndProtect', true);
  assert.equal(x.matched, 4);
  assert.equal(x.filled, 2);
  assert.equal(x.missedBig, 1);
  assert.equal(x.baseWR, 50);
  assert.equal(x.baseWinsPerSignalPct, 25);
  assert.equal(x.baseNet, 0.9);
  assert.equal(x.originalNet, -0.1);
  assert.equal(x.baseFees, 0.2);
  assert.equal(x.baseBigCut, 0);
  assert.equal(x.reviewReady, false);
  const empty = metrics([sample(5, -1, true)], 'quoteFade');
  assert.equal(empty.baseWR, null);
  assert.equal(empty.baseNet, 0);
  assert.equal(metrics([], 'quoteFade').baseNet, null);
});
test('incomplete stress or arrival evidence excludes the pair even for an entry that would be skipped', () => {
  const x = sample(1, -1, true);
  x.results.failure.stress = { error: 'Interrupted depth' };
  assert.equal(outcome(x, 'confirmAndProtect').error, 'Interrupted depth');
  assert.equal(metrics([x], 'arrivalCap').matched, 0);
  assert.equal(metrics([x], 'quoteFade').matched, 1);
});
test('scanner summaries keep the entire book visible and compare both rules on identical trades', () => {
  const lost = sample(1, -2, true),
    unavailable = sample(2, 1.5);
  unavailable.pair = { status: 'missing fresh quote pair' };
  const x = summary([lost, unavailable]);
  assert.equal(x.closed, 2);
  assert.equal(x.WR, 50);
  assert.equal(x.net, -0.5);
  assert.equal(x.excluded, 1);
  assert.equal(x.matched, 1);
  assert.equal(x.exitNet, -2);
  assert.equal(x.combinedNet, 0);
  assert.equal(x.combinedFills, 0);
  assert.equal(x.combinedWR, null);
  assert.equal(summary([]).net, null);
  assert.equal(summary([]).exitWR, null);
});
test('a runner fill uses post-latency, unspent depth and independently reconciled net cash', () => {
  const p = {
    symbol: 'ETHUSD',
    side: 'long',
    entryAt: t,
    openedAt: t,
    entryPrice: 100,
    qty: 2,
    contractValue: 1,
    fills: [
      { reason: 'entry', fee: 0.1 },
      { reason: 'funding', at: t + 1000, pnl: 0.02 },
      { reason: 'sl', at: t + 10000 },
    ],
  };
  const item = { p, market: new Map(), cfg: { feeRatePct: 0.05, feeTaxPct: 0, latencyMs: 1000 } };
  const f = {
    at: t + 4300,
    ready: t + 4000,
    exchange: t + 4200,
    received: t + 4250,
    price: 101,
    qty: 2,
    used: 1,
    fee: 0.101,
    net: 1.819,
  };
  const r = {
    retreat: f,
    terminal: f.at,
    triggerEvidence: {
      peak: 1.5,
      stop: 90,
      netR: 0.2,
      down: 3,
      at: t + 3000,
      exchange: t + 2950,
      peakAt: t + 500,
    },
    fees: 0.201,
    value: f.net,
  };
  const e = {
    at: f.at,
    kind: 'book',
    bidUsed: 1,
    book: {
      receivedAt: f.received,
      exchangeAt: f.exchange,
      seq: 7,
      bids: [{ price: 101, size: 3 }],
      asks: [{ price: 102, size: 3 }],
    },
  };
  const check = (v, used = new Map()) => checkFill(item, v, 'failure', 'base', e, used);
  const used = new Map();
  check(r, used);
  assert.throws(() => check(r, used));
  assert.throws(() => check({ ...r, triggerEvidence: { ...r.triggerEvidence, stop: f.price } }));
  assert.throws(() => check({ ...r, value: 2 }));
  assert.throws(() => check({ ...r, retreat: { ...f, received: t + 3800 } }));
});
