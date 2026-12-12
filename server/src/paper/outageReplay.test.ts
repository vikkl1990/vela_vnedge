import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { DEFAULT_CONFIG } from '../config.ts';
import { PaperEngine } from './engine.ts';
import { holdOutages, replayHeld, type SourceCandle } from './outageReplay.ts';

// Decision 355: a stop crossed while the engine was off closes the trade at the stop, at the bar that crossed it,
// before any price observed after the restart can reach the trade.
const T = 1800000000000, MIN = 60_000, DAY = 86_400_000;
function fixture(t: any, causal = true) {
  const cfg = structuredClone(DEFAULT_CONFIG); cfg.execution.mode = 'paper';
  Object.assign(cfg.paper, { initialEquity: 1000, sizingMode: 'margin', marginPerTrade: 150, maxStopLossPct: 3,
    minRiskFeeRatio: 0, maxSignalAgeSec: 0, minSizeShare: 0, slippageBps: 0, quotedSlippageBps: 0, depthUsdPerBp: 0,
    feeRatePct: 0, makerFeeRatePct: 0, feeTaxPct: 0, useSpread: false, requireQuote: false, quoteMaxAgeMs: 10000,
    liquidation: false, fillSource: 'candles', latencyMs: 1500, skipScriptStops: false, allowReversal: true, reversalMinR: 0,
    trailAfterR: 0, floorAtR: 0, trailSteps: [], staleBars: 0, earlyCut: undefined, earlyStall: undefined, stopSlipAtr: 0,
    tpSplit: [0, 0, 1], limitEntry: { enabled: false, tfs: [], atr: 0, bars: 2, books: [] } });
  const db = new Db(':memory:'); t.after(() => db.db.close()); let now = T;
  const make = () => { const e = new PaperEngine(db, () => cfg, { now: () => now }); e.causalExits = causal; return e; };
  let engine = make();
  const enter = (side: 'long' | 'short' = 'long') => {
    engine.commitDecision(() => engine.onEntry({ kind: 'entry', side, price: 100, sl: side === 'long' ? 98 : 102, tp: side === 'long' ? [102, 104, 106] : [98, 96, 94], source: 'alert', label: side, message: '', barTime: T - 900000, barIndex: 0 },
      { scannerId: 'audit', scannerName: 'audit', symbol: 'SOLUSD', tf: '15m', market: { contractValue: 1, tickSize: .01 }, atr: 1, refPrice: 100, at: now, signalId: null, exitMode: 'both' }));
    now = T + 2000; engine.onBar('SOLUSD', { time: T, close: 100, low: 100, high: 100, volume: 1 }, now);
    assert.equal(engine.openPositions().length, 1, 'the trade is open before the outage');
  };
  return { db, enter, get e() { return engine; }, tick: (stamp: number, price: number) => { now = stamp; engine.onTrade('SOLUSD', price, 5, stamp, stamp); },
    restartAt: (stamp: number) => { now = stamp; engine = make(); return engine; } };
}
const bar = (i: number, open: number, high: number, low: number, close: number) => ({ time: T + i * MIN, open, high, low, close, volume: 10 });

test('a stop crossed during an outage closes the trade at the stop, at that bar, not at the price seen on restart', t => {
  const x = fixture(t); x.enter();
  const e = x.restartAt(T + 3 * DAY);
  const held = e.holdOutage();
  assert.deepEqual(held.map(h => h.symbol), ['SOLUSD']);
  assert.ok(held[0].from >= T && held[0].from <= T + 2000, 'held from its last observation');
  // the price on restart is past the last target: before the replay it must not fill anything
  x.tick(T + 3 * DAY + 1000, 110);
  const p = e.openPositions()[0];
  assert.equal(p.status, 'open'); assert.equal(p.fills.filter(f => f.reason !== 'entry').length, 0, 'a held trade takes no print');
  const closed = e.replayOutage('SOLUSD', [bar(1, 100, 100.5, 99, 100), bar(2, 99, 99.2, 97.5, 97.8), bar(3, 97.8, 111, 97.8, 110)]);
  assert.equal(closed.length, 1);
  assert.equal(p.status, 'closed'); assert.equal(p.exitReason, 'sl'); assert.equal(p.exitPrice, 98);
  assert.equal(p.exitAt, T + 3 * MIN, 'stamped at the close of the bar that crossed the stop');
  assert.ok(p.realizedPnl < 0, 'a loss, not the gain the restart price showed');
  assert.equal(e.outageHeld().length, 0); assert.equal(e.openPositions().length, 0);
  assert.ok(e.exitExecution.state(p.id), 'the trade ran on the causal exit model');
  assert.equal(x.db.get<{ s: string }>("SELECT price_source s FROM orders WHERE position_id=? AND reason='sl'", p.id)?.s, 'outage-replay');
  const again = x.restartAt(T + 3 * DAY + 5000);
  assert.equal(again.openPositions().length, 0, 'the close is durable');
  assert.equal(again.trades()[0].exitReason, 'sl');
});

test('a bar that opens past the stop fills at its open', t => {
  const x = fixture(t); x.enter('short');
  const e = x.restartAt(T + DAY); e.holdOutage();
  const [p] = e.replayOutage('SOLUSD', [bar(1, 100, 101, 99.5, 100.5), bar(2, 103, 104, 102.5, 103.5)]);
  assert.equal(p.exitReason, 'sl'); assert.equal(p.exitPrice, 103); assert.equal(p.exitAt, T + 3 * MIN);
});

test('a stop that held through the outage leaves the trade open; the tape fills its target once released', t => {
  const x = fixture(t); x.enter();
  const e = x.restartAt(T + DAY); e.holdOutage();
  assert.equal(e.replayOutage('SOLUSD', [bar(1, 100, 107, 98.5, 106.5), bar(2, 106.5, 107, 106, 106.8)]).length, 0);
  const p = e.openPositions()[0];
  assert.equal(p.status, 'open'); assert.equal(e.outageHeld().length, 1, 'held until released');
  x.tick(T + DAY + 1000, 106.8); assert.equal(p.status, 'open');
  e.releaseOutage('SOLUSD'); assert.equal(e.outageHeld().length, 0);
  x.tick(T + DAY + 2000, 106.8);
  assert.equal(p.status, 'closed'); assert.equal(p.exitReason, 'tp3'); assert.equal(p.exitPrice, 106);
});

test('a trade observed moments before the restart is not held, and bars of another market replay nothing', t => {
  const x = fixture(t); x.enter();
  const quick = x.restartAt(T + 60_000);
  assert.equal(quick.holdOutage().length, 0, 'a one-minute restart is not an outage');
  const e = x.restartAt(T + DAY); e.holdOutage();
  assert.equal(e.replayOutage('BTCUSD', [bar(1, 100, 100, 90, 90)]).length, 0);
  assert.equal(e.openPositions()[0].status, 'open');
});

test('a legacy candle-model trade replays the gap through its own bar model', t => {
  const x = fixture(t, false); x.enter();
  const e = x.restartAt(T + DAY); e.holdOutage();
  const [p] = e.replayOutage('SOLUSD', [bar(1, 100, 100.5, 99, 100), bar(2, 99, 99.2, 97.5, 97.8)]);
  assert.equal(p.status, 'closed'); assert.equal(p.exitReason, 'sl'); assert.equal(p.exitPrice, 98); assert.equal(p.exitAt, T + 3 * MIN);
});

// ---- reading the gap from the exchange ----
const candle = (i: number, open: number, high: number, low: number, close: number): SourceCandle => ({ time: (T + i * MIN) / 1000, open, high, low, close, volume: 10 });

test('replayHeld reads the gap in day windows, replays it and releases the market', async t => {
  const x = fixture(t); x.enter();
  const e = x.restartAt(T + 2.5 * DAY);
  const held = holdOutages([e]);
  assert.equal(held.length, 1); assert.deepEqual(held[0].ids, [e.openPositions()[0].id]);
  const calls: Array<[string, number, number]> = [];
  const fetch = async (_s: string, tf: string, a: number, b: number) => { calls.push([tf, a * 1000, b * 1000]); return a * 1000 === T + DAY ? [candle(1440 + 5, 99, 99.5, 97, 97.5)] : a * 1000 === T ? [candle(1, 100, 100.4, 99.6, 100)] : []; };
  const notes: string[] = [];
  const [r] = await replayHeld(held, fetch, { now: () => T + 2.5 * DAY, notify: n => notes.push(n) });
  assert.deepEqual(calls.map(c => c[0]), ['1m', '1m', '1m'], 'three day windows, no 5m needed');
  assert.equal(calls[2][2], T + 2.5 * DAY, 'the last window ends now');
  assert.equal(r.closed.length, 1); assert.equal(r.closed[0].exitReason, 'sl'); assert.equal(r.closed[0].exitAt, T + (1440 + 6) * MIN);
  assert.equal(e.openPositions().length, 0); assert.equal(e.outageHeld().length, 0);
  assert.match(notes[0], /SOLUSD long #[0-9]+ closed at its stop/);
});

test('the part of a gap older than the 1m history is replayed from 5m candles first', async t => {
  const x = fixture(t); x.enter();
  const e = x.restartAt(T + DAY);
  const held = holdOutages([e]);
  // 1m candles exist only for the last hour; the stop was crossed two hours in, visible at 5m only
  const fetch = async (_s: string, tf: string, a: number, b: number) => tf === '1m'
    ? [candle(1440 - 60, 105, 105.2, 104.8, 105)]
    : (assert.equal(a * 1000, T), assert.equal(b * 1000, T + (1440 - 60) * MIN), [candle(120, 99, 99.2, 97.6, 98.5)]);
  const [r] = await replayHeld(held, fetch, { now: () => T + DAY });
  assert.equal(r.closed.length, 1); assert.equal(r.closed[0].exitPrice, 98);
  assert.equal(r.closed[0].exitAt, T + 125 * MIN, 'stamped at the close of the 5m bar');
});

test('a market whose candles cannot be read is retried, then released with an alert', async t => {
  const x = fixture(t); x.enter();
  const e = x.restartAt(T + DAY);
  const held = holdOutages([e]);
  let n = 0; const notes: string[] = [];
  const [r] = await replayHeld(held, async () => { n++; throw new Error('HTTP 503'); }, { now: () => T + DAY, notify: m => notes.push(m), attempts: 3, retryMs: 1 });
  assert.equal(n, 3); assert.match(r.error ?? '', /503/);
  assert.equal(e.outageHeld().length, 0, 'released so the trade is watched again');
  assert.equal(e.openPositions().length, 1);
  assert.match(notes[0], /Outage replay failed for SOLUSD/);
});
