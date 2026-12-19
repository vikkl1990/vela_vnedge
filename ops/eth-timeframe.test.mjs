import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
  readAlerts,
  findCues,
  context,
  rotate,
  firstAction,
  makeJob,
  advance,
  summarize,
  choose,
  cohort,
} from './eth-timeframe.mjs';
import { calibrate, cutoffMark, conflicts, priceJobs, planJobs } from './eth-timeframe-study.mjs';
import { near } from './eth-exit-controls.mjs';
import { feeFor } from '../server/src/paper/logic.ts';

const t = 1800000000000;
const signal = (id, scanner_id = 'a', tf = '5m', extra = {}) => ({
  id,
  scanner_id,
  tf,
  symbol: 'ETHUSD',
  at: t + 1000,
  bar_time: t - parseInt(tf, 10) * 60000,
  side: 'short',
  price: 1500,
  sl: 1510,
  source: 'alert',
  ...extra,
});
function feed(...signals) {
  return readAlerts(
    { signals, start: t - 3600000, through: t + 3600000 },
    signals.map((x) => [x.scanner_id, x.tf]),
  );
}
const cfg = {
  latencyMs: 1500,
  feeRatePct: 0.05,
  makerFeeRatePct: 0.02,
  feeTaxPct: 18,
  scalperOffer: {
    enabled: true,
    joinedAt: t - 60000,
    majors: ['ETHUSD'],
    majorsMinutes: 30,
    othersMinutes: 15,
  },
};
function make(side = 'long', id = 1) {
  const p = {
    id,
    entryAt: t - 30000,
    openedAt: t - 30000,
    scannerId: 'owner',
    tf: '3m',
    side,
    qty: 10,
    qtyOpen: 0,
    entryPrice: 1501,
    contractValue: 0.01,
    marginLeverage: 5,
    liqPrice: null,
    symbol: 'ETHUSD',
    slOriginal: side === 'long' ? 1480 : 1520,
    fills: [
      { reason: 'entry', at: t - 30000, fee: 0.08 },
      { reason: 'funding', at: t, qty: 0, pnl: -0.01 },
      { reason: 'sl', at: t + 10000, qty: 10 },
    ],
  };
  return { p, cfg, market: new Map([['sl', { trigger: t + 9000 }]]), cell: { verified: true } };
}
function event(ms, size = 100) {
  return {
    at: t + ms,
    kind: 'book',
    askUsed: 2,
    bidUsed: 2,
    book: {
      seq: ms,
      exchangeAt: t + ms - 30,
      receivedAt: t + ms - 10,
      bids: [{ price: 1499, size }],
      asks: [{ price: 1500, size }],
    },
  };
}
const job = (side = 'long', stress = false) => makeJob(make(side), '5m', { at: t + 1000 }, stress);

test('closed bars only, latest delivery clock, no dependence on eventual entry decision', () => {
  const a = signal(1, 'a', '1m', { at: t - 1 });
  const b = signal(2, 'b', '1m', { delivered: t + 60000 });
  const c = signal(3, 'c', '5m', { delivered: t + 2200, action: 'rejected:ETH portfolio conflict' });
  const d = signal(4, 'd', '5m', { bar_time: t - 290000 });
  const { alerts, errors } = feed(a, b, c, d);
  assert.deepEqual(errors, { clock: 3 });
  assert.equal(alerts[0].at, t + 2200);
  assert.deepEqual(alerts, feed({ ...c, action: 'opened' }).alerts);
  assert.throws(() => feed(c, c), /identity/);
});
test('held, malformed or non-alert references cannot create votes', () => {
  const { alerts, errors } = feed(
    signal(1, 'machine-learning-rsi'),
    signal(2, 'b', '1m', { sl: 1499 }),
    signal(3, 'c', '3m', { source: 'shape' }),
    signal(4, 'd', '3m', { symbol: 'BTCUSD' }),
  );
  assert.equal(alerts.length, 0);
  assert.deepEqual(errors, { source: 3, levels: 1 });
});
test('a single scanner, duplicate alerts or a tied batch cannot close a position', () => {
  const p = make().p;
  const a = signal(1),
    b = signal(2),
    c = signal(3, 'b'),
    d = signal(4, 'c', '5m', { side: 'long', sl: 1400 });
  assert.deepEqual(findCues(p, t + 5000, feed(a, b).alerts), {});
  assert.deepEqual(findCues(p, t + 5000, feed(a, c, d, { ...d, id: 5, scanner_id: 'd' }).alerts), {});
  const cues = findCues(p, t + 5000, feed(a, b, c, d).alerts);
  assert.deepEqual(cues['5m'].ids, [1, 3]);
});
test('cross-frame cues require two distinct scanners, a fresh close and delivery before the first native action', () => {
  const p = make().p;
  const a = signal(1, 'a', '1m'),
    b = signal(2, 'a', '3m'),
    c = signal(3, 'b', '3m', { delivered: t + 1800 });
  const get = (...xs) => findCues(p, t + 90000, feed(...xs).alerts)['1m+3m'];
  assert(!get(a, b));
  assert(!get(a, { ...c, delivered: t + 60001 }));
  assert.equal(get(a, c).at, t + 1800);
  assert(!findCues(p, t + 1800, feed(a, c).alerts)['1m+3m']);
  assert.deepEqual(findCues({ ...p, entryAt: t }, t + 5000, feed(a, c).alerts), {});
});
test('faster and higher signals from the owning scanner stay distinct', () => {
  const p = make().p;
  const q = findCues(
    p,
    t + 10000,
    feed(signal(1, 'owner', '3m'), signal(2, 'owner', '1m'), signal(3, 'owner', '15m')).alerts,
  );
  assert.deepEqual(q['own-higher'].ids, [3]);
  assert.deepEqual(q['own-faster'].ids, [2]);
  assert(!q['1m+3m']);
});
test('entry context separates prior bars, same-close arrivals and later knowledge', () => {
  const p = make().p;
  const { alerts } = feed(
    signal(1, 'a', '1m', { side: 'long', sl: 1480, at: t - 59000, bar_time: t - 120000 }),
    signal(2, 'b', '1m', { delivered: t + 2000 }),
    signal(3, 'owner', '1m', { side: 'long', sl: 1400 }),
  );
  assert.equal(context(p, t - 1, alerts)['1m'], 'aligned');
  assert.equal(context(p, t + 2000, alerts)['1m'], 'neutral');
  assert.equal(context(p, t + 2001, alerts)['1m'], 'opposed');
  assert.equal(context(p, t + 60000, alerts)['1m'], 'neutral');
});
test('adverse reference comparison mirrors shorts and leaves favorable moves intact', () => {
  assert(rotate(make().p, { prices: [1499, 1500] }));
  assert(!rotate(make().p, { prices: [1500, 1501] }));
  assert(!rotate(make().p, { prices: [1502, 1499] }));
  assert(rotate(make('short').p, { prices: [1503, 1504] }));
  assert(!rotate(make('short').p, { prices: [1503] }));
});
test('native protection or resting delivery wins the race while alternative is pending', () => {
  const j = job();
  j.item.p.fills[1] = { at: t + 2200, reason: 'tp3' };
  assert.equal(firstAction(j.item), t + 2200);
  const racing = makeJob(j.item, '5m', j.cue, false);
  advance(racing, event(2500), new Map());
  assert.deepEqual(racing.result, { native: true });
});
test('alternative exit consumes remaining book once and honors funding and waiver', () => {
  const a = job(),
    b = job(),
    pool = new Map();
  const e = event(3000, 17);
  advance(a, e, pool);
  advance(b, e, pool);
  assert.equal(a.result.used, 2);
  assert.equal(a.result.price, 1499);
  assert(near(a.result.net, -0.29));
  assert.equal(a.result.fee, 0);
  assert(near(a.result.waived, feeFor(1499, 10, 0.01, cfg)));
  assert.match(b.result.error, /insufficient/);
});
test('both clocks must be post-arrival, stress is later and adverse on a short', () => {
  const j = job('short', true);
  assert.equal(j.ready, t + 5500);
  for (const ms of [2000, 4000, 5500]) advance(j, event(ms), new Map());
  for (const key of ['exchangeAt', 'receivedAt']) {
    const e = event(5600);
    e.book[key] = j.ready - 1;
    advance(j, e, new Map());
    assert(!j.result);
  }
  advance(j, event(6000), new Map());
  assert(near(j.result.price, 1500.75));
});
test('depth gaps exclude paired comparisons and never supply a free exit', () => {
  const j = job();
  advance(j, { kind: 'gap', at: t + 1400 }, new Map());
  assert(j.result.error);
  const r = summarize([{ actual: -1, tests: { x: { base: j.result, stress: { net: 4 } } } }], 'x');
  assert.equal(r.paired, 0);
  assert.equal(r.errors, 1);
  assert.equal(r.delta, 0);
});
test('training excludes open, legacy and straddling positions and cannot read holdout rows', () => {
  const c = { model: 'coordinated-depth-v1', actual: 1, verified: true, entryAt: t - 1, exitAt: t };
  assert.equal(cohort(c, t, t - 10000), 'crossing');
  assert.equal(cohort({ ...c, entryAt: t - 12000, exitAt: t - 11000 }, t, t - 10000), 'excluded');
  assert.equal(cohort({ ...c, actual: null }, t, t - 10000), 'excluded');
  assert.equal(cohort({ ...c, entryAt: t }, t, t - 10000), 'test');
  assert.equal(cohort({ ...c, model: 'legacy' }, t, t - 10000), 'legacy');
  assert.equal(cohort({ ...c, exitAt: t - 1 }, t, t - 10000), 'train');
  assert.throws(() => calibrate([{ group: 'test' }]), /Training/);
});
test('fit scores both scenarios after dropping the single best cluster and excludes exploratory changes', () => {
  const r = Array.from({ length: 12 }, (_, i) => {
    const test = (net, at) => ({ base: { net, fees: 0.1 }, stress: { net: net - 0.1 }, cue: { at } });
    return {
      fees: 0.1,
      actual: 0,
      tests: { '1m': test(10, t), '5m': test(1, t + i * 300000), 'rotate-5m': test(20, t + i * 300000) },
    };
  });
  assert.equal(choose(r), '5m');
  assert.equal(choose(r.slice(0, 9)), 'native');
  r[0].tests['5m'].stress = { error: 'gap' };
  assert.equal(choose(r), 'native');
});
test('global, adaptive and exploratory variants use separate volume budgets', () => {
  const i = make(),
    alerts = feed(signal(1), signal(2, 'b')).alerts;
  const jobs = planJobs([i], alerts, { global: '5m', byFrame: { '3m': 'native' } });
  assert.equal(jobs.length, 6);
  const pool = new Map();
  for (const j of jobs.filter((x) => !x.stress)) advance(j, event(3000, 12), pool);
  assert.equal(pool.size, 3);
});
test('directional release requires all blockers to be flat strictly before a recorded conflict', () => {
  const items = [make(), make('long', 2)];
  const signals = [
    { action: 'rejected:ETH portfolio conflict with open long #1', side: 'short', at: t + 3001, id: 55 },
  ];
  const fill = (at) => ({ x: { base: { at }, stress: { at: t + 5000 } } });
  items[0].cell.tests = fill(t + 3000);
  assert.deepEqual(conflicts(items, signals, 'x', 'base'), []);
  items[1].cell.tests = fill(t + 3001);
  assert.deepEqual(conflicts(items, signals, 'x', 'base'), []);
  items[1].cell.tests = fill(t + 3000);
  assert.deepEqual(conflicts(items, signals, 'x', 'base'), [55]);
  assert.deepEqual(conflicts(items, signals, 'x', 'stress'), []);
});
test('mark reconciliation and tape binding fail closed on malformed input', async () => {
  const a = make();
  a.p.status = 'open';
  a.p.qtyOpen = 10;
  const raw = { startEquity: 100, end: t, equity: [{ equity: 101, realized: 0, unrealized: 1, at: t }] };
  assert(near(cutoffMark([a], raw), 1511));
  assert.throws(() => cutoffMark([a], { ...raw, end: t + 1 }), /Missing/);
  const start = JSON.stringify({ kind: 'start', through: t, controls: 'a' }) + '\n';
  await assert.rejects(priceJobs([], Readable.from([start]), 'b'), /Mismatched/);
  await assert.rejects(priceJobs([], Readable.from([start]), 'a'), /Incomplete/);
});
