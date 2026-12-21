import test from 'node:test';
import assert from 'node:assert/strict';
import { settleOriginal } from './eth-momentum.mjs';
import { feeFor } from '../server/src/paper/logic.ts';
import {
  contextAt,
  higher,
  frameMs,
  management,
  retreat,
  early,
  coverage,
  strategies,
  scope,
} from './eth-combined.mjs';
import { start, observe } from './eth-combined-study.mjs';
import { summary, calibrate, pulse } from './eth-combined-report.mjs';
const time = 1800000000000;
function scenario(side = 'long', tf = '1m') {
  const dir = side === 'long' ? 1 : -1;
  const cfg = {
    latencyMs: 1500,
    quoteMaxAgeMs: 10000,
    slippageBps: 2,
    depthUsdPerBp: 0,
    fallbackRR: [],
    liquidation: true,
    maxLeverage: 50,
    useSpread: true,
    requireQuote: true,
    feeRatePct: 0.05,
    makerFeeRatePct: 0.02,
    feeTaxPct: 18,
    minRiskFeeRatio: 10000,
    ethScannerPaper: { minMarginUsd: 50, maxMarginUsd: 100, minLeverage: 5, maxLeverage: 50 },
  };
  const fee = feeFor(1500, 18, 0.01, cfg);
  const p = {
    symbol: 'ETHUSD',
    tf,
    side,
    scannerId: 'a',
    entryAt: time,
    openedAt: time,
    entryPrice: 1500,
    riskAmount: 2.25,
    qty: 18,
    contractValue: 0.01,
    marginLeverage: 5,
    maintenanceMarginPct: 0.25,
    slOriginal: 1500 - dir * 10,
    legs: [0, 0, 18],
    tp: [1, 2, 3].map((i) => 1500 + dir * 10 * i),
    fills: [{ at: time, price: 1500, qty: 18, fee, reason: 'entry' }],
    liqPrice: 1500 - dir * 270,
  };
  const pending = {
    ready: time - 3000,
    at: time - 4500,
    quote_at: time - 4600,
    exchange_at: time - 4650,
    bid: 1500,
    ask: 1500.1,
    reference: 1500,
    stop: p.slOriginal,
    targets: p.tp,
    tick: 0.05,
  };
  return {
    pending,
    stop: p.slOriginal,
    item: { p, cfg, cell: { context: { direction: 'opposed' }, partialEligible: true } },
  };
}
function book(ms, bid = 1500, size = 50) {
  const at = time + ms,
    ask = bid + 0.1;
  return {
    kind: 'book',
    at,
    askUsed: 0,
    bidUsed: 0,
    book: {
      exchangeAt: at - 20,
      receivedAt: at - 10,
      asks: [{ price: ask, size }],
      bids: [{ price: bid, size }],
    },
    quote: { bestBid: bid, bestAsk: ask, timeMs: at - 20, bookTimeMs: at - 30, receivedAt: at - 10 },
  };
}
function history(tf) {
  const src = tf === '30m' ? '30m' : higher[tf],
    step = frameMs(src);
  return Array.from({ length: tf === '30m' ? 42 : 21 }, (_, i) => {
    const t = time - ((tf === '30m' ? 42 : 21) - i) * step;
    return {
      kind: 'candle_closed',
      source: 'execution-candles',
      symbol: 'ETHUSD',
      receivedAt: t + step + 10,
      payload: { tf: src, symbol: 'ETHUSD', historical: false, bar: { time: t, close: 1400 + i } },
    };
  });
}
test('every TF uses only fully received closed history and falls back through missing data', () => {
  for (const tf of Object.keys(higher)) {
    const candles = history(tf);
    for (const side of ['short', 'long']) {
      const context = contextAt(candles, tf, side, time + 100);
      assert.equal(context.direction, side === 'long' ? 'aligned' : 'opposed');
      assert.equal(context.end, time);
      assert.equal(contextAt(candles, tf, side, time + 10).direction, 'unknown');
      assert.equal(contextAt(candles, tf, side, time + frameMs(higher[tf]) * 2).direction, 'unknown');
      const s = scenario(side, tf);
      s.item.cell.context = context;
      assert.equal(start(s, 'combined', false).x.qtyOpen, 18);
    }
    candles.splice(6, 1);
    assert.equal(contextAt(candles, tf, 'long', time + 100).direction, 'unknown');
  }
});
test('30m requires both aligned half hours even if the last close arrived', () => {
  const bars = history('30m');
  bars.at(-2).receivedAt = time + 101;
  assert.equal(contextAt(bars, '30m', 'long', time + 100).direction, 'unknown');
  bars.at(-2).payload.historical = true;
  assert.equal(contextAt(bars, '30m', 'long', time + 102).direction, 'unknown');
});
test('higher context changes the clip and retains a funded runner, never gates direction', () => {
  for (let n = 4; n <= 60; n++)
    for (const c of ['opposed', 'aligned', 'neutral', 'unknown']) {
      const { legs } = management(n, c);
      assert.equal(
        legs.reduce((a, b) => a + b, 0),
        n,
      );
      assert(legs.every((x) => Number.isInteger(x) && x > 0));
    }
  assert(management(20, 'opposed').legs[0] > management(20, 'aligned').legs[0]);
});
test('early fill requires post-arrival quote, depth, original reservation and intact levels on both sides', () => {
  for (const side of ['long', 'short']) {
    const { item, pending } = scenario(side);
    const e = book(-1500);
    const a = early(item, pending, e, 0, false);
    assert(a && a.fee > 0 && a.margin >= 50 && a.margin <= 100);
    assert.equal(early(item, pending, e, 0, true), null);
    assert.equal(early(item, pending, e, 34, false), null);
    for (const key of ['receivedAt', 'timeMs', 'bookTimeMs'])
      for (const t of [e.at + 1, e.at - 1001, pending.ready - 1])
        assert.equal(early(item, pending, { ...e, quote: { ...e.quote, [key]: t } }, 0, false), null);
    assert.equal(early(item, pending, book(-2990), 0, false), null);
    assert.equal(early(item, { ...pending, stop: 1500.05 }, e, 0, false), null);
    assert.equal(early(item, { ...pending, targets: [1500] }, e, 0, false), null);
    assert.equal(early(item, { ...pending, quote_at: time }, e, 0, false), null);
    assert.equal(early(item, pending, book(-1000, 1501), 0, false), null);
    item.p.marginLeverage = 51;
    assert.equal(early(item, pending, e, 0, false), null);
  }
});
test('a consumed print cannot fill two scanner clips, a native partial is preserved', () => {
  const a = scenario(),
    b = scenario('long', '3m'),
    ra = start(a, 'combined', false),
    rb = start(b, 'combined', false);
  const prints = new Map(),
    e = {
      kind: 'trade',
      at: time + 2000,
      trade: { qty: 12, price: 1511, aggressor: 'buy', timeMs: time + 1990 },
      reserved: 2,
    };
  for (const [s, r] of [
    [a, ra],
    [b, rb],
  ])
    observe(s, r, e, new Map(), prints);
  assert.equal(ra.x.qtyOpen + rb.x.qtyOpen, 26);
  assert.equal(ra.x.fills[1].liquidity, 'maker');
  assert(ra.x.fills[1].fee > 0);
  assert.equal(a.item.p.fills.length, 1);
  a.item.cell.partialEligible = false;
  assert(!start(a, 'combined', false).partial);
});
test('two early orders share the same depth even when the observation is repeated', () => {
  const a = scenario(),
    b = scenario('long', '15m'),
    ra = start(a, 'entry', false),
    rb = start(b, 'entry', false);
  const used = new Map(),
    e = book(-1500, 1500, 40);
  e.askUsed = 5;
  observe(a, ra, e, used, new Map());
  observe(b, rb, structuredClone(e), used, new Map());
  assert(ra.early && !rb.early);
  assert.equal(rb.x.entryAt, time);
});
test('a retreat needs a distinct observation and a positive liquidation value', () => {
  const s = {},
    p = management(10, 'opposed');
  assert(!retreat(s, p, 10, 0.2));
  assert(!retreat(s, p, 10, 0.1));
  assert(!retreat(s, p, 11, -0.1));
  assert(retreat(s, p, 12, 0.1));
});
test('retreat observes latency and does not book the trigger price, runner leaves real quantity', () => {
  for (const key of ['retreat', 'runner']) {
    const s = scenario(),
      r = start(s, key, false),
      used = new Map();
    const feed = (e) => observe(s, r, e, used, new Map());
    feed(book(500, 1508));
    feed(book(1500, 1504));
    assert(r.guard);
    feed(book(3000, 1501));
    assert(!r.exit && !r.runnerTake);
    feed(book(3500, 1500));
    if (key === 'retreat') {
      assert.equal(r.exit.price, 1500);
      assert(r.exit.net < 0);
    } else {
      assert.equal(r.runnerTake.qty, 9);
      assert.equal(r.x.qtyOpen, 9);
    }
  }
});
test('cadence counts missed closes even when another job is duplicated, differentiates capacity from silence', () => {
  const job = { scanner_id: 'a', tf: '1m', ok: 1, bar_closed_at: time, delivered_at: time + 100 };
  const result = coverage({
    start: time,
    cutoff: time + 80000,
    assigned: [
      ['a', '1m'],
      ['b', '30m'],
    ],
    runs: [job, job],
    signals: [{ ...job, side: 'short', action: 'rejected:margin or leverage cap exhausted' }],
  });
  assert.deepEqual(
    result.map((r) => [r.expected, r.missed, r.duplicates, r.capacity, r.signals]),
    [
      [2, 1, 1, 1, 1],
      [1, 1, 0, 0, 0],
    ],
  );
});
function row(id, at, actual, value, stress = value) {
  const outcome = (v) => ({
    value: v,
    fees: 0.1,
    changed: true,
    stopped: false,
    retreat: {},
    terminal: at + 90,
  });
  return {
    id,
    scanner: 'a',
    tf: '1m',
    source: 'abc',
    policy: 'def',
    side: 'long',
    model: 'p',
    entryAt: at,
    exitAt: at + 100,
    risk: 1,
    reason: 'sl',
    fees: 0.1,
    actual,
    results: Object.fromEntries(
      strategies.map((k) => [k, { base: outcome(value), stress: outcome(stress) }]),
    ),
  };
}
test('matched metrics include fees, count winner cuts, and exclude both legs of a broken comparison', () => {
  const broken = row(3, time + 300, 100, 500);
  broken.results.combined.stress = { error: 'missing' };
  const m = summary([row(1, time, 1, 0.2), row(2, time + 200, -2, 1), broken], 'combined');
  assert.deepEqual(
    [m.closed, m.matched, m.originalNet, m.testNet, m.winnersCut, m.lossesToWins],
    [3, 2, -1, 1.2, 1, 1],
  );
  assert.equal(summary([], 'combined').testWR, null);
});
test('calibration cannot fit a later win, a boundary trade or another side or policy', () => {
  const rows = Array.from({ length: 6 }, (_, i) => row(i, time + i * 86400000, -1, 2));
  const fit = calibrate(rows, rows[5].entryAt);
  assert.equal(fit.rows[0].train, 5);
  assert.equal(fit.pick, 'entry');
  assert(fit.rows.every((r) => r.trainReview.includes('continuity')));
  assert.equal(calibrate(rows, rows[4].entryAt + 50).pick, 'scanner');
  const alt = { ...rows[1], side: 'short' };
  assert.notEqual(scope(alt), scope(rows[1]));
  assert.throws(() => calibrate([...rows, alt], time));
  assert.throws(() => calibrate([...rows, { ...rows[1], policy: 'new' }], time));
});

test('a trade through a native stop after acceleration is marked unmatched', () => {
  const s = scenario(),
    r = start(s, 'combined', false),
    pool = new Map();
  // Keep the native fill on the same side of the eight-hour boundary.
  s.item.p.entryAt -= 1;
  observe(s, r, book(-1500), pool, new Map());
  assert(r.early && !r.error);
  observe(s, r, book(-500, 1489), pool, new Map());
  assert.equal(r.error, 'Level before native entry');
});
test('a depth break prevents spending the next print on an excluded path', () => {
  const s = scenario(),
    r = start(s, 'combined', false),
    prints = new Map();
  r.gap = true;
  observe(
    s,
    r,
    {
      kind: 'trade',
      at: time + 3000,
      trade: { timeMs: time + 2999, price: 1511, qty: 18, aggressor: 'buy' },
      reserved: 0,
    },
    new Map(),
    prints,
  );
  assert.equal(prints.size, 0);
  assert.equal(r.x.qtyOpen, 18);
});
test('the pulse separates open independent sides from missing scanner delivery', () => {
  const job = {
    scanner_id: 'a',
    tf: '1m',
    ok: 1,
    bar_closed_at: time,
    delivered_at: time + 100,
    queue_ms: 40,
  };
  const [r] = pulse({
    start: time,
    cutoff: time + 50000,
    runs: [job],
    assigned: [['a', '1m']],
    signals: [],
    open: [
      { ...job, side: 'long' },
      { ...job, side: 'short' },
    ],
  });
  assert.deepEqual([r.openLong, r.openShort, r.status, r.maxDeliveryMs], [1, 1, 'no entry signal', 100]);
});
test('a partially executed retreat retains the original funding and close on the residual size', () => {
  const s = scenario(),
    r = start(s, 'runner', false),
    pool = new Map();
  for (const e of [book(500, 1508), book(1500, 1504), book(3500, 1503)]) observe(s, r, e, pool, new Map());
  assert(r.runnerTake);
  s.item.p.fills.push(
    { reason: 'funding', pnl: -0.18, at: time + 5000 },
    { reason: 'tp3', price: 1530, qty: 18, at: time + 20000, liquidity: 'maker' },
  );
  const value = settleOriginal(r, s.item);
  assert.equal(r.x.qtyOpen, 0);
  assert(Math.abs(value - (0.09 * (3 + 30) - 0.09 - r.x.fees)) < 1e-8);
});
test('earlier exposure across a funding boundary is excluded', () => {
  const s = scenario(),
    r = start(s, 'entry', false);
  observe(s, r, book(-1500), new Map(), new Map());
  assert.equal(r.error, 'Funding before native entry');
});
