import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, TF_SECONDS, validateConfig, type AppConfig } from '../config.ts';
import { Db } from '../db.ts';
import { PaperEngine } from './engine.ts';
import { bookPaperConfig } from './policy.ts';
import {
  planSnapshot,
  planScannerId,
  planEvents,
  planBacktest,
  validateExecutionPlans,
  type ExecutionPlan,
} from './executionPlans.ts';
import { PlanComparisons } from './planComparisons.ts';
import { runBacktest } from './backtest.ts';
import { costAudit } from './costAudit.ts';
import { closingFeeWaived } from './logic.ts';
const T = 1_800_000_000_000,
  H = 900000;
function setup(t: any, limit = false) {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const c = structuredClone(DEFAULT_CONFIG);
  Object.assign(c.paper, {
    sizingMode: 'margin',
    marginPerTrade: 150,
    initialEquity: 1000,
    slippageBps: 0,
    quotedSlippageBps: 0,
    feeRatePct: 0.05,
    makerFeeRatePct: 0.02,
    feeTaxPct: 18,
    latencyMs: 0,
    liquidation: false,
    maxStopLossPct: 3,
    maxSignalAgeSec: 0,
    useSpread: false,
    requireQuote: false,
    minSizeShare: 0,
    minRiskFeeRatio: 6,
    skipScriptStops: true,
    trailAfterR: 0,
    floorAtR: 0,
    trailAtrMult: 0,
    staleBars: 0,
    trendGate: { enabled: false, emaLen: 50, tf: '', mode: 'follow' },
    scalperOffer: { enabled: true, majors: ['ETHUSD'], majorsMinutes: 30, othersMinutes: 15, excluded: [] },
    limitEntry: limit ? { enabled: true, tfs: ['15m'], books: ['account'], atr: 0, bars: 2 } : undefined,
  });
  c.paper.marginLeverage = {
    base: 5,
    strong: 10,
    weak: 5,
    minTrades: 20,
    lookback: 30,
    strongAboveR: 0.05,
    weakBelowR: -0.05,
  };
  c.scanners.s = { enabled: false, symbols: null, timeframes: null, exitMode: 'both' };
  c.executionPlans = ['current', 'native', 'atr'].map(
    (variant) =>
      ({
        id: `eth-${variant}`,
        revision: 1,
        enabled: true,
        scannerId: 's',
        symbol: 'ETHUSD',
        tf: '15m',
        variant,
        referenceEquity: 1000,
      }) as ExecutionPlan,
  );
  const e = new PaperEngine(db, () => ({ ...c, paper: bookPaperConfig(c, 'shadow') }), { book: 2 });
  const service = new PlanComparisons(
    db,
    () => c,
    e,
    () => 'source-a',
  );
  const bars = Array.from({ length: 35 }, (_, i) => ({
    time: T - (35 - i) * H,
    open: 100,
    close: 100,
    high: 101,
    low: 99,
    volume: 100,
  }));
  const ev = {
    kind: 'entry' as const,
    side: 'long' as const,
    price: 100,
    sl: 98,
    tp: [110, 120, 130],
    barTime: bars.at(-1)!.time,
    barIndex: 34,
    label: 'Long',
    source: 'alert' as const,
    message: '',
  };
  const ctx = {
    scannerId: 's',
    scannerName: 'Source',
    symbol: 'ETHUSD',
    tf: '15m',
    market: { contractValue: 0.01, tickSize: 0.01 },
    at: T,
    refPrice: 100,
    event: ev,
    bars,
  };
  return { db, c, e, service, bars, ev, ctx };
}
test('a durable recovered comparison retries a failed admission once and prices its market entry now', (t) => {
  const { c, e, service, ctx, db } = setup(t);
  c.executionPlans = c.executionPlans!.filter((p) => p.variant === 'native');
  const enter = e.onEntry.bind(e);
  let failed = false;
  e.onEntry = (...args) => {
    if (!failed) {
      failed = true;
      throw Error('interrupted admission');
    }
    return enter(...args);
  };
  assert.throws(() => service.observe(ctx), /interrupted admission/);
  assert.equal(e.openPositions().length, 0);
  service.observe({ ...ctx, recovery: true, at: T + 1000, refPrice: 100.25 });
  service.observe({ ...ctx, recovery: true, at: T + 1000, refPrice: 100.25 });
  assert.equal(e.openPositions().length, 1);
  assert.equal(e.openPositions()[0].entryPrice, 100.25);
  assert.equal(db.get<any>('SELECT count(*) n FROM execution_plan_events')!.n, 1);
});
test('same source event feeds three plans once; current stop restriction remains and experiments use account-sized risk', (t) => {
  const { c, e, service, ctx } = setup(t);
  service.observe(ctx);
  service.observe(ctx);
  const view = service.view();
  assert.equal(view.cohorts.length, 3);
  assert.ok(view.cohorts.every((c) => c.signals === 1));
  assert.equal(e.openPositions().length, 2);
  assert.match(
    Object.keys(view.cohorts.find((c) => c.variant === 'current')!.reasons)[0],
    /scanner's own stop/,
  );
  for (const p of e.openPositions()) {
    assert.equal(p.executionPlan!.paper.marginPerTrade, 150);
    assert.ok(p.riskAmount <= 30.00001);
    assert.ok(p.qty * p.contractValue * p.entryPrice <= 750.01);
    assert.equal(p.executionPlan!.paper.scalperOffer?.enabled, false);
  }
  const native = e.openPositions().find((p) => p.executionPlan?.variant === 'native')!,
    atr = e.openPositions().find((p) => p.executionPlan?.variant === 'atr')!;
  assert.equal(native.sl, 98);
  assert.equal(atr.levelsSource, 'atr-fallback');
  assert.notDeepEqual(native.tp, atr.tp);
  assert.equal(c.paper.marginPerTrade, 150);
  assert.equal(c.paper.skipScriptStops, true);
});
test('intrinsic gate refusals are recorded equally without placing any order', (t) => {
  const { service, ctx, e } = setup(t);
  service.observe({ ...ctx, refusal: 'risk regime: test' });
  assert.equal(e.openPositions().length, 0);
  for (const c of service.view().cohorts) {
    assert.equal(c.signals, 1);
    assert.equal(c.placed, 0);
    assert.equal(c.reasons['risk regime: test'], 1);
  }
});
test('pending maker plan survives reload with frozen policy; fills are tracked separately from placement', (t) => {
  const { db, c, e, service, ctx } = setup(t, true);
  service.observe(ctx);
  assert.equal(e.pendingEntries().length, 2);
  assert.ok(
    service
      .view()
      .cohorts.filter((c) => c.variant !== 'current')
      .every((c) => c.placed === 1 && c.filled === 0),
  );
  c.paper.marginPerTrade = 300;
  c.paper.feeRatePct = 1;
  const reloaded = new PaperEngine(db, () => ({ ...c, paper: bookPaperConfig(c, 'shadow') }), { book: 2 });
  new PlanComparisons(
    db,
    () => c,
    reloaded,
    () => 'source-a',
  );
  reloaded.onBar('ETHUSD', { time: T + 60000, high: 100.1, low: 99.9, close: 100 }, T + 120000);
  assert.equal(reloaded.openPositions().length, 2);
  for (const p of reloaded.openPositions()) {
    assert.equal(p.executionPlan!.paper.marginPerTrade, 150);
    assert.ok(p.qty * p.contractValue * p.entryPrice <= 750.01);
    assert.equal(p.fills[0].liquidity, 'maker');
  }
  assert.ok(
    service
      .view()
      .cohorts.filter((c) => c.variant !== 'current')
      .every((c) => c.filled === 1),
  );
});
test('disabled plans cancel pending orders at fill, while held plans keep their exit snapshot', (t) => {
  const { c, e, service, ctx } = setup(t, true);
  service.observe(ctx);
  c.executionPlans!.forEach((p) => (p.enabled = false));
  e.onBar('ETHUSD', { time: T + 60000, high: 100.1, low: 99.9, close: 100 }, T + 120000);
  assert.equal(e.openPositions().length, 0);
  assert.equal(e.pendingEntries().length, 0);
  assert.ok(
    service
      .view()
      .cohorts.filter((c) => c.variant !== 'current')
      .every((c) => c.filled === 0),
  );
});
test('plan policies cannot enter account book', (t) => {
  const { db, c, ctx, ev } = setup(t);
  const p = planSnapshot(c, c.executionPlans![1]);
  const account = new PaperEngine(db, () => c);
  const d = account.onEntry(ev, {
    ...ctx,
    scannerId: planScannerId(p),
    signalId: null,
    exitMode: p.exitMode,
    executionPlan: p,
    atr: 2,
  });
  assert.equal(d.action, 'rejected');
  assert.match(d.reason!, /wrong book/);
  assert.equal(account.openPositions().length, 0);
});
test('cohorts change with policy or source; new version cannot overlap its previous position', (t) => {
  const { c, service, ctx } = setup(t);
  const a = planSnapshot(c, c.executionPlans![1], 'a');
  assert.notEqual(a.signature, planSnapshot(c, c.executionPlans![1], 'b').signature);
  service.observe(ctx);
  c.paper.marginPerTrade = 100;
  service.observe({ ...ctx, event: { ...ctx.event, barTime: ctx.event.barTime + H }, at: T + H });
  const latest = service.view().cohorts.filter((x) => x.signature !== a.signature);
  assert.ok(latest.some((x) => Object.keys(x.reasons).some((r) => r.includes('previous plan version'))));
});
test('native plan ignores author TP notifications; current plan retains script exits', (t) => {
  const { c, e, service, ctx } = setup(t);
  c.paper.skipScriptStops = false;
  service.observe(ctx);
  assert.equal(e.openPositions().length, 3);
  service.observe({
    ...ctx,
    event: { ...ctx.event, kind: 'exit' as any, exitType: 'close' as any },
    at: T + 60000,
  });
  assert.equal(e.openPositions().length, 2);
  assert.ok(e.openPositions().every((p) => p.executionPlan?.variant !== 'current'));
});
test('full-fee fallback, break-even and realized cost audit are truthful for both directions', (t) => {
  const { db, c, ctx, ev } = setup(t);
  c.paper.skipScriptStops = false;
  const e = new PaperEngine(db, () => c);
  for (const side of ['long', 'short'] as const) {
    const p = e.onEntry(
      { ...ev, side, sl: side === 'long' ? 98 : 102, tp: side === 'long' ? [110] : [90] },
      { ...ctx, scannerId: side, signalId: null, exitMode: 'both', atr: 2 },
    ).position!;
    assert.equal(closingFeeWaived(p, T + 60000, 'close', c.paper), false);
    const b = costAudit(db, c).rows.find((r) => r.id === p.id)!;
    assert.ok(side === 'long' ? b.breakEvenPrice! > 100 : b.breakEvenPrice! < 100);
    e.closeManual(p.id, 'manual', T + 60000);
    assert.ok(p.fills.at(-1)!.fee > 0);
  }
  assert.equal(costAudit(db, c).offer, 'unverified-full-fees');
});
test('plan backtest and live execution share levels, sizing and full commissions', (t) => {
  const { c, e, service, ctx, bars, ev } = setup(t);
  service.observe(ctx);
  for (const variant of ['native', 'atr'] as const) {
    const p = planSnapshot(
      c,
      c.executionPlans!.find((p) => p.variant === variant)!,
    );
    const series = [
      ...bars,
      { ...bars.at(-1)!, time: T },
      { ...bars.at(-1)!, time: T + H, open: 80, high: 81, low: 79, close: 80 },
    ];
    const result = runBacktest({
      scannerId: planScannerId(p),
      scannerName: 'plan',
      symbol: 'ETHUSD',
      tf: '15m',
      bars: series,
      events: planEvents([ev], series, p),
      ...planBacktest(p),
      contractValue: 0.01,
      tickSize: 0.01,
    });
    assert.equal(result.trades.length, 1);
    const live = e.openPositions().find((q) => q.executionPlan?.variant === variant)!;
    assert.equal(result.trades[0].qty, live.qty);
    assert.equal(result.trades[0].entryPrice, live.entryPrice);
    assert.equal(result.trades[0].fills[0].fee, live.fills[0].fee);
  }
});
test('invalid registry entries cannot be saved', (t) => {
  const { c } = setup(t);
  assert.equal(validateConfig(c).filter((e) => e.includes('executionPlans')).length, 0);
  c.executionPlans!.push({ ...c.executionPlans![0], referenceEquity: NaN });
  assert.ok(validateConfig(c).some((e) => e.includes('unique')));
  assert.ok(validateConfig(c).some((e) => e.includes('referenceEquity')));
});

import { ShadowRunner } from '../incubator/shadow.ts';
test('research source schedules once per cell and remains subscribed while a disabled plan holds a position', async (t) => {
  const { c, e, service, ctx, bars } = setup(t);
  c.incubator.enabled = true;
  const store = { list: () => [], liveMarks: () => ({}), setLiveMarks: () => {}, shadowFunnel: () => ({}) };
  const runner = new ShadowRunner({
    store,
    cfgRef: () => c,
    paper: e,
    registry: { get: () => ({ status: 'ok' }) },
    pool: { size: 2, reserved: 1, stats: {} },
    candles: { has: () => true, get: () => bars },
    marketInfo: async () => ctx.market,
  } as any);
  await runner.sync();
  assert.equal(runner.active.length, 1);
  assert.equal(runner.active[0].scannerId, 's');
  assert.ok(runner.active[0].id < 0);
  service.observe(ctx);
  c.executionPlans!.forEach((p) => (p.enabled = false));
  await runner.sync();
  assert.equal(runner.active.length, 1);
  for (const p of e.openPositions()) e.closeManual(p.id);
  await runner.sync();
  assert.equal(runner.active.length, 0);
  runner.stop();
});
test('wide stops stay inside 3% and held exit policies survive config changes and restart', (t) => {
  const { db, c, e, service, ctx } = setup(t);
  service.observe({ ...ctx, event: { ...ctx.event, sl: 80 } });
  const native = e.openPositions().find((p) => p.executionPlan?.variant === 'native')!;
  assert.ok(native);
  assert.ok(native.riskAmount <= 30);
  assert.ok(native.qty < 750);
  const fee = native.executionPlan!.paper.feeRatePct;
  c.paper.feeRatePct = 2;
  c.paper.scalperOffer!.joinedAt = 0;
  const reloaded = new PaperEngine(db, () => ({ ...c, paper: bookPaperConfig(c, 'shadow') }), { book: 2 });
  const p = reloaded.position(native.id)!;
  assert.equal(p.executionPlan!.paper.feeRatePct, fee);
  reloaded.closeManual(p.id, 'manual', T + 60000);
  assert.ok(p.fills.at(-1)!.fee > 0);
  assert.equal(p.fills.at(-1)!.feeWaived, false);
});
test('market-latency fills retain the plan snapshot and fixed purse', (t) => {
  const { c, e, service, ctx } = setup(t);
  c.paper.fillSource = 'tape';
  service.observe(ctx);
  assert.equal(e.pendingEntries().length, 2);
  e.onTrade('ETHUSD', 100, 10, T + 1000, T + 1000);
  assert.equal(e.openPositions().length, 2);
  assert.ok(e.openPositions().every((p) => p.executionPlan?.referenceEquity === 1000 && p.riskAmount <= 30));
});
test('timed plans close only on fresh post-deadline observations', (t) => {
  const { c, e, service, ctx } = setup(t);
  c.paper.fillSource = 'tape';
  c.executionPlans![1].maxHoldMinutes = 1;
  service.observe(ctx);
  e.onTrade('ETHUSD', 100, 10, T + 1000, T + 1000);
  e.onTrade('ETHUSD', 100, 10, T + 59999, T + 59999);
  assert.ok(e.openPositions().some((p) => p.executionPlan?.variant === 'native'));
  e.onTrade('ETHUSD', 100, 10, T + 61000, T + 61000);
  assert.ok(!e.openPositions().some((p) => p.executionPlan?.variant === 'native'));
  assert.ok(e.openPositions().some((p) => p.executionPlan?.variant === 'atr'));
});

test('target-only plan changes TP prices and contract allocation without changing stop, size or trail', (t) => {
  const { c, e, service, ctx } = setup(t);
  const control = structuredClone(c.executionPlans![1]);
  c.executionPlans = [
    control,
    { ...control, id: 'eth-close-one', takeProfit: { mode: 'r', rr: [1, 2, 3], split: [1, 0, 0] } },
    { ...control, id: 'eth-partials', takeProfit: { mode: 'r', rr: [1, 2, 4], split: [0.5, 0.25, 0.25] } },
  ];
  service.observe(ctx);
  const ps = e.openPositions();
  assert.equal(ps.length, 3);
  const first = ps[0];
  for (const p of ps) {
    assert.equal(p.slOriginal, first.slOriginal);
    assert.equal(p.qty, first.qty);
    assert.equal(p.riskAmount, first.riskAmount);
    assert.equal(p.executionPlan!.paper.trailAfterR, first.executionPlan!.paper.trailAfterR);
  }
  assert.deepEqual(ps[1].tp, [102, 104, 106]);
  assert.deepEqual(ps[1].legs, [ps[1].qty, 0, 0]);
  assert.deepEqual(ps[2].tp, [102, 104, 108]);
  assert.equal(
    ps[2].legs.reduce((a, b) => a + b, 0),
    ps[2].qty,
  );
  e.onBar('ETHUSD', { time: T + 60000, high: 102.2, low: 100, close: 102 }, T + 120000);
  assert.equal(e.position(ps[1].id)!.exitReason, 'tp1');
  assert.ok(e.position(first.id)!.status === 'open');
  assert.ok(e.position(ps[2].id)!.qtyOpen > 0 && e.position(ps[2].id)!.qtyOpen < ps[2].qty);
  assert.ok(service.view().cohorts.some((x) => x.takeProfitLabel.includes('1/2/3R')));
});
test('TP overrides are versioned, isolated and validated; native targets can use their own split', (t) => {
  const { c } = setup(t);
  const d = c.executionPlans![1],
    before = planSnapshot(c, d);
  d.takeProfit = { mode: 'native', split: [0.4, 0.3, 0.3] };
  const after = planSnapshot(c, d);
  assert.notEqual(before.signature, after.signature);
  assert.equal(after.paper.scriptTargets, 'use');
  assert.deepEqual(after.paper.tpSplit, [0.4, 0.3, 0.3]);
  assert.deepEqual(c.paper.tpSplit, DEFAULT_CONFIG.paper.tpSplit);
  assert.deepEqual(validateConfig(c), []);
  d.takeProfit = { mode: 'r', rr: [2, 1, 3], split: [1.2, -0.2, 0] };
  assert.ok(validateConfig(c).some((x) => x.includes('TP R ladder')));
  assert.ok(validateConfig(c).some((x) => x.includes('TP split')));
  d.takeProfit = { mode: 'r', rr: [1, 2, 3], split: [1, 0, 0] };
  d.variant = 'current';
  assert.ok(validateConfig(c).some((x) => x.includes('level-exit')));
});
test('scanner target mode reaches both live and backtest resolution and cannot affect another scanner', async (t) => {
  const { c } = setup(t);
  const { backtestPolicy, scannerExitPolicy } = await import('./policy.ts');
  const { exitConfigFor, resolveLevels } = await import('./logic.ts');
  c.scanners.s.exit = { scriptTargets: 'ignore', fallbackRR: [1, 2, 3], tpSplit: [1, 0, 0] };
  const live = exitConfigFor(c.paper, 'ETHUSD', scannerExitPolicy(c, 's'), '15m'),
    bt = backtestPolicy(c, 's', '15m', 'account');
  const replay = exitConfigFor(bt.cfg, 'ETHUSD', bt.scannerExit, '15m');
  assert.deepEqual(live, replay);
  assert.deepEqual(resolveLevels({ side: 'long', price: 100, sl: 98, tp: [110, 120, 130] }, live, 0.01), {
    sl: 98,
    tp: [102, 104, 106],
    source: 'mixed',
  });
  assert.equal(scannerExitPolicy(c, 'unrelated'), undefined);
  assert.deepEqual(validateConfig(c), []);
  c.scanners.s.exit.tpSplit = [2, -1, 0];
  assert.ok(validateConfig(c).some((x) => x.includes('scanners.s.exit.tpSplit')));
});
test('coordinated targets defer trailing explicitly while retaining the original stop and protective floor', (t) => {
  const { db, c, e, service, ctx } = setup(t);
  Object.assign(c.paper, {
    fillSource: 'tape',
    trailAfterR: 0.5,
    trailGiveBackPct: 10,
    floorAtR: 0.5,
    floorKeepR: 0.25,
  });
  const control = structuredClone(c.executionPlans![1]);
  c.executionPlans = [
    control,
    {
      ...control,
      id: 'eth-coordinated',
      takeProfit: { mode: 'r', rr: [1, 2, 4], split: [0.5, 0.25, 0.25], trailAfterR: 1 },
    },
  ];
  service.observe(ctx);
  e.onTrade('ETHUSD', 100, 10, T + 1, T + 1);
  const [base, variant] = e.openPositions();
  assert.equal(variant.slOriginal, base.slOriginal);
  assert.equal(variant.qty, base.qty);
  assert.equal(variant.riskAmount, base.riskAmount);
  e.onTrade('ETHUSD', 101.4, 10, T + 1000, T + 1000);
  assert.ok(base.sl! > 101);
  assert.equal(variant.sl, 100.5);
  e.onTrade('ETHUSD', 101, 10, T + 2000, T + 2000);
  assert.equal(e.position(base.id)!.status, 'closed');
  assert.equal(e.position(variant.id)!.status, 'open');
  e.onTrade('ETHUSD', 102.1, 10, T + 3000, T + 3000);
  assert.ok(variant.qtyOpen > 0 && variant.qtyOpen < variant.qty);
  assert.ok(variant.sl! > 101);
  const held = variant.executionPlan!;
  assert.equal(held.paper.trailAfterR, 1);
  assert.equal(c.paper.trailAfterR, 0.5);
  assert.ok(
    service
      .view()
      .cohorts.find((x) => x.id === 'eth-coordinated')!
      .takeProfitLabel.includes('trail from 1R'),
  );
  c.executionPlans![1].takeProfit = { mode: 'r', rr: [3, 4, 5], split: [1, 0, 0], trailAfterR: 0.25 };
  const reloaded = new PaperEngine(db, () => ({ ...c, paper: bookPaperConfig(c, 'shadow') }), { book: 2 });
  const restored = reloaded.position(variant.id)!;
  assert.deepEqual(restored.tp, [102, 104, 108]);
  assert.equal(restored.executionPlan!.paper.trailAfterR, 1);
  assert.equal(restored.qtyOpen, variant.qtyOpen);
  c.executionPlans![1].takeProfit!.trailAfterR = NaN;
  assert.ok(validateConfig(c).some((x) => x.includes('TP trail activation')));
});

test('current plan freezes scanner protection and five-minute passive entry', (t) => {
  const { c, ev, bars } = setup(t);
  c.scanners.s.entryProtection = 'atr';
  c.scanners.s.entryLimit = { tfs: ['15m'], atr: 0.1, minutes: 5 };
  const p = planSnapshot(c, c.executionPlans![0], 'a');
  c.scanners.s.entryProtection = 'native';
  c.scanners.s.entryLimit.minutes = 20;
  assert.equal(planEvents([ev], bars, p)[0].sl, undefined);
  assert.deepEqual(planEvents([ev], bars, p)[0].tp, []);
  assert.equal(p.paper.limitEntry!.bars, 1 / 3);
  assert.equal(planBacktest(p).entry!.pullbackBars, 1 / 3);
  assert.equal(ev.sl, 98);
  assert.notEqual(p.signature, planSnapshot(c, c.executionPlans![0], 'a').signature);
});

function payoffPair(c: AppConfig) {
  c.scanners.s.entryProtection = 'native';
  c.paper.skipScriptStops = false;
  Object.assign(c.paper, {
    fillSource: 'tape',
    trailAfterR: 0.5,
    trailGiveBackPct: 10,
    trailAtrMult: 0,
    floorAtR: 0.5,
    floorKeepR: 0.25,
    trailSteps: [
      [2, 8],
      [4, 6],
    ],
    trailStall: { minutes: 45, factor: 0.6 },
  });
  const common = {
    revision: 1,
    enabled: true,
    scannerId: 's',
    symbol: 'ETHUSD',
    tf: '15m',
    variant: 'current' as const,
    referenceEquity: 1000,
    maxStopLossPct: 1,
  };
  c.executionPlans = [
    { ...common, id: 'control', label: 'Control', comparison: { group: 'payoff', role: 'control' } },
    {
      ...common,
      id: 'candidate',
      label: 'Later trail',
      comparison: { group: 'payoff', role: 'candidate' },
      trailing: { afterR: 1, giveBackPct: 20, floorAtR: 1, floorKeepR: 0.5 },
    },
  ];
}

test('complete profit-capture plan changes only exits, removes early floors and tightening, and measures matched outcomes', (t) => {
  const { db, c, e, service, ctx } = setup(t);
  payoffPair(c);
  assert.deepEqual(validateConfig(c), []);
  service.observe(ctx);
  service.observe(ctx);
  e.onTrade('ETHUSD', 100, 10, T + 1, T + 1);
  const control = e.openPositions().find((p) => p.executionPlan?.id === 'control')!,
    candidate = e.openPositions().find((p) => p.executionPlan?.id === 'candidate')!;
  assert.equal(control.qty, candidate.qty);
  assert.equal(control.riskAmount, candidate.riskAmount);
  assert.ok(candidate.riskAmount <= 10);
  assert.equal(control.slOriginal, candidate.slOriginal);
  assert.deepEqual(control.tp, candidate.tp);
  assert.deepEqual(control.legs, candidate.legs);
  const policy = candidate.executionPlan!.paper;
  assert.deepEqual(
    [policy.trailAfterR, policy.trailGiveBackPct, policy.floorAtR, policy.floorKeepR, policy.trailAtrMult],
    [1, 20, 1, 0.5, 0],
  );
  assert.deepEqual(policy.trailSteps, []);
  assert.equal(policy.trailStall, undefined);
  e.onTrade('ETHUSD', 101.2, 10, T + 1000, T + 1000);
  assert.ok(control.sl! > 101);
  assert.equal(candidate.sl, 98, 'the old 0.5R floor must not close the candidate early');
  e.onTrade('ETHUSD', 100.9, 10, T + 2000, T + 2000);
  assert.equal(e.position(control.id)!.status, 'closed');
  assert.equal(candidate.status, 'open');
  let comparison = service.view().comparisons[0];
  assert.equal(comparison.sharedSignals, 1);
  assert.equal(comparison.matchedClosed, 0);
  assert.equal(comparison.unresolvedSignals, 1);
  assert.equal(comparison.matchedDeltaNet, null);
  e.onTrade('ETHUSD', 102.5, 10, T + 3000, T + 3000);
  assert.equal(candidate.sl, 102);
  e.onTrade('ETHUSD', 101.8, 10, T + 4000, T + 4000);
  assert.equal(candidate.status, 'closed');
  comparison = service.view().comparisons[0];
  assert.equal(comparison.matchedClosed, 1);
  assert.equal(comparison.unresolvedSignals, 0);
  assert.ok(comparison.matchedDeltaNet! > 0);
  assert.equal(comparison.matchedDeltaNet, comparison.candidateNet - comparison.controlNet);
  db.run("UPDATE execution_plan_events SET action='interrupted' WHERE plan_id='candidate'");
  assert.equal(
    service.view().comparisons[0].unresolvedSignals,
    0,
    'a recovered, closed position resolves an interrupted admission',
  );
  const next = { ...ctx, at: T + H, event: { ...ctx.event, barTime: ctx.event.barTime + H } };
  service.observe(next);
  e.onTrade('ETHUSD', 100, 10, T + H + 1, T + H + 1);
  e.onTrade('ETHUSD', 97, 10, T + H + 1000, T + H + 1000);
  for (const cohort of service.view().cohorts) {
    assert.equal(cohort.closed, 2);
    assert.equal(cohort.winRate, 0.5);
    assert.ok(cohort.avgWin! > 0);
    assert.ok(cohort.avgLoss! < 0);
    assert.equal(cohort.payoffRatio, cohort.avgWin! / -cohort.avgLoss!);
    assert.equal(cohort.breakEvenWinRate, -cohort.avgLoss! / (cohort.avgWin! - cohort.avgLoss!));
  }
  assert.equal(c.paper.maxStopLossPct, 3);
  assert.equal(c.paper.trailAfterR, 0.5);
  assert.equal(c.paper.marginPerTrade, 150);
});

test('held profit-capture rule survives restart and cohort comparison never mixes changed policies', (t) => {
  const { db, c, e, service, ctx } = setup(t);
  payoffPair(c);
  service.observe(ctx);
  e.onTrade('ETHUSD', 100, 10, T + 1, T + 1);
  const candidate = e.openPositions().find((p) => p.executionPlan?.id === 'candidate')!;
  const before = JSON.parse(JSON.stringify(candidate.executionPlan!));
  c.executionPlans![1].trailing = { afterR: 0.2, giveBackPct: 50, floorAtR: 0, floorKeepR: 0 };
  c.paper.feeRatePct = 2;
  const reloaded = new PaperEngine(db, () => ({ ...c, paper: bookPaperConfig(c, 'shadow') }), { book: 2 });
  const next = new PlanComparisons(
    db,
    () => c,
    reloaded,
    () => 'source-a',
  );
  const held = reloaded.position(candidate.id)!;
  assert.deepEqual(held.executionPlan, before);
  reloaded.onTrade('ETHUSD', 101.2, 10, T + 1000, T + 1000);
  assert.equal(held.sl, 98);
  assert.equal(
    next.view().comparisons[0].sharedSignals,
    0,
    'old policy observations are not current evidence',
  );
  assert.equal(next.view().cohorts.length, 2, 'old cohorts remain visible');
});

test('paired ledger keeps refusals, asymmetric coverage and unfinished fills visible', (t) => {
  const { c, e, service, ctx } = setup(t);
  payoffPair(c);
  service.observe({ ...ctx, refusal: 'market unavailable' });
  let v = service.view();
  assert.equal(v.comparisons[0].sharedSignals, 1);
  assert.equal(v.comparisons[0].matchedClosed, 0);
  assert.equal(v.comparisons[0].matchedDeltaNet, null);
  assert.ok(v.cohorts.every((p) => p.avgWin === null && p.avgLoss === null && p.winRate === null));
  c.executionPlans![1].enabled = false;
  service.observe({ ...ctx, at: T + H, event: { ...ctx.event, barTime: ctx.event.barTime + H } });
  e.onTrade('ETHUSD', 100, 10, T + H + 1, T + H + 1);
  v = service.view();
  assert.equal(v.comparisons[0].controlOnly, 1);
  assert.equal(v.comparisons[0].candidateOnly, 0);
  assert.equal(v.comparisons[0].enabled, false);
});

test('profit-capture validation rejects ambiguous settings, unsafe floors and mismatched comparisons', (t) => {
  const { c } = setup(t);
  payoffPair(c);
  const original = structuredClone(c);
  for (const bad of [
    null,
    { afterR: NaN, giveBackPct: 20, floorAtR: 1, floorKeepR: 0.5 },
    { afterR: 1, giveBackPct: 100, floorAtR: 1, floorKeepR: 0.5 },
    { afterR: 1, giveBackPct: 20, floorAtR: 1, floorKeepR: 1 },
    { afterR: 1, giveBackPct: 20, floorAtR: 0, floorKeepR: 0.5 },
  ]) {
    const cfg = structuredClone(original);
    cfg.executionPlans![1].trailing = bad as any;
    assert.ok(validateConfig(cfg).some((e) => e.includes('profit-capture')));
  }
  const mismatch = structuredClone(original);
  mismatch.executionPlans![1].maxStopLossPct = 2;
  assert.ok(validateConfig(mismatch).some((e) => e.includes('must share')));
  const invalidCap = structuredClone(original);
  invalidCap.executionPlans!.forEach((p) => (p.maxStopLossPct = 4));
  assert.ok(validateConfig(invalidCap).some((e) => e.includes('stop-risk ceiling')));
  const invalidGroup = structuredClone(original);
  invalidGroup.executionPlans![1].comparison = null as any;
  assert.ok(validateConfig(invalidGroup).some((e) => e.includes('invalid comparison')));
  c.paper.maxStopLossPct = 0.5;
  assert.equal(
    planSnapshot(c, c.executionPlans![1]).paper.maxStopLossPct,
    0.5,
    'a research plan cannot relax an existing cap',
  );
  const conflict = structuredClone(original);
  conflict.executionPlans![1].takeProfit = { mode: 'r', rr: [1, 2, 3], split: [1, 0, 0], trailAfterR: 0.5 };
  assert.ok(validateConfig(conflict).some((e) => e.includes('only one place')));
});

test('renaming a plan preserves its policy cohort while a trailing change creates new evidence', (t) => {
  const { c } = setup(t);
  payoffPair(c);
  const p = c.executionPlans![1],
    before = planSnapshot(c, p, 'source-a');
  p.label = 'A clearer display name';
  p.comparison!.group = 'renamed-group';
  assert.equal(planSnapshot(c, p, 'source-a').signature, before.signature);
  p.trailing!.giveBackPct = 25;
  assert.notEqual(planSnapshot(c, p, 'source-a').signature, before.signature);
});

test('invalid basket configuration is rejected at save and cannot hide other plan results', (t) => {
  const { c, service, ctx } = setup(t);
  service.observe(ctx);
  const before = service.view(),
    signatures = before.configured.map((p) => p.signature);
  const id = 'rsi-volume-ladder-basket';
  c.scanners[id] = {
    enabled: false,
    symbols: null,
    timeframes: null,
    exitMode: 'both',
    inputs: { length: 7 },
  };
  c.executionPlans!.push({
    id: 'bad-basket',
    revision: 1,
    enabled: true,
    scannerId: id,
    symbol: 'ETHUSD',
    tf: '15m',
    variant: 'current',
    referenceEquity: 1000,
    basket: 'rsi-volume-ladder-v1',
    readingOverride: { version: 1 },
  });
  assert.ok(validateConfig(c).some((e) => e.includes('bad-basket') && e.includes('reviewed default inputs')));
  const view = service.view();
  assert.deepEqual(view.cohorts, before.cohorts);
  assert.deepEqual(
    view.configured.slice(0, 3).map((p) => p.signature),
    signatures,
    'valid evidence identities are unchanged',
  );
  assert.equal(view.configured.at(-1)!.signature, null);
  assert.match(view.configured.at(-1)!.configurationError!, /reviewed default inputs/);
  delete c.scanners[id].inputs;
  assert.equal(validateConfig(c).filter((e) => e.includes('executionPlans')).length, 0);
  assert.equal(service.view().configured.at(-1)!.configurationError, null);
  c.paper.marginPerTrade = 100;
  assert.ok(validateConfig(c).some((e) => e.includes('bad-basket') && e.includes('$150')));
  c.paper.marginPerTrade = 150;
  c.paper.maxStopLossPct = 0;
  assert.ok(validateConfig(c).some((e) => e.includes('bad-basket') && e.includes('stop cap')));
  c.executionPlans!.at(-1)!.maxStopLossPct = 3;
  assert.equal(
    validateConfig(c).filter((e) => e.includes('executionPlans')).length,
    0,
    'an explicit plan cap satisfies the same snapshot guard',
  );
});
test("own-exits plan: the author's exit as written, no ladder, trail, floor or early cut, and the script's own stop is kept", (t) => {
  const { c, e, service, ctx } = setup(t);
  // the account's recipe is as loud as it gets here: trail, floor, early cut and the script-stop refusal are all on
  Object.assign(c.paper, {
    trailAfterR: 0.5,
    trailGiveBackPct: 10,
    floorAtR: 0.5,
    floorKeepR: 0.25,
    earlyCut: { r: -0.5, minutes: 30 },
    skipScriptStops: true,
  });
  c.executionPlans = [
    {
      id: 'own',
      revision: 1,
      enabled: true,
      scannerId: 's',
      symbol: 'ETHUSD',
      tf: '15m',
      variant: 'current',
      referenceEquity: 1000,
      exitPolicy: 'own-exits',
    } as ExecutionPlan,
  ];
  assert.deepEqual(
    validateConfig(c).filter((x) => /own/.test(x)),
    [],
  );
  const snap = planSnapshot(c, c.executionPlans[0]);
  assert.equal(snap.exitMode, 'script');
  assert.equal(snap.exitPolicy, 'own-exits');
  assert.equal(snap.paper.scriptTargets, 'use');
  assert.deepEqual(snap.paper.fallbackRR, [0, 0, 0]);
  assert.equal(snap.paper.trailAfterR, 0);
  assert.equal(snap.paper.floorAtR, 0);
  assert.equal(snap.paper.earlyCut, undefined);
  assert.equal(snap.paper.skipScriptStops, false);
  assert.equal(snap.requireAtrStop, false);
  assert.equal(snap.paper.fallbackAtrSl, c.paper.scriptDisasterStopAtr);
  // identity: it is a different experiment from the same cell under the account's recipe
  const control = planSnapshot(c, { ...c.executionPlans[0], id: 'ctl', exitPolicy: undefined });
  assert.notEqual(snap.signature, control.signature);
  assert.equal(control.paper.trailAfterR, 0.5);
  // behaviour: the script's stop (98) and targets are what the position carries; the account recipe would have refused this stop
  service.observe(ctx);
  const p = e.openPositions().find((x) => x.executionPlan?.id === 'own');
  assert.ok(p, 'the own-exits plan takes the entry');
  assert.equal(p!.sl, 98);
  assert.deepEqual(p!.tp.slice(0, 3), [110, 120, 130]);
});
test('own-exits plan validation: only the current reading, nothing layered on top', () => {
  const c = structuredClone(DEFAULT_CONFIG);
  const base = {
    id: 'own',
    revision: 1,
    enabled: true,
    scannerId: 's',
    symbol: 'ETHUSD',
    tf: '15m',
    variant: 'current',
    referenceEquity: 1000,
    exitPolicy: 'own-exits',
  } as ExecutionPlan;
  const tfs = TF_SECONDS;
  assert.deepEqual(validateExecutionPlans([base], tfs, c), []);
  for (const bad of [
    { variant: 'native' },
    { variant: 'atr' },
    { takeProfit: { mode: 'r', rr: [1, 2, 3], split: [0, 0, 1] } },
    { trailing: { afterR: 1, giveBackPct: 10, floorAtR: 0, floorKeepR: 0 } },
    { maxHoldMinutes: 60 },
    { comparison: { group: 'g', role: 'control', kind: 'exit-policy' } },
  ])
    assert.ok(
      validateExecutionPlans([{ ...base, ...bad } as ExecutionPlan], tfs, c).some((x) =>
        /own exits|exit-policy|control/.test(x),
      ),
      JSON.stringify(bad),
    );
  // the stop ceiling may only tighten, as for every research plan
  assert.ok(validateExecutionPlans([{ ...base, maxStopLossPct: 5 }], tfs, c).some((x) => /ceiling/.test(x)));
  assert.equal(validateExecutionPlans([{ ...base, maxStopLossPct: 2 }], tfs, c).length, 0);
});

for (const channel of ['observe', 'observeScan'] as const)
  test(`own-exits ${channel}: partial author exits leave quantity intact; a full exit closes it`, (t) => {
    const { c, e, service, ctx } = setup(t);
    c.executionPlans = [
      {
        id: 'own',
        revision: 1,
        enabled: true,
        scannerId: 's',
        symbol: 'ETHUSD',
        tf: '15m',
        variant: 'current',
        referenceEquity: 1000,
        exitPolicy: 'own-exits',
        ...(channel === 'observeScan' ? { readingOverride: { version: 1 } } : {}),
      },
    ];
    c.scanners.s.entryProtection = 'atr';
    const send = (kind: 'entry' | 'exit', partial = false) => {
      if (channel === 'observe')
        service.observe({
          ...ctx,
          at: kind === 'entry' ? T : T + 60000,
          event: { ...ctx.event, kind, exitType: 'close', partial },
        });
      else
        service.observeScan({
          ...ctx,
          at: kind === 'entry' ? T : T + 60000,
          patched: 'strategy("test")',
          since: ctx.bars.at(-1)!.time,
          newLabelKeys: new Set(),
          refusal: () => null,
          result: {
            id: 1,
            ok: true,
            ms: 1,
            bars: 35,
            lastBarTime: ctx.bars.at(-1)!.time,
            warnings: 0,
            shapes: [],
            labels: [],
            plots: [],
            alerts: [
              {
                type: 'alert',
                time: ctx.bars.at(-1)!.time,
                barIndex: 34,
                message: `STRATEGY ${kind} long @ 100${partial ? ' partial=1' : ''}`,
              },
            ],
          },
        });
    };
    send('entry');
    const pos = e.openPositions()[0];
    assert.ok(pos);
    const qty = pos.qtyOpen;
    if (channel === 'observe')
      assert.equal(pos.sl, 98, 'entry protection cannot discard the native stop in the dispatch path');
    send('exit', true);
    assert.equal(e.position(pos.id)?.qtyOpen, qty);
    assert.equal(e.position(pos.id)?.status, 'open');
    send('exit');
    assert.equal(e.position(pos.id)?.qtyOpen, 0);
    assert.equal(e.position(pos.id)?.status, 'closed');
  });

test("own-exits plan keeps the script's own stop and targets even when the scanner asks for ATR entry protection; a partial exit is not replayed as a full close", (t) => {
  const { c } = setup(t);
  (c.scanners as any).s = { ...(c.scanners as any).s, entryProtection: 'atr' };
  const own = {
    id: 'own',
    revision: 1,
    enabled: true,
    scannerId: 's',
    symbol: 'ETHUSD',
    tf: '15m',
    variant: 'current',
    referenceEquity: 1000,
    exitPolicy: 'own-exits',
  } as ExecutionPlan;
  const plain = { ...own, id: 'plain', exitPolicy: undefined } as ExecutionPlan;
  c.executionPlans = [own, plain];
  const ev = (over: Record<string, unknown>) =>
    ({
      kind: 'entry',
      side: 'long',
      price: 100,
      sl: 98,
      tp: [104, 108],
      label: 'x',
      message: 'x',
      source: 'alert',
      barTime: 0,
      barIndex: 0,
      ...over,
    }) as any;
  const entry = ev({});
  const ownOut = planEvents([entry], [], planSnapshot(c, own));
  assert.equal(ownOut[0].sl, 98, "own exits: the author's stop survives");
  assert.deepEqual(ownOut[0].tp, [104, 108], "own exits: the author's targets survive");
  const plainOut = planEvents([entry], [], planSnapshot(c, plain));
  assert.equal(plainOut[0].sl, undefined, "a non-own plan still takes the scanner's ATR protection");
  assert.deepEqual(plainOut[0].tp, []);
  // a partial strategy exit cannot be replicated: dropping it is honest, closing the whole position would not be
  const partial = ev({ kind: 'exit', exitType: 'close', partial: true, sl: undefined, tp: [] }),
    whole = ev({ kind: 'exit', exitType: 'close', sl: undefined, tp: [] });
  assert.deepEqual(
    planEvents([partial, whole], [], planSnapshot(c, own)).map((x) => x.partial ?? false),
    [false],
    'own exits: only the whole closure remains',
  );
  assert.equal(
    planEvents([partial], [], planSnapshot(c, plain)).length,
    1,
    'other plans keep the exit they always had',
  );
});

test('exit comparisons expose winners cut and all losses, and reject different entries for the two-bar study', (t) => {
  const { db, c, e, service, ctx } = setup(t);
  payoffPair(c);
  // This fixture exercises the reporting axis independently of candidate execution.
  for (const p of c.executionPlans!) p.comparison!.kind = 'two-bar';
  service.observe(ctx);
  e.onTrade('ETHUSD', 100, 10, T + 1, T + 1);
  const control = e.openPositions().find((p) => p.executionPlan?.id === 'control')!,
    candidate = e.openPositions().find((p) => p.executionPlan?.id === 'candidate')!;
  e.onTrade('ETHUSD', 101.2, 10, T + 1000, T + 1000);
  e.onTrade('ETHUSD', 100.9, 10, T + 2000, T + 2000);
  e.onTrade('ETHUSD', 97, 10, T + 3000, T + 3000);
  let v = service.view().comparisons[0];
  assert.equal(v.matchedClosed, 1);
  assert.equal(v.kind, 'two-bar');
  assert.equal(v.matchedWinnersCut, 1);
  assert.equal(v.matchedControlLosses, 0);
  assert.equal(v.matchedCandidateLosses, 1);
  assert.equal(v.matchedCandidateStops, 1);
  assert.equal(v.promotionEligible, false);
  db.run('UPDATE positions SET entry_price=entry_price+.1 WHERE id=?', candidate.id);
  v = service.view().comparisons[0];
  assert.equal(v.matchedEntryMismatch, 1);
  assert.equal(v.matchedClosed, 0);
  assert.equal(v.matchedDeltaNet, null);
  assert.ok(control.id !== candidate.id);
});
