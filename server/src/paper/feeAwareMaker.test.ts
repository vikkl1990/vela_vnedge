import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { DEFAULT_CONFIG } from '../config.ts';
import { PaperEngine } from './engine.ts';
import type { ExitBook } from './exitExecution.ts';
import type { ScanEvent, Side } from '../scanners/extractor.ts';

const time = 1800000900000 + 59_000;
const cell = { scannerId: 'test-native', symbol: 'ETHUSD', tf: '15m' };

function setup(t: TestContext, side: Side = 'long', ratioDistance = 0.65, book = 0) {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.incubator.paperOnlyCells = [cell];
  cfg.feeAwareMakerCells = [cell];
  Object.assign(cfg.paper, {
    initialEquity: 1000,
    latencyMs: 100,
    minRiskFeeRatio: 6,
    maxSignalAgeSec: 90,
    useSpread: true,
    requireQuote: true,
    quoteMaxAgeMs: 1000,
    skipScriptStops: true,
    feeRatePct: 0.05,
    makerFeeRatePct: 0.02,
    feeTaxPct: 18,
    fillSource: 'candles',
    limitEntry: undefined,
  });
  cfg.scanners[cell.scannerId] = {
    enabled: true,
    symbols: null,
    timeframes: null,
    exitMode: 'both',
    entryProtection: 'native',
    entryExecution: 'market',
    exit: { scriptTargets: 'use' },
  };
  let now = time,
    depth: ExitBook | null = null,
    bid = 99.99,
    ask = 100.01;
  const e = new PaperEngine(db, () => cfg, { book, now: () => now });
  e.causalExits = true;
  e.quotes = {
    executable: (_symbol, direction) => (direction === 'buy' ? ask : bid),
    markState: () => ({ bestBid: bid, bestAsk: ask, quoteAt: now, quoteExchangeAt: now, at: now }),
  };
  e.makerFillBook = () => depth;
  const direction = side === 'long' ? 1 : -1;
  const event: ScanEvent = {
    kind: 'entry',
    side,
    price: 100,
    sl: 100 - direction * ratioDistance,
    tp: [100 + direction, 100 + 2 * direction],
    label: 'entry',
    message: '',
    source: 'alert',
    barTime: Math.floor(time / 900000) * 900000 - 900000,
    barIndex: 30,
  };
  const enter = () =>
    e.onEntry(event, {
      ...cell,
      scannerName: 'Native',
      exitMode: 'both',
      market: { tickSize: 0.01, contractValue: 0.01 },
      at: now,
      refPrice: 100,
      atr: 1,
      signalId: null,
    });
  const observe = (offset: number, b = 99.99, a = 100.01, acknowledge = true) => {
    now = time + offset;
    bid = b;
    ask = a;
    depth = {
      receivedAt: now,
      exchangeAt: now,
      bids: [{ price: b, size: 10000 }],
      asks: [{ price: a, size: 10000 }],
    };
    if (acknowledge) e.observeMakerBook(cell.symbol, depth, now, 'tick-depth-v1');
  };
  const tick = (price: number) => e.onTrade(cell.symbol, price, 5000, now, now, String(now));
  return { db, cfg, e, enter, observe, tick, event };
}

for (const side of ['long', 'short'] as const) {
  test(`native ${side} uses genuine maker fees after resting and retains its original bracket`, (t) => {
    const x = setup(t, side);
    const print = side === 'long' ? 99.99 : 100.01;
    assert.match(x.enter().reason ?? '', /fee-aware post-only limit/);
    assert.equal(x.e.pendingEntries()[0].limit!.expiresAt, time + 31_000);
    x.observe(101, 99.99, 100.01, false);
    x.tick(print);
    assert.equal(x.e.openPositions().length, 0);
    x.observe(200);
    x.tick(100); // A touch does not fill the limit.
    assert.equal(x.e.openPositions().length, 0);
    x.observe(300);
    x.tick(print);
    const p = x.e.openPositions()[0];
    assert.equal(p.entryPrice, 100);
    assert.equal(p.slOriginal, x.event.sl);
    assert.deepEqual(p.tp, x.event.tp);
    const report = x.db.get<{ evidence: string }>('SELECT evidence FROM paper_maker_reports')!;
    assert.equal(JSON.parse(report.evidence).limit.model, 'tick-depth-v1');
    assert.equal(p.fills[0].liquidity, 'maker');
    assert.equal(x.cfg.paper.minRiskFeeRatio, 6);
  });
}

test('post-only fallback still rejects tight stops, crossed native levels and non-Paper entries', (t) => {
  const low = setup(t, 'long', 0.22);
  assert.match(low.enter().reason ?? '', /stop too tight for fees/);
  const crossed = setup(t, 'short');
  crossed.observe(0, 100.7, 100.71);
  assert.match(crossed.enter().reason ?? '', /scanner stop or targets/);
  const shadow = setup(t, 'long', 0.65, 2);
  assert.match(shadow.enter().reason ?? '', /reserved for paper/);
});

test('a widened spread, a crossed arrival or existing risk veto still blocks maker entries', (t) => {
  const wide = setup(t);
  assert.equal(wide.enter().action, 'pending');
  wide.observe(200);
  wide.observe(300, 99.6, 100.4);
  wide.tick(99.98);
  assert.equal(wide.e.openPositions().length, 0);
  assert.equal(wide.e.pendingEntries().length, 0);
  const cross = setup(t);
  assert.equal(cross.enter().action, 'pending');
  cross.observe(101, 99.95, 99.99);
  assert.equal(cross.e.pendingEntries().length, 0);
  const veto = setup(t);
  veto.e.risk = { gate: () => ({ reject: 'cooldown', leverageMult: 1 }), exposureCheck: () => null };
  assert.equal(veto.enter().reason, 'risk cooldown');
});

test('candles cannot fill the fallback and expiry cannot be extended by delayed prints', (t) => {
  const x = setup(t);
  assert.equal(x.enter().action, 'pending');
  x.observe(101);
  x.observe(1100);
  x.e.onBar(cell.symbol, { time: time + 1000, high: 101, low: 99, close: 100, volume: 100 }, time + 1100);
  assert.equal(x.e.openPositions().length, 0);
  assert.equal(x.e.pendingEntries().length, 1);

  x.observe(31_001);
  x.tick(99.99);
  assert.equal(x.e.openPositions().length, 0);
  x.e.housekeeping(time + 31_001);
  assert.equal(x.e.pendingEntries().length, 0);
});

test('native geometry breached before order arrival cancels the intent', (t) => {
  const x = setup(t);
  assert.equal(x.enter().action, 'pending');
  x.observe(50);
  x.tick(99.3);
  assert.equal(x.e.pendingEntries().length, 0);
  x.observe(200);
  x.tick(99.99);
  assert.equal(x.e.openPositions().length, 0);
});

test('disabling the rule or restarting cannot convert pending proof to a candle fill', (t) => {
  const x = setup(t);
  assert.equal(x.enter().action, 'pending');
  x.observe(101);
  x.cfg.feeAwareMakerCells = [];
  x.e.onBar(cell.symbol, { time: time + 1000, high: 101, low: 99, close: 100, volume: 100 }, time + 1100);
  assert.equal(x.e.openPositions().length, 0);
  assert.equal(x.e.pendingEntries().length, 0);

  const y = setup(t);
  assert.equal(y.enter().action, 'pending');
  y.observe(101);
  const restarted = new PaperEngine(y.db, () => y.cfg, { book: 0, now: () => time + 500 });
  assert.equal(restarted.pendingEntries().length, 0);
  assert.equal(restarted.openPositions().length, 0);
});

test('only the opted-in account cell receives a new policy identity', (t) => {
  const x = setup(t);
  const other = { ...cell, tf: '5m' };
  const optedIn = x.e.policyForCell(cell);
  const unaffected = x.e.policyForCell(other);
  const shadow = setup(t, 'long', 0.65, 2);
  const shadowBefore = shadow.e.policyForCell(cell);
  delete x.cfg.feeAwareMakerCells;
  delete shadow.cfg.feeAwareMakerCells;
  assert.notEqual(x.e.policyForCell(cell).strategyId, optedIn.strategyId);
  assert.equal(x.e.policyForCell(other).id, unaffected.id);
  assert.equal(shadow.e.policyForCell(cell).id, shadowBefore.id);
});
