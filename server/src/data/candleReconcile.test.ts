import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { CandleStore, RECONCILE_DELAYS_MS, reconcileDelaysFromEnv, type Bar } from './candleStore.ts';

const M15 = 900_000;
const T0 = Date.UTC(2026, 11, 6, 18, 0);

const bar = (time: number, o: number, h: number, l: number, c: number, v: number): Bar => ({
  time,
  open: o,
  high: h,
  low: l,
  close: c,
  volume: v,
});
const asRest = (b: Bar) => ({
  time: b.time / 1000,
  open: b.open,
  high: b.high,
  low: b.low,
  close: b.close,
  volume: b.volume,
});

function fixture(final: Bar[], tf = '15m') {
  const feed: any = new EventEmitter();
  feed.subscribe = () => {};
  feed.connected = true;
  const calls: any[][] = [];
  const rest: any = {
    candles: async (...a: any[]) => {
      calls.push(a);
      return final.map(asRest);
    },
  };
  const cs = new CandleStore(rest, feed, 100);
  const step = tf === '15m' ? M15 : 60_000;
  // the websocket's version: the high and low stop short of the final bar and the close is a few ticks off
  const mine = [
    bar(T0 - step, 100, 101, 99, 100.5, 1000),
    bar(T0, 100.5, 101.5, 100, 101, 1200),
    bar(T0 + step, 101, 101.2, 100.8, 101.1, 10),
  ];
  const series: any = {
    symbol: 'ETHUSD',
    tf,
    bars: mine.map((b) => ({ ...b })),
    loaded: true,
    loading: null,
    maxBars: 100,
    lastClosedEmitted: T0,
    lastClosedAt: 0,
    loadedAt: 0,
    unfillable: new Set(),
    dormant: false,
    backfilling: null,
  };
  (cs as any).series.set(`ETHUSD:${tf}`, series);
  const revisions: any[] = [];
  const bars: any[] = [];
  cs.on('revision', (e) => revisions.push(e));
  cs.on('bar', (e) => bars.push(e));
  return { cs, feed, series, calls, revisions, bars };
}

test('a closed bar the websocket left short is replaced by the exchange bar, and the change is reported', async () => {
  const final = [bar(T0 - M15, 100, 101.2, 98.9, 100.5, 1004), bar(T0, 100.5, 101.9, 100, 101.3, 1215)];
  const { cs, series, calls, revisions } = fixture(final);
  const n = await cs.reconcileBars(series, T0);
  assert.equal(n, 2);
  assert.deepEqual(series.bars[0], final[0]);
  assert.deepEqual(series.bars[1], final[1]);
  // one request covers the announced bar and the one before it
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 4), ['ETHUSD', '15m', (T0 - M15) / 1000, T0 / 1000 + 900]);
  assert.equal(revisions.length, 2, 'each replaced bar raises the existing revision event');
  assert.equal(revisions[1].source, 'rest');
  assert.equal(revisions[1].previous.high, 101.5);
  assert.equal(revisions[1].bar.high, 101.9);
  const st = cs.integrity().reconcile;
  assert.equal(st.barsChecked, 2);
  assert.equal(st.barsRevised, 2);
  assert.equal(st.closeRevised, 1, 'only the second bar changed its close');
  assert.ok(Math.abs(st.maxCloseBps - 29.6) < 0.2, `largest close change ${st.maxCloseBps}`); // 101 -> 101.3
});

test('a bar that already matches is left alone, and the forming bar is never touched', async () => {
  const same = [bar(T0 - M15, 100, 101, 99, 100.5, 1000), bar(T0, 100.5, 101.5, 100, 101, 1200)];
  const forming = bar(T0 + M15, 50, 60, 40, 55, 7);
  const { cs, series, revisions } = fixture([...same, forming]);
  assert.equal(await cs.reconcileBars(series, T0), 0);
  assert.equal(revisions.length, 0);
  assert.equal(series.bars[2].open, 101, 'the forming bar keeps the websocket version');
  assert.equal(cs.integrity().reconcile.barsChecked, 2, 'only announced bars are compared');
});

test('nothing is requested while the feed is down or the series is being repaired', async () => {
  const final = [bar(T0, 100.5, 101.9, 100, 101.3, 1215)];
  const a = fixture(final);
  a.feed.connected = false;
  assert.equal(await a.cs.reconcileBars(a.series, T0), 0);
  assert.equal(a.calls.length, 0);
  const b = fixture(final);
  (b.cs as any).recovery.set('ETHUSD:15m', { generation: 1, from: T0 });
  assert.equal(await b.cs.reconcileBars(b.series, T0), 0);
  assert.equal(b.calls.length, 0);
  const c = fixture(final);
  c.series.backfilling = Promise.resolve(0);
  assert.equal(await c.cs.reconcileBars(c.series, T0), 0);
  assert.equal(c.calls.length, 0);
});

test('a feed that drops while REST answers leaves the series to its recovery path', async () => {
  const final = [bar(T0, 100.5, 101.9, 100, 101.3, 1215)];
  const { cs, feed, series } = fixture(final);
  (cs as any).rest.candles = async () => {
    feed.connected = false;
    return final.map(asRest);
  };
  assert.equal(await cs.reconcileBars(series, T0), 0);
  assert.equal(series.bars[1].high, 101.5);
});

test('a late websocket update does not put the websocket version of a settled bar back', async () => {
  const final = [bar(T0, 100.5, 101.9, 100, 101.3, 1215)];
  const { cs, series } = fixture(final);
  await cs.reconcileBars(series, T0);
  const stale = bar(T0, 100.5, 101.5, 100, 101, 1200);
  assert.equal((cs as any).merge(series, stale, 'ws'), false);
  assert.equal(series.bars[1].close, 101.3);
  // a newer period still merges as before
  assert.equal((cs as any).merge(series, bar(T0 + M15, 101, 102, 100.9, 101.8, 50), 'ws'), true);
  assert.equal(series.bars[2].close, 101.8);
});

test('a rate-limit answer is counted, pauses the queue and never throws', async () => {
  const { cs, series } = fixture([]);
  (cs as any).rest.candles = async () => {
    throw Object.assign(new Error('Delta rate limited'), { status: 429 });
  };
  (cs as any).reconcileQueue.push({ s: series, barTime: T0 });
  (cs as any).pumpReconcile();
  await new Promise((r) => setImmediate(r));
  assert.equal(cs.integrity().reconcile.errors, 1);
  assert.ok((cs as any).reconcilePausedUntil > Date.now(), 'paused');
  (cs as any).reconcileQueue.push({ s: series, barTime: T0 });
  (cs as any).pumpReconcile();
  assert.equal(
    (cs as any).reconcileQueue.length,
    0,
    'queued work is dropped while paused; the next bar repairs it',
  );
});

test('a live close of a 15m series schedules a pass at each delay; 1m and catch-up closes schedule none; stopping cancels', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const final = [bar(T0, 100.5, 101.9, 100, 101.3, 1215)];
  const { cs, series, calls } = fixture(final);
  cs.startMaintenance({ reconcileDelaysMs: [20_000, 90_000] });
  const closeAt = T0 + M15 + 1500;
  // the live close of the bar that ended at T0 + M15
  series.bars.push(bar(T0 + 2 * M15, 1, 1, 1, 1, 1));
  (cs as any).emitClosed(series, series.bars[2], closeAt);
  assert.equal((cs as any).reconcileTimers.size, 2);
  // a catch-up announcement does not schedule
  (cs as any).emitClosed({ ...series, lastClosedEmitted: 0 }, series.bars[1], T0 + 10 * M15, true);
  assert.equal((cs as any).reconcileTimers.size, 2);
  // a 1m series never schedules
  const one: any = { ...series, tf: '1m', lastClosedEmitted: 0 };
  (cs as any).series.set('ETHUSD:1m', one);
  (cs as any).emitClosed(one, bar(T0, 1, 1, 1, 1, 1), T0 + 61_500);
  assert.equal((cs as any).reconcileTimers.size, 2);
  t.mock.timers.tick(20_000);
  assert.equal((cs as any).reconcileTimers.size, 1);
  cs.stopMaintenance();
  assert.equal((cs as any).reconcileTimers.size, 0, 'stopping cancels the pending pass');
  t.mock.timers.tick(100_000);
  assert.equal(calls.length <= 1, true);
});

test('the delay list: default, off, overrides and rejected values', () => {
  assert.deepEqual(reconcileDelaysFromEnv(undefined), RECONCILE_DELAYS_MS);
  assert.deepEqual(reconcileDelaysFromEnv(''), RECONCILE_DELAYS_MS);
  assert.deepEqual(reconcileDelaysFromEnv('off'), []);
  assert.deepEqual(reconcileDelaysFromEnv('OFF'), []);
  assert.deepEqual(reconcileDelaysFromEnv('0'), []);
  assert.deepEqual(reconcileDelaysFromEnv('90000, 15000'), [15_000, 90_000]);
  assert.deepEqual(reconcileDelaysFromEnv('10'), RECONCILE_DELAYS_MS, 'under a second is refused');
  assert.deepEqual(reconcileDelaysFromEnv('abc'), RECONCILE_DELAYS_MS);
  assert.deepEqual(
    reconcileDelaysFromEnv('1000,9999999'),
    RECONCILE_DELAYS_MS,
    'over ten minutes is refused',
  );
});

for (const invalidation of ['reconnect', 'stop', 'restart', 'resync'] as const) {
  test(`an in-flight reconciliation cannot revise candles after ${invalidation}`, async () => {
    const f = fixture([]);
    let finish!: (rows: any[]) => void;
    (f.cs as any).rest.candles = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const pending = f.cs.reconcileBars(f.series, T0);
    if (invalidation === 'reconnect') {
      f.feed.connected = false;
      f.feed.emit('status', { connected: false });
      f.feed.connected = true;
      f.feed.emit('status', { connected: true });
      (f.cs as any).recovery.clear();
    } else if (invalidation === 'resync') {
      const oldFinish = finish;
      (f.cs as any).rest.candles = async () => [];
      await f.cs.resync('ETHUSD', '15m');
      finish = oldFinish;
    } else {
      f.cs.stopMaintenance();
      if (invalidation === 'restart') f.cs.startMaintenance({ reconcileDelaysMs: [] });
    }
    f.series.bars[1].close = 102;
    finish([asRest(bar(T0, 100.5, 103, 100, 100.5, 1200))]);
    try {
      assert.equal(await pending, 0);
      assert.equal(f.series.bars[1].close, 102);
      assert.equal(f.revisions.length, 0);
      assert.equal((f.cs as any).reconciled.get(f.series)?.has(T0) ?? false, false);
    } finally {
      f.cs.stopMaintenance();
    }
  });
}

test('a newer reconciliation wins when overlapping responses complete in reverse order', async () => {
  const f = fixture([]);
  const replies: Array<(rows: any[]) => void> = [];
  (f.cs as any).rest.candles = () => new Promise((resolve) => replies.push(resolve));
  const older = f.cs.reconcileBars(f.series, T0);
  const newer = f.cs.reconcileBars(f.series, T0);
  replies[1]([asRest(bar(T0, 100.5, 103, 100, 102, 1200))]);
  assert.equal(await newer, 1);
  replies[0]([asRest(bar(T0, 100.5, 103, 100, 100.5, 1200))]);
  assert.equal(await older, 0);
  assert.equal(f.series.bars[1].close, 102);
  assert.equal(f.revisions.length, 1);
});

test('the first real REST 429 pauses reconciliation and drops queued work without retry', async (t) => {
  const { DeltaRest } = await import('../delta/rest.ts');
  const f = fixture([]);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return new Response('{}', { status: 429 });
  });
  (f.cs as any).rest = new DeltaRest();
  const before = Date.now();
  (f.cs as any).reconcileQueue.push({ s: f.series, barTime: T0 });
  (f.cs as any).pumpReconcile();
  while ((f.cs as any).reconcileActive) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.equal(f.cs.integrity().reconcile.errors, 1);
  assert.ok((f.cs as any).reconcilePausedUntil >= before + 30_000);
  (f.cs as any).reconcileQueue.push({ s: f.series, barTime: T0 });
  (f.cs as any).pumpReconcile();
  assert.equal(calls, 1);
  assert.equal((f.cs as any).reconcileQueue.length, 0);
});
