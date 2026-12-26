import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { DEFAULT_CONFIG } from '../config.ts';
import { PaperEngine } from './engine.ts';
import { PaperExitExecution, CAUSAL_CANDLE_VERSION, priceExit, type ExitBook } from './exitExecution.ts';
import { TapeAudit } from '../execution/tapeAudit.ts';
import { fillExit } from './logic.ts';

const T = 1_800_000_000_000;
const book = (at: number, bid = 93, ask = 94, size = 10000): ExitBook => ({
  receivedAt: at,
  exchangeAt: at,
  bids: [{ price: bid, size }],
  asks: [{ price: ask, size }],
});
function setup(
  t: any,
  causal = true,
  side: 'long' | 'short' = 'long',
  over: Record<string, unknown> = {},
  which = 0,
) {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  let now = T;
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.execution.mode = 'paper';
  Object.assign(cfg.paper, {
    initialEquity: 1000,
    sizingMode: 'risk',
    riskPerTradePct: 1,
    maxStopLossPct: 0,
    maxSignalAgeSec: 0,
    minRiskFeeRatio: 0,
    useSpread: false,
    requireQuote: false,
    slippageBps: 0,
    feeRatePct: 0,
    makerFeeRatePct: 0,
    liquidation: false,
    latencyMs: 100,
    trailAfterR: 0,
    floorAtR: 0,
    trendExit: undefined,
    earlyStall: undefined,
    limitEntry: undefined,
    skipScriptStops: false,
    ...over,
  });
  let e = new PaperEngine(db, () => cfg, { now: () => now, book: which });
  e.causalExits = causal;
  e.sourceHashFor = () => 'source';
  const d = e.onEntry(
    {
      kind: 'entry',
      side,
      price: 100,
      sl: side === 'long' ? 95 : 105,
      tp: [],
      label: 'entry',
      message: '',
      source: 'alert',
      barTime: 0,
      barIndex: 0,
    },
    {
      scannerId: 'test',
      scannerName: 'test',
      symbol: 'BTCUSD',
      tf: '15m',
      market: { tickSize: 0.01, contractValue: 1 },
      refPrice: 100,
      at: now,
      signalId: null,
      exitMode: 'both',
    },
  );
  now += 200;
  e.onBar('BTCUSD', { time: T, high: 100, low: 100, close: 100 }, now);
  const p = e.position(d.pendingId ?? d.position!.id)!;
  assert.ok(p);
  assert.equal(p.status, 'open');
  return {
    db,
    cfg,
    p,
    get e() {
      return e;
    },
    get now() {
      return now;
    },
    at: (x: number) => {
      now = x;
    },
    restart: () => {
      e = new PaperEngine(db, () => cfg, { now: () => now, book: which });
      e.causalExits = causal;
      return e.position(p.id)!;
    },
  };
}
test('same candle: old engine books the stop; causal engine retains exposure until executable report', (t) => {
  const old = setup(t, false),
    fresh = setup(t);
  old.at(T + 300);
  fresh.at(T + 300);
  for (const x of [old, fresh]) x.e.onBar('BTCUSD', { time: T, high: 100, low: 94, close: 94 }, x.now);
  assert.equal(old.p.exitPrice, 95);
  assert.equal(fresh.p.status, 'open');
  assert.equal(fresh.p.fills.length, 1);
  assert.equal(fresh.e.pendingExits()[0].ready_at, T + 400);
  assert.equal(fresh.e.settleExits('BTCUSD', book(T + 399), T + 399), 0);
  fresh.at(T + 400);
  assert.equal(fresh.e.settleExits('BTCUSD', book(T + 400), T + 400), 1);
  assert.equal(fresh.p.exitPrice, 93);
  assert.equal(fresh.p.exitAt, T + 400);
  assert.equal(fresh.p.riskAmount, old.p.riskAmount);
  assert.equal(
    fresh.db.get<any>('SELECT price_source FROM orders WHERE reason=?', 'sl')!.price_source,
    'depth',
  );
  assert.equal(fresh.e.settleExits('BTCUSD', book(T + 401), T + 401), 0);
});
test('new candle-mode positions react to live trades and shorts buy executable asks', (t) => {
  const x = setup(t, true, 'short');
  x.at(T + 300);
  x.e.onTrade('BTCUSD', 106, 1, T + 299, T + 300);
  assert.equal(x.e.pendingExits()[0].trigger_at, T + 300);
  assert.equal(x.p.status, 'open');
  x.at(T + 400);
  x.e.settleExits('BTCUSD', book(T + 400, 106, 107), T + 400);
  assert.equal(x.p.exitPrice, 107);
});

test('late ticks cannot trigger exits, ratchet stops, refresh marks or suppress candle fallback', (t) => {
  for (const side of ['long', 'short'] as const) {
    const x = setup(t, true, side, { trailAfterR: 0.5, trailGiveBackPct: 10, floorAtR: 0 });
    x.at(T + 20000);
    const stop = x.p.sl,
      mark = x.e.mark('BTCUSD');
    for (const price of [94, 106]) x.e.onTrade('BTCUSD', price, 1, T + 1000, x.now);
    assert.equal(x.e.pendingExits().length, 0);
    assert.equal(x.p.sl, stop);
    assert.equal(x.e.view(x.p).execution!.desiredStop, null);
    assert.equal(x.e.mark('BTCUSD'), mark);
    assert.equal(x.e.tapeActive('BTCUSD', x.now), false);
    const price = side === 'long' ? 94 : 106;
    x.e.onBar('BTCUSD', { time: T, high: 106, low: 94, close: price }, x.now);
    assert.equal(x.e.pendingExits()[0].trigger_at, x.now, 'fresh candle close remains available');
  }
});

test('a delayed packet after restart cannot invent an exit; the next fresh tick still acts', (t) => {
  const x = setup(t);
  x.at(T + 600000);
  const p = x.restart();
  x.e.onTrade('BTCUSD', 94, 1, T + 1000, x.now);
  assert.equal(x.e.pendingExits().length, 0);
  assert.equal(p.status, 'open');
  assert.equal(x.e.tapeActive('BTCUSD', x.now), false);
  x.e.onTrade('BTCUSD', 94, 1, x.now - 100, x.now);
  assert.equal(x.e.pendingExits()[0].trigger_at, x.now);
});
test('missing, stale, future and pre-arrival depth cannot close an exit or release margin', (t) => {
  const x = setup(t);
  x.at(T + 300);
  x.e.onTrade('BTCUSD', 94, 1, T + 300, T + 300);
  const qty = x.p.qtyOpen,
    fees = x.p.fees;
  for (const b of [null, book(T + 399), book(T + 401), { ...book(T + 400), exchangeAt: T - 10000 }])
    x.e.settleExits('BTCUSD', b, T + 400);
  assert.equal(x.p.qtyOpen, qty);
  assert.equal(x.p.fees, fees);
  assert.equal(x.p.status, 'open');
  assert.equal(x.e.pendingExits().length, 1);
  assert.equal(x.db.get<any>('SELECT count(*) n FROM paper_exit_reports')!.n, 0);
});
test('partial exit, restart and repeated snapshot preserve residual exposure exactly', (t) => {
  const x = setup(t);
  assert.equal(x.p.qty, 2);
  x.at(T + 300);
  x.e.onTrade('BTCUSD', 94, 1, T + 300, T + 300);
  x.at(T + 400);
  x.e.settleExits('BTCUSD', book(T + 400, 93, 94, 1), T + 400);
  assert.equal(x.p.qtyOpen, 1);
  assert.equal(x.p.status, 'open');
  assert.equal(x.e.pendingExits()[0].status, 'partial');
  const p = x.restart();
  x.at(T + 500);
  x.e.settleExits('BTCUSD', book(T + 400, 93, 94, 1), T + 500);
  assert.equal(p.qtyOpen, 1);
  x.at(T + 600);
  x.e.settleExits('BTCUSD', book(T + 600, 92, 94, 1), T + 600);
  assert.equal(p.status, 'closed');
  assert.equal(
    p.fills.slice(1).reduce((s, f) => s + f.qty, 0),
    2,
  );
  assert.equal(p.realizedPnl, -15);
  assert.equal(x.e.pendingExits().length, 0);
});
test('duplicate exit requests do not create duplicate sells, and a rebound does not cancel a sent market exit', (t) => {
  const x = setup(t);
  x.at(T + 300);
  x.e.onTrade('BTCUSD', 94, 1, T + 300, T + 300);
  x.e.closeManual(x.p.id);
  x.e.closeManual(x.p.id);
  assert.equal(x.db.get<any>('SELECT count(*) n FROM paper_exit_intents')!.n, 1);
  assert.equal(x.p.status, 'open');
  x.at(T + 400);
  x.e.settleExits('BTCUSD', book(T + 400, 97, 98), T + 400);
  assert.equal(x.p.exitPrice, 97);
});
test('report-write failure rolls back fill, liquidity consumption and emitted closure', (t) => {
  const x = setup(t);
  let closed = 0;
  x.e.on('trade', () => closed++);
  x.at(T + 300);
  x.e.onTrade('BTCUSD', 94, 1, T + 300, T + 300);
  x.db.db.exec(
    "CREATE TRIGGER fail_report BEFORE INSERT ON paper_exit_reports BEGIN SELECT RAISE(ABORT,'test failure'); END",
  );
  x.at(T + 400);
  x.e.settleExits('BTCUSD', book(T + 400), T + 400);
  assert.equal(x.p.status, 'open');
  assert.equal(x.p.fills.length, 1);
  assert.equal(closed, 0);
  assert.equal(x.db.get<any>('SELECT count(*) n FROM paper_exit_liquidity')!.n, 0);
  x.db.db.exec('DROP TRIGGER fail_report');
  x.e.settleExits('BTCUSD', book(T + 400), T + 400);
  assert.equal(x.p.status, 'closed');
  assert.equal(closed, 1);
});
test('historical extremes cannot create a backdated exit or a retrospective trail', (t) => {
  const x = setup(t);
  x.at(T + 120000);
  x.e.onBar('BTCUSD', { time: T, high: 150, low: 80, close: 100 }, x.now, { historical: true });
  assert.equal(x.e.pendingExits().length, 0);
  assert.equal(x.p.sl, 95);
  x.e.onTrade('BTCUSD', 94, 1, x.now, x.now);
  assert.equal(x.e.pendingExits()[0].trigger_at, x.now);
});
test('each tighter stop waits its own latency, survives restart, and never widens', (t) => {
  for (const side of ['long', 'short'] as const) {
    const x = setup(t, true, side),
      dir = side === 'long' ? 1 : -1;
    x.e.exitExecution.amend(x.p, 100, T + 300, 100);
    x.e.exitExecution.amend(x.p, 100 + dir * 5, T + 399, 100);
    x.e.exitExecution.amend(x.p, 100 + dir * 2, T + 399, 100); // weaker must not replace the queue
    assert.equal(x.e.exitExecution.state(x.p.id)!.desired_stop, 100);
    assert.equal(x.e.exitExecution.state(x.p.id)!.queued_stop, 100 + dir * 5);
    const p = x.restart();
    assert.equal(x.e.exitExecution.acknowledge(p, T + 400), true);
    assert.equal(p.sl, 100, 'newer price must not activate after only 1 ms');
    assert.equal(x.e.exitExecution.state(p.id)!.ack_at, T + 499);
    assert.equal(x.e.exitExecution.acknowledge(p, T + 498), false);
    assert.equal(x.e.exitExecution.acknowledge(p, T + 499), true);
    assert.equal(p.sl, 100 + dir * 5);
    assert.equal(x.e.exitExecution.state(p.id)!.stop_active_at, T + 499);
  }
});
test('queued prices can both acknowledge when both deadlines passed; version 211 keeps its original behavior', (t) => {
  for (const version of [211, CAUSAL_CANDLE_VERSION]) {
    const x = setup(t);
    x.db.run('UPDATE paper_execution_positions SET version=? WHERE position_id=?', version, x.p.id);
    x.e.exitExecution.amend(x.p, 100, T + 300, 100);
    x.e.exitExecution.amend(x.p, 105, T + 399, 100);
    x.e.exitExecution.acknowledge(x.p, T + 500);
    assert.equal(x.p.sl, version === 211 ? 100 : 105);
    assert.equal(x.e.exitExecution.state(x.p.id)!.desired_stop, null);
    assert.equal(x.e.exitExecution.state(x.p.id)!.queued_stop, null);
    assert.equal(x.e.exitExecution.view(x.p.id)!.version, version);
  }
});
test('candle fallback keeps close/time protections without fills at the candle price', (t) => {
  const cases = [
    { reason: 'plan_time', over: {}, plan: true },
    // Decision 374: the ETH desk's window stop uses the same time exit, under its own reason.
    { reason: 'window_time', over: {}, window: true },
    { reason: 'cut', over: { earlyCut: { r: -0.1, minutes: 10 } } },
    { reason: 'stale', over: { staleBars: 0.05, staleMinR: 1 } },
    { reason: 'stalled', over: { earlyStall: { minR: 0.1, maxR: 0.4, minutes: 1 } }, peak: true },
    { reason: 'trend', over: { trendExit: { enabled: true, emaLen: 20, minR: 0 } } },
  ];
  for (const c of cases) {
    const x = setup(t, true, 'long', c.over);
    x.e.trendFor = () => -1;
    // A position keeps the policy frozen at its entry, so the setting is placed on that snapshot.
    if (c.window) (x.p as any).policy.paper.ethScannerPaper = { windowStopMinutes: 1 };
    if (c.plan) x.p.executionPlan = { executionVersion: CAUSAL_CANDLE_VERSION, maxHoldMinutes: 1 } as any;
    if (c.peak) x.e.onTrade('BTCUSD', 101, 1, T + 300, T + 300);
    x.at(T + 120000);
    x.e.onBar('BTCUSD', { time: T + 60000, open: 100, high: 100, low: 98, close: 99 }, x.now);
    assert.equal(x.e.pendingExits()[0]?.reason, c.reason, c.reason);
    assert.equal(x.p.status, 'open');
    assert.equal(x.p.fills.length, 1);
    assert.equal(x.e.settleExits('BTCUSD', book(x.now + 99), x.now + 99), 0);
    x.e.settleExits('BTCUSD', book(x.now + 100, 98, 99), x.now + 100);
    assert.equal(x.p.exitPrice, 98, 'only fresh executable depth can fill');
  }
});
test('a mid-minute amendment cannot stop on a wick that may predate activation', (t) => {
  const x = setup(t);
  x.e.exitExecution.amend(x.p, 99, T + 61000, 100);
  x.at(T + 120000);
  x.e.onBar('BTCUSD', { time: T + 60000, open: 100, high: 100, low: 98, close: 100 }, x.now);
  assert.equal(x.p.sl, 99);
  assert.equal(x.e.pendingExits().length, 0);
  x.at(T + 180000);
  x.e.onBar('BTCUSD', { time: T + 120000, open: 100, high: 100, low: 98, close: 100 }, x.now);
  assert.equal(x.e.pendingExits()[0]?.reason, 'sl', 'the next complete minute may trigger the active stop');
});
test('version 211 held positions retain close-only fallback instead of silently adopting 212 wicks', (t) => {
  const x = setup(t);
  x.p.policy!.sim = 211;
  x.at(T + 120000);
  x.e.onBar('BTCUSD', { time: T + 60000, open: 100, high: 100, low: 94, close: 100 }, x.now);
  assert.equal(x.e.pendingExits().length, 0);
  x.e.onTrade('BTCUSD', 94, 1, x.now + 1, x.now + 1);
  assert.equal(
    x.e.pendingExits()[0]?.reason,
    'sl',
    'old causal trades must not fall back to optimistic fills',
  );
  assert.equal(x.p.status, 'open');
});
test('desired trail becomes active only after its acknowledgement, including restart', (t) => {
  const x = setup(t, true, 'long', { trailAfterR: 0.5, trailGiveBackPct: 10, floorAtR: 0 });
  x.at(T + 300);
  x.e.onTrade('BTCUSD', 103, 1, x.now, x.now);
  assert.equal(x.p.sl, 95);
  assert.ok(x.e.view(x.p).execution!.desiredStop! > 102);
  const p = x.restart();
  x.at(T + 350);
  x.e.onTrade('BTCUSD', 102.5, 1, x.now, x.now);
  assert.equal(p.sl, 95);
  assert.equal(x.e.pendingExits().length, 0);
  x.at(T + 400);
  x.e.onTrade('BTCUSD', 102.5, 1, x.now, x.now);
  assert.ok(p.sl! > 102.5);
  assert.equal(x.e.pendingExits()[0].reason, 'trail');
});
test('old bound policies retain the legacy model and do not silently acquire new evidence semantics', (t) => {
  const x = setup(t, false);
  x.p.policy!.sim = 210;
  x.e.causalExits = true;
  x.at(T + 300);
  x.e.onBar('BTCUSD', { time: T, high: 100, low: 94, close: 94 }, x.now);
  assert.equal(x.p.status, 'closed');
  assert.equal(x.p.exitPrice, 95);
  assert.equal(x.e.pendingExits().length, 0);
});
test('depth price is exact and charges taker commission/tax without a second impact or slippage charge', (t) => {
  const x = setup(t);
  const cfg = { ...x.cfg.paper, slippageBps: 100, depthUsdPerBp: 1, feeRatePct: 0.05, feeTaxPct: 18 };
  const f = fillExit(x.p, 93, 1, 'sl', T + 300, cfg, 'depth');
  assert.equal(f.price, 93);
  assert.equal(f.liquidity, 'taker');
  assert.ok(Math.abs(f.fee - 93 * 0.0005 * 1.18) < 1e-12);
});
test('book reset cancels outstanding simulated exits without a later phantom fill', (t) => {
  const x = setup(t);
  x.at(T + 300);
  x.e.onTrade('BTCUSD', 94, 1, x.now, x.now);
  x.e.reset();
  assert.equal(x.e.pendingExits().length, 0);
  assert.equal(x.e.settleExits('BTCUSD', book(T + 400), T + 400), 0);
});
test('pure depth walk validates data and uses the correct side and available integer size', () => {
  const b = {
    ...book(T),
    bids: [
      { price: 93, size: 1 },
      { price: 92, size: 2 },
    ],
  };
  assert.equal(priceExit(b, 'long', 2, T, 1000).price, 92.5);
  assert.equal(priceExit(b, 'short', 2, T, 1000).price, 94);
  assert.equal(priceExit(b, 'long', 10, T, 1000).qty, 3);
  for (const bad of [
    book(T + 1),
    { ...book(T), asks: [] },
    { ...book(T), bids: [{ price: 95, size: 1 }] },
    { ...book(T), bids: [{ price: 93, size: 1.5 }] },
  ])
    assert.ok(priceExit(bad, 'long', 2, T, 1000).error);
});

test('account exits share observed liquidity; independent shadow trials use frozen deployable size', (t) => {
  const x = setup(t);
  const a = x.e.exitExecution,
    b = new PaperExitExecution(x.db, 2);
  const p1 = structuredClone(x.p),
    p2 = { ...structuredClone(x.p), id: 1001 },
    p3 = { ...structuredClone(x.p), id: 1002, qty: 1000, qtyOpen: 1000 },
    p4 = { ...structuredClone(x.p), id: 1003, qty: 1000, qtyOpen: 1000 };
  a.register(p2, 2);
  b.register(p3, 2);
  b.register(p4, 2);
  for (const [store, p] of [
    [a, p1],
    [a, p2],
    [b, p3],
    [b, p4],
  ] as const)
    store.request(p, 'sl', p.qtyOpen, 94, T + 300, 100);
  const snap = book(T + 400, 93, 94, 1);
  const settle = (store: PaperExitExecution, p: typeof p1) =>
    store.settle(p, snap, T + 400, 1000, (q) => {
      p.qtyOpen -= q;
    });
  assert.equal(settle(a, p1), true);
  assert.equal(p1.qtyOpen, 1);
  assert.equal(settle(a, p2), false);
  assert.equal(p2.qtyOpen, 2);
  assert.equal(settle(b, p3), true);
  assert.equal(settle(b, p4), true);
  assert.equal(p3.qtyOpen, 500);
  assert.equal(p4.qtyOpen, 500);
});
test('funding avoidance starts its re-entry block on accepted exit while keeping exposure held', (t) => {
  const x = setup(t);
  x.at(T + 300);
  assert.equal(x.e.closeForFunding(x.p.id, x.now), true);
  assert.equal(x.p.status, 'open');
  assert.equal(x.p.qtyOpen, 2);
  assert.equal(x.e.pendingExits()[0].reason, 'funding-avoid');
  x.at(T + 400);
  x.e.settleExits('BTCUSD', book(x.now), x.now);
  assert.equal(x.p.status, 'closed');
});
test('missing execution registration cannot silently downgrade a new position to optimistic fills', (t) => {
  const x = setup(t);
  x.db.run('DELETE FROM paper_execution_positions WHERE position_id=?', x.p.id);
  x.at(T + 300);
  x.e.onTrade('BTCUSD', 94, 1, x.now, x.now);
  assert.equal(x.p.status, 'open');
  assert.equal(x.p.fills.length, 1);
});

test('depth exits audit only subsequent prints and retain trigger/arrival provenance', (t) => {
  const x = setup(t);
  const audit = new TapeAudit(x.db, [{ engine: x.e, book: 0 }]);
  const print = (price: number, timeMs: number) =>
    audit.onTrade({ symbol: 'BTCUSD', price, qty: 1, timeMs, aggressor: null });
  x.at(T + 300);
  print(90, T + 299);
  x.e.onTrade('BTCUSD', 94, 1, x.now, x.now);
  x.at(T + 400);
  x.e.settleExits('BTCUSD', book(x.now), x.now);
  print(92, T + 500);
  (audit as any).tick(T + 5000);
  const r = x.db.get<any>('SELECT * FROM tape_audit')!;
  assert.equal(r.kind, 'depth exit (sl)');
  assert.equal(r.first_print, 92);
  assert.equal(JSON.parse(r.extra).execution.triggerAt, T + 300);
});

test('a failed scoped exit restores its position and leaves another held position untouched', (t) => {
  const x = setup(t),
    other = { ...structuredClone(x.p), id: 1001, symbol: 'ETHUSD' };
  (x.e as any).open.set(other.id, other);
  x.at(T + 300);
  x.e.onTrade('BTCUSD', 94, 1, x.now, x.now);
  x.db.db.exec(
    "CREATE TRIGGER fail_scoped BEFORE INSERT ON paper_exit_reports BEGIN SELECT RAISE(ABORT,'scoped failure'); END",
  );
  assert.equal(x.e.settleExits('BTCUSD', book(T + 400), T + 400), 0);
  assert.equal(x.p.qtyOpen, 2);
  assert.equal(x.e.openPositions().length, 2);
  assert.equal(x.e.position(other.id), other);
  assert.equal(other.qtyOpen, 2);
});

test('a mid-minute ratchet preserves the prior stop protection across restart', (t) => {
  const x = setup(t);
  x.e.exitExecution.amend(x.p, 97, T + 300, 100);
  x.e.onTrade('BTCUSD', 100, 1, T + 400, T + 400);
  x.e.exitExecution.amend(x.p, 99, T + 61000, 100);
  const p = x.restart();
  x.at(T + 120000);
  x.e.onBar('BTCUSD', { time: T + 60000, open: 100, high: 100, low: 96, close: 100 }, x.now);
  assert.equal(x.e.exitExecution.stopAt(p.id, T + 60000), 97);
  assert.equal(x.e.pendingExits()[0]?.reason, 'sl');
  assert.equal(x.e.pendingExits()[0]?.reference, 97);
  assert.equal(p.status, 'open');
});

test('a delayed first mark after restart cannot create a current liquidation intent; fresh mark still protects', (t) => {
  const x = setup(t, true, 'long', { liquidation: true });
  x.at(T + 120000);
  const p = x.restart();
  assert.ok(p.liqPrice! > 0);
  for (const at of [T + 60000, NaN, 0, x.now + 2001]) {
    x.e.onMarkPrice('BTCUSD', p.liqPrice! - 1, at);
    assert.equal(x.e.pendingExits().length, 0);
    assert.equal(x.e.markPrice('BTCUSD'), undefined);
  }
  x.e.onMarkPrice('BTCUSD', p.liqPrice! - 1, x.now - 50, x.now);
  assert.equal(x.e.pendingExits()[0].reason, 'liquidation');
  assert.equal(x.e.pendingExits()[0].trigger_at, x.now);
});
