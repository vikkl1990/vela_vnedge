import { RETREAT_GUARD_PROFILE } from './retreatGuardProfile.ts';
import { retreatEvidence } from './retreatEvidence.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { DEFAULT_CONFIG } from '../config.ts';
import { PaperEngine } from '../paper/engine.ts';
import { EntryDepthGate, wireEntryDepth } from '../risk/entryDepth.ts';
import { OpenTradeMonitor } from './openTradeMonitor.ts';
import {
  INTRABAR_RULE,
  INTRABAR_STRESS,
  EARLY_PROFIT_RULE,
  EARLY_PROFIT_STRESS,
  pressure,
} from './intrabarProtection.ts';
import { SCANNER_PROFIT_PROFILES, scannerProfitRules } from './scannerProfitProfiles.ts';
import type { IntrabarFlowSnapshot } from '../orderflow/intrabar.ts';
const T = 1800000000000;
const book = (at: number, price = 101, size = 10000, side: 'long' | 'short' = 'long') => ({
  receivedAt: at,
  exchangeAt: at,
  bids: [{ price: side === 'long' ? price : price - 0.01, size: side === 'long' ? size : size * 4 }],
  asks: [{ price: side === 'long' ? price + 0.01 : price, size: side === 'long' ? size * 4 : size }],
});
function flow(at: number, side: 'long' | 'short' = 'long'): IntrabarFlowSnapshot {
  const w = {
    trades: 20,
    buy: side === 'long' ? 1 : 9,
    sell: side === 'long' ? 9 : 1,
    imbalance: side === 'long' ? -0.8 : 0.8,
    firstPrice: 100,
    lastPrice: side === 'long' ? 99 : 101,
  };
  return {
    at,
    since: T - 60000,
    covered: true,
    reason: null,
    lastTradeAt: at,
    windows: { s5: { ...w }, s15: { ...w }, s60: { ...w } },
  };
}
async function fixture(
  t: any,
  side: 'long' | 'short' = 'long',
  symbol = 'INITUSD',
  options: {
    bid?: number;
    ask?: number;
    depthAge?: number;
    slippage?: number;
    scannerId?: string;
    controlBook?: 0 | 2;
    riskPerTradePct?: number;
  } = {},
) {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const cfg = structuredClone(DEFAULT_CONFIG);
  let now = T;
  Object.assign(cfg.paper, {
    initialEquity: 1000,
    sizingMode: 'risk',
    riskPerTradePct: options.riskPerTradePct ?? 1,
    maxStopLossPct: 0,
    maxSignalAgeSec: 0,
    minRiskFeeRatio: 0,
    useSpread: true,
    requireQuote: true,
    quoteMaxAgeMs: 5000,
    slippageBps: 0,
    quotedSlippageBps: options.slippage ?? 0,
    feeRatePct: 0.05,
    makerFeeRatePct: 0.02,
    feeTaxPct: 18,
    liquidation: false,
    latencyMs: 0,
    trailAfterR: 0,
    floorAtR: 0,
    limitEntry: undefined,
    skipScriptStops: false,
    fillSource: 'candles',
  });
  cfg.execution.mode = 'paper';
  cfg.risk.marketGate = {
    ...cfg.risk.marketGate!,
    enabled: true,
    freshDepth: true,
    maxBookCostPct: 1,
    exempt: [],
  };
  const engine = new PaperEngine(db, () => cfg, { book: options.controlBook ?? 2, now: () => now });
  engine.causalExits = true;
  engine.sourceHashFor = () => 'source';
  engine.quotes = {
    executable: (_s, dir) => (dir === 'buy' ? (options.ask ?? 100) : (options.bid ?? 99.99)),
    markState: () => ({
      bestBid: options.bid ?? 99.99,
      bestAsk: options.ask ?? 100,
      at: now,
      quoteAt: now,
      quoteExchangeAt: now,
    }),
  };
  const gate = new EntryDepthGate({
    cfg: () => cfg,
    now: () => now,
    book: async () => ({
      timestamp: (now - (options.depthAge ?? 0)) * 1000,
      buy: [{ price: 99.99, size: 1000000 }],
      sell: [{ price: 100, size: 1000000 }],
    }),
  });
  wireEntryDepth(engine, engine, gate);
  await gate.prepare(symbol);
  const d = engine.onEntry(
    {
      kind: 'entry',
      side,
      price: 100,
      sl: side === 'long' ? 95 : 105,
      tp: [],
      label: 'entry',
      message: '',
      source: 'alert',
      barTime: T - 900000,
      barIndex: 0,
    },
    {
      scannerId: options.scannerId ?? 'test-scanner',
      scannerName: 'Test',
      symbol,
      tf: '15m',
      market: { tickSize: 0.01, contractValue: 1 },
      refPrice: 100,
      at: T,
      signalId: null,
      exitMode: 'both',
    },
  );
  assert.equal(d.action, 'opened', d.reason);
  const p = d.position!;
  let monitor = new OpenTradeMonitor(db, T - 1);
  const input = () => ({
    position: p,
    book: options.controlBook ?? 2,
    scope: options.controlBook === 0 ? 'paper' : 'shadow',
    ...engine.advisoryObservation(p),
  });
  const observe = (
    at: number,
    netPrice: number,
    overrides: Partial<ReturnType<typeof input>> = {},
    f = flow(at, side),
    b = book(at, netPrice, 10000, side),
  ) => {
    now = at;
    monitor.observeIntrabar({ ...input(), ...overrides }, f, b, at);
  };
  const trigger = () => {
    observe(T + 100, side === 'long' ? 102 : 98);
    observe(T + 1100, side === 'long' ? 101 : 99);
    observe(T + 2100, side === 'long' ? 101 : 99);
  };
  const rows = () =>
    db.all<any>(
      'SELECT * FROM advisory_exits WHERE rule IN (?,?) ORDER BY rule',
      INTRABAR_RULE,
      INTRABAR_STRESS,
    );
  const cohort = () => db.get<any>('SELECT * FROM advisory_intrabar_cohort WHERE rule=?', INTRABAR_RULE);
  const close = (net: number, reason = 'sl', at = T + 6000) => {
    db.run(
      "UPDATE positions SET status='closed',exit_at=?,exit_reason=?,realized_pnl=?,fees=0 WHERE id=?",
      at,
      reason,
      net,
      p.id,
    );
    monitor.resolve(at + 1);
  };
  return {
    db,
    cfg,
    engine,
    p,
    input,
    observe,
    trigger,
    rows,
    cohort,
    close,
    get monitor() {
      return monitor;
    },
    restart: (at: number) => {
      monitor = new OpenTradeMonitor(db, at);
    },
    settle: (at: number, b = book(at, side === 'long' ? 100.9 : 99.1, 10000, side)) =>
      monitor.settle(symbol, b, at, () => p),
  };
}
test('intrabar profit protection pairs causal depth fills with unchanged control and cannot modify paper or evidence', async (t) => {
  const x = await fixture(t),
    before = JSON.stringify(x.p),
    cfg = JSON.stringify(x.cfg),
    orders = x.db.all('SELECT * FROM orders');
  x.trigger();
  assert.equal(x.rows().length, 2, JSON.stringify(x.cohort()));
  x.settle(T + 2100, book(T + 2099));
  assert.ok(x.rows().every((r) => r.status === 'waiting'));
  x.settle(T + 2200);
  x.settle(T + 5200);
  assert.ok(x.rows().every((r) => r.status === 'filled'));
  assert.ok(
    x.rows().find((r) => r.rule === INTRABAR_STRESS).net < x.rows().find((r) => r.rule === INTRABAR_RULE).net,
  );
  assert.equal(JSON.stringify(x.p), before);
  assert.equal(JSON.stringify(x.cfg), cfg);
  assert.deepEqual(x.db.all('SELECT * FROM orders'), orders);
  assert.equal(x.engine.pendingExits().length, 0);
  x.close(-x.p.riskAmount);
  const g = x.monitor.view().intrabarStudy.groups[0];
  assert.equal(g.covered, 1);
  assert.ok(g.deltaR > 0);
  assert.equal(g.stopsBefore, 1);
  assert.equal(g.stopsAfter, 0);
  assert.equal(g.losersAfter, 0);
  assert.equal(x.monitor.view().intrabarStudy.promotionEligible, false);
  assert.equal(x.cohort().promotion_eligible, 0);
});
test('majors, alts and memes use symmetric short-side flow and ask execution', async (t) => {
  for (const symbol of ['BTCUSD', 'PARTIUSD', '1000PEPEUSD']) {
    const x = await fixture(t, 'short', symbol);
    x.trigger();
    assert.equal(x.rows().length, 2, JSON.stringify(x.cohort()));
    x.settle(T + 5200);
    const base = JSON.parse(x.rows().find((r) => r.rule === INTRABAR_RULE).payload);
    assert.equal(base.reports[0].price, 99.1);
  }
});
test('winners cut short and unchanged trades remain in the full paired comparison', async (t) => {
  const cut = await fixture(t);
  cut.trigger();
  cut.settle(T + 5200);
  cut.close(cut.p.riskAmount, 'trail');
  let g = cut.monitor.view().intrabarStudy.groups[0];
  assert.equal(g.winnersCut, 1);
  assert.equal(g.winnersLost, 0);
  assert.ok(g.deltaR < 0);
  const held = await fixture(t);
  held.observe(T + 100, 102);
  held.observe(T + 1100, 102);
  held.close(held.p.riskAmount, 'trail', T + 2100);
  g = held.monitor.view().intrabarStudy.groups[0];
  assert.equal(g.covered, 1);
  assert.equal(g.deltaR, 0);
});
test('quiet flow, unknown coverage, stale depth and pending stops cannot trigger', async (t) => {
  for (const kind of ['quiet', 'unknown', 'depth', 'pending', 'favorable']) {
    const x = await fixture(t);
    x.observe(T + 100, 102);
    for (const at of [T + 1100, T + 2100]) {
      const f = flow(at);
      if (kind === 'quiet') f.windows.s60.trades = 0;
      if (kind === 'unknown') f.covered = false;
      if (kind === 'favorable') f.windows.s15.imbalance = 0.8;
      x.observe(at, 101, { exitPending: kind === 'pending' }, f, book(kind === 'depth' ? T : at));
    }
    assert.equal(x.rows().length, 0, kind);
  }
});
test('old, experimental, maker-model and changed-policy entries never become comparable observations', async (t) => {
  const x = await fixture(t);
  x.observe(T + 100, 102, { book: 0 });
  x.observe(T + 100, 102, { scope: 'experiment' });
  x.observe(T + 100, 102, { position: { ...x.p, entryAt: T - 2 } });
  assert.equal(x.cohort(), undefined);
  x.db.run("UPDATE entry_fill_evidence SET source='limit-candle-model' WHERE position_id=?", x.p.id);
  x.trigger();
  assert.equal(x.cohort().status, 'unverified');
  assert.equal(x.rows().length, 0);
  const changed = await fixture(t);
  changed.observe(T + 100, 102);
  changed.p.policy!.adoptedAt = T;
  changed.observe(T + 1100, 101);
  assert.equal(changed.cohort().status, 'unverified');
});
test('observer gaps, short unseen trades and restarts remain unavailable rather than invented winners', async (t) => {
  const gap = await fixture(t);
  gap.observe(T + 100, 102);
  gap.observe(T + 4100, 101);
  gap.close(-10);
  assert.equal(gap.monitor.view().intrabarStudy.groups[0].unavailable, 1);
  const unseen = await fixture(t);
  unseen.close(-10);
  assert.equal(unseen.monitor.view().intrabarStudy.groups[0].unavailable, 1);
  const restart = await fixture(t);
  restart.trigger();
  restart.restart(T + 2200);
  restart.settle(T + 5200);
  restart.close(-10);
  assert.equal(restart.monitor.view().intrabarStudy.groups[0].covered, 0);
});
test('trigger and both arms commit atomically; missing fills and real exits stay censored', async (t) => {
  const x = await fixture(t);
  x.observe(T + 100, 102);
  x.observe(T + 1100, 101);
  x.db.db.exec(
    `CREATE TRIGGER abort_intrabar BEFORE INSERT ON advisory_exits WHEN NEW.rule='${INTRABAR_STRESS}' BEGIN SELECT RAISE(ABORT,'test');END`,
  );
  assert.throws(() => x.observe(T + 2100, 101));
  assert.equal(x.rows().length, 0);
  assert.equal(x.monitor.due(T + 6000).length, 0);
  const missed = await fixture(t);
  missed.trigger();
  missed.monitor.resolve(T + 40000);
  missed.close(-10, 'sl', T + 41000);
  assert.equal(missed.monitor.view().intrabarStudy.groups[0].unavailable, 1);
  const actual = await fixture(t);
  actual.trigger();
  actual.p.fills.push({ at: T + 2150, qty: actual.p.qty, price: 95, pnl: -10, fee: 0, reason: 'sl' });
  actual.settle(T + 2200);
  assert.ok(actual.rows().some((r) => r.status === 'censored'));
});
test('a single print or order-book imbalance alone is insufficient', () => {
  const f = flow(T);
  f.windows.s5.firstPrice = f.windows.s5.lastPrice;
  assert.equal(pressure(f, book(T), 'long', T).adverse, false);
  f.windows.s5.firstPrice = 110;
  f.windows.s15.imbalance = 0;
  assert.equal(pressure(f, book(T), 'long', T).adverse, false);
});

test('quarantine and late accounting changes stay visible and cannot restore a disqualified cohort', async (t) => {
  const x = await fixture(t);
  x.trigger();
  x.settle(T + 5200);
  x.close(-x.p.riskAmount);
  const before = x.monitor.view().intrabarStudy.groups[0];
  assert.equal(before.covered, 1);
  x.db.run(
    'UPDATE positions SET fills=?,realized_pnl=realized_pnl-2 WHERE id=?',
    JSON.stringify({
      fills: [...x.p.fills, { at: T + 2150, price: 100, qty: 0, pnl: -2, fee: 0, reason: 'funding' }],
    }),
    x.p.id,
  );
  x.monitor.resolve(T + 7000);
  const after = x.monitor.view().intrabarStudy.groups[0];
  assert.ok(after.candidateNet < before.candidateNet);
  assert.ok(after.baselineNet < before.baselineNet);
  x.db.run(
    "INSERT INTO evidence_flags(position_id,entry_at,status,reason,source,checked_at) VALUES(?,?,'quarantined','test','test',?)",
    x.p.id,
    x.p.entryAt,
    T + 7001,
  );
  x.monitor.resolve(T + 7100);
  assert.equal(x.monitor.view().intrabarStudy.groups[0].covered, 0);
  x.db.run("UPDATE evidence_flags SET status='cleared' WHERE position_id=?", x.p.id);
  x.monitor.resolve(T + 7200);
  assert.equal(x.monitor.view().intrabarStudy.groups[0].covered, 0);
});

test('entry proof reproduces conservative quote/depth pricing under the original freshness and cost policy', async (t) => {
  for (const side of ['long', 'short'] as const) {
    const x = await fixture(t, side, 'INITUSD', { bid: 99.8, ask: 100.1, depthAge: 2000, slippage: 1 });
    x.observe(T + 100, side === 'long' ? 102 : 98);
    assert.equal(x.cohort().status, 'watching', x.cohort().payload);
    const d = JSON.parse(x.db.get<any>('SELECT depth FROM entry_fill_evidence').depth);
    assert.notEqual(d.vwap, x.p.entryPrice);
    // Entry policy can accept a two-second book; hypothetical exits still cannot.
    x.observe(T + 1100, 101, {}, flow(T + 1100), book(T - 1000));
    assert.equal(x.rows().length, 0);
  }
});
test('optimistic or undocumented prices and stale/future entry observations remain excluded', async (t) => {
  for (const change of ['price', 'missing-quote', 'future-quote', 'stale-quote', 'stale-depth']) {
    const x = await fixture(t);
    const depth = JSON.parse(x.db.get<any>('SELECT depth FROM entry_fill_evidence').depth);
    if (change === 'price') {
      depth.asks[0].price = 100.1;
      x.db.run('UPDATE entry_fill_evidence SET depth=?', JSON.stringify(depth));
    }
    if (change === 'missing-quote') x.db.run('UPDATE entry_execution SET quote_at=NULL');
    if (change === 'future-quote') x.db.run('UPDATE entry_execution SET quote_at=?', T + 1);
    if (change === 'stale-quote') x.db.run('UPDATE entry_execution SET quote_exchange_at=?', T - 5001);
    if (change === 'stale-depth') {
      depth.exchangeAt = T - 5001;
      x.db.run('UPDATE entry_fill_evidence SET depth=?', JSON.stringify(depth));
    }
    x.observe(T + 100, 102);
    assert.equal(x.cohort().status, 'unverified', change);
  }
});

test('entry verification uses the captured entry quantity while keeping a distinct frozen exit quantity', async (t) => {
  for (const side of ['long', 'short'] as const) {
    const x = await fixture(t, side),
      row = x.db.get<any>('SELECT depth FROM entry_fill_evidence'),
      d = JSON.parse(row.depth);
    const levels = side === 'long' ? d.asks : d.bids,
      original = levels[0];
    // The next contract would walk another price level. It belongs to the exit
    // exposure reference, not to the entry that actually filled.
    levels.splice(
      0,
      levels.length,
      { price: original.price, size: d.requestedQty },
      { price: original.price + (side === 'long' ? 0.01 : -0.01), size: 1000000 },
    );
    x.db.run('UPDATE entry_fill_evidence SET depth=?', JSON.stringify(d));
    const before = JSON.stringify(x.p),
      orders = x.db.all('SELECT * FROM orders'),
      cfg = JSON.stringify(x.cfg),
      exitQty = d.requestedQty + 1;
    x.observe(T + 100, side === 'long' ? 102 : 98, { marketQty: exitQty });
    assert.equal(x.cohort().status, 'watching', x.cohort().payload);
    assert.equal(JSON.parse(x.cohort().payload).marketQty, exitQty, 'exit exposure is never rewritten');
    assert.equal(JSON.stringify(x.p), before);
    assert.deepEqual(x.db.all('SELECT * FROM orders'), orders);
    assert.equal(JSON.stringify(x.cfg), cfg);
    assert.equal(x.cohort().promotion_eligible, 0);
  }
});

test('missing, malformed or inconsistent entry quantity evidence is never replaced by the exit reference', async (t) => {
  for (const change of ['missing', 'fractional', 'zero', 'wrong-side', 'wrong-vwap']) {
    const x = await fixture(t),
      d = JSON.parse(x.db.get<any>('SELECT depth FROM entry_fill_evidence').depth);
    if (change === 'missing') delete d.requestedQty;
    if (change === 'fractional') d.requestedQty = 0.5;
    if (change === 'zero') d.requestedQty = 0;
    if (change === 'wrong-side') d.side = 'short';
    if (change === 'wrong-vwap') d.vwap += 0.01;
    x.db.run('UPDATE entry_fill_evidence SET depth=?', JSON.stringify(d));
    x.observe(T + 100, 102);
    assert.equal(x.cohort().status, 'unverified', change);
    assert.equal(x.rows().length, 0);
  }
});

test('early net-profit protection works below 0.5R on quiet markets only after sustained fresh executable retreat', async (t) => {
  for (const side of ['long', 'short'] as const) {
    const x = await fixture(t, side, '1000PEPEUSD'),
      before = JSON.stringify(x.p),
      sign = side === 'long' ? 1 : -1;
    const unit = Math.abs(x.p.entryPrice - x.p.slOriginal!);
    const price = (r: number) => x.p.entryPrice + sign * unit * r;
    const quiet = (at: number) => {
      const f = flow(at, side);
      f.windows.s60.trades = 0;
      return f;
    };
    x.observe(T + 100, price(0.3), {}, quiet(T + 100));
    for (let sec = 1; sec <= 6; sec++)
      x.observe(T + 100 + sec * 1000, price(0.16), {}, quiet(T + 100 + sec * 1000));
    const rows = x.db.all<any>(
      'SELECT * FROM advisory_exits WHERE rule IN (?,?)',
      EARLY_PROFIT_RULE,
      EARLY_PROFIT_STRESS,
    );
    assert.equal(rows.length, 2);
    assert.equal(x.rows().length, 0, 'quiet flow never becomes a flow trigger');
    assert.equal(JSON.stringify(x.p), before, 'candidate cannot change actual protection');
    x.settle(T + 9200, book(T + 9200, price(0.14), 10000, side));
    x.close(-x.p.riskAmount, 'sl', T + 10000);
    const g = x.monitor.view().earlyProfitStudy.groups[0];
    assert.equal(g.covered, 1);
    assert.ok(g.deltaR > 0);
    assert.equal(g.stopsBefore, 1);
    assert.equal(g.stopsAfter, 0);
    assert.equal(g.winnersCut, 0);
  }
});
test('early protection counts winners cut and cannot trigger on spread noise, a single retreat, or repeated books', async (t) => {
  const x = await fixture(t);
  x.observe(T + 100, 101.5);
  for (let sec = 1; sec <= 6; sec++) x.observe(T + 100 + sec * 1000, 100.8);
  x.settle(T + 9200, book(T + 9200, 100.7));
  x.close(x.p.riskAmount, 'trail', T + 10000);
  assert.equal(x.monitor.view().earlyProfitStudy.groups[0].winnersCut, 1);
  for (const kind of ['single', 'noise', 'repeated', 'favorable', 'below-cost', 'already-armed']) {
    const y = await fixture(t);
    y.observe(T + 100, kind === 'already-armed' ? 104 : 101.5);
    for (let sec = 1; sec <= 7; sec++) {
      const at = T + 100 + sec * 1000,
        price =
          kind === 'noise'
            ? 101.4
            : kind === 'single' && sec > 1
              ? 101.5
              : kind === 'below-cost'
                ? 100.05
                : 100.8;
      const b = book(kind === 'repeated' ? T + 1100 : at, price);
      if (kind === 'favorable') {
        b.bids[0].size = 100000;
        b.asks[0].size = 1;
      }
      y.observe(at, price, {}, flow(at), b);
    }
    assert.equal(
      y.db.get<any>('SELECT count(*) n FROM advisory_exits WHERE rule=?', EARLY_PROFIT_RULE).n,
      0,
      kind,
    );
  }
});

test('early protection restarts confirmation on recovery and never replaces an already armed trail', async (t) => {
  const x = await fixture(t);
  x.observe(T + 100, 101.5);
  x.observe(T + 1100, 100.8);
  x.observe(T + 2100, 100.8);
  x.observe(T + 3100, 100.9); // Fresh recovery clears sustained pressure.
  for (const at of [T + 4100, T + 5100, T + 6100]) x.observe(at, 100.8);
  assert.equal(x.db.get<any>('SELECT count(*) n FROM advisory_exits WHERE rule=?', EARLY_PROFIT_RULE).n, 0);
  const y = await fixture(t);
  y.p.trailArmedAt = T;
  y.observe(T + 100, 101.5);
  for (let sec = 1; sec <= 7; sec++) y.observe(T + 100 + 1000 * sec, 100.8);
  assert.equal(y.db.get<any>('SELECT count(*) n FROM advisory_exits WHERE rule=?', EARLY_PROFIT_RULE).n, 0);
});

test('each frozen scanner hypothesis pairs realistic delayed/stressed fills with unchanged actual SLs, long and short', async (t) => {
  for (const profile of SCANNER_PROFIT_PROFILES)
    for (const side of ['long', 'short'] as const) {
      const x = await fixture(t, side, 'INITUSD', { scannerId: profile.scanners[0] });
      const sign = side === 'long' ? 1 : -1,
        unit = Math.abs(x.p.entryPrice - x.p.slOriginal!),
        price = (r: number) => x.p.entryPrice + sign * unit * r;
      const before = JSON.stringify(x.p),
        config = JSON.stringify(x.cfg),
        orders = x.db.all('SELECT * FROM orders');
      x.observe(T + 100, price(0.43));
      for (let sec = 1; sec <= 7; sec++) x.observe(T + 100 + sec * 1000, price(0.17));
      const ids = scannerProfitRules(profile),
        rows = x.db.all<any>('SELECT * FROM advisory_exits WHERE rule IN (?,?)', ids.rule, ids.stressRule);
      assert.equal(rows.length, 2, profile.id);
      assert.equal(JSON.stringify(x.p), before);
      assert.equal(JSON.stringify(x.cfg), config);
      assert.deepEqual(x.db.all('SELECT * FROM orders'), orders);
      // A pre-decision book cannot fill either hypothetical order.
      x.settle(T + 9500, book(T + 1100, price(0.16), 10000, side));
      assert.ok(
        x.db
          .all<any>('SELECT status FROM advisory_exits WHERE rule IN (?,?)', ids.rule, ids.stressRule)
          .every((r) => r.status === 'waiting'),
      );
      x.settle(T + 9600, book(T + 9600, price(0.15), 10000, side));
      x.close(-x.p.riskAmount, 'sl', T + 11000);
      const g = x.monitor.view().scannerProfitStudy.groups.find((g) => g.profile === profile.name)!;
      assert.equal(g.covered, 1, profile.id);
      assert.ok(g.deltaR > 0);
      assert.ok(g.stressDeltaR > 0);
      assert.equal(g.stopsBefore, 1);
      assert.equal(g.stopsAfter, 0);
      assert.equal(g.winnersCut, 0);
      assert.ok(
        x.db
          .all<any>('SELECT promotion_eligible FROM advisory_intrabar_cohort WHERE rule=?', ids.rule)
          .every((r) => r.promotion_eligible === 0),
      );
    }
});
test('scanner protection reports winners cut and excludes unrelated or maker-model evidence', async (t) => {
  const profile = SCANNER_PROFIT_PROFILES[0],
    rules = scannerProfitRules(profile),
    x = await fixture(t, 'long', 'PARTIUSD', { scannerId: profile.scanners[0] });
  const unit = Math.abs(x.p.entryPrice - x.p.slOriginal!),
    price = (r: number) => x.p.entryPrice + unit * r;
  x.observe(T + 100, price(0.43));
  for (let sec = 1; sec <= 7; sec++) x.observe(T + 100 + sec * 1000, price(0.17));
  x.settle(T + 9600, book(T + 9600, price(0.15)));
  x.close(x.p.riskAmount, 'trail', T + 11000);
  const group = x.monitor.view().scannerProfitStudy.groups.find((g) => g.profile === profile.name)!;
  assert.equal(group.winnersCut, 1);
  assert.ok(group.deltaR < 0);
  assert.equal(x.monitor.view().scannerProfitStudy.promotionEligible, false);
  for (const kind of ['unrelated', 'maker'] as const) {
    const y = await fixture(t, 'long', 'BTCUSD', {
      scannerId: kind === 'unrelated' ? 'different' : profile.scanners[0],
    });
    if (kind === 'maker') y.db.run("UPDATE entry_fill_evidence SET source='limit-candle-model'");
    y.observe(T + 100, 102, { book: 2, scope: 'shadow' });
    assert.equal(y.db.all('SELECT * FROM advisory_exits WHERE rule=?', rules.rule).length, 0, kind);
    if (kind !== 'maker')
      assert.equal(
        y.db.all('SELECT * FROM advisory_intrabar_cohort WHERE rule=?', rules.rule).length,
        0,
        kind,
      );
  }
});
test('flow-required scanner profiles abstain on quiet flow; depth-only profiles never infer aggressive flow', async (t) => {
  for (const profile of [SCANNER_PROFIT_PROFILES[0], SCANNER_PROFIT_PROFILES[1]]) {
    const x = await fixture(t, 'long', 'ETHUSD', { scannerId: profile.scanners[0] });
    const unit = Math.abs(x.p.entryPrice - x.p.slOriginal!),
      price = (r: number) => x.p.entryPrice + unit * r;
    const quiet = (at: number) => {
      const f = flow(at);
      f.windows.s60.trades = 0;
      return f;
    };
    x.observe(T + 100, price(0.43), {}, quiet(T + 100));
    for (let sec = 1; sec <= 7; sec++)
      x.observe(T + 100 + sec * 1000, price(0.17), {}, quiet(T + 100 + sec * 1000));
    assert.equal(
      x.db.all('SELECT * FROM advisory_exits WHERE rule=?', scannerProfitRules(profile).rule).length,
      profile.requireFlow ? 0 : 1,
    );
  }
});
test('scanner identity changes with threshold changes, and restarts cannot reconstruct a missed trigger', async (t) => {
  const profile = SCANNER_PROFIT_PROFILES[0],
    rules = scannerProfitRules(profile);
  assert.notEqual(scannerProfitRules({ ...profile, minPeakR: 0.26 }).rule, rules.rule);
  const x = await fixture(t, 'long', 'INITUSD', { scannerId: profile.scanners[0] });
  x.observe(T + 100, 102);
  x.restart(T + 1000);
  x.observe(T + 1100, 101);
  const row = x.db.get<any>('SELECT status,payload FROM advisory_intrabar_cohort WHERE rule=?', rules.rule)!;
  assert.equal(row.status, 'unverified');
  assert.match(JSON.parse(row.payload).reason, /restarted/);
  assert.equal(x.db.all('SELECT * FROM advisory_exits WHERE rule=?', rules.rule).length, 0);
});
test('scanner suites exclude quarantined or rebound completed controls without changing evidence flags', async (t) => {
  const p = SCANNER_PROFIT_PROFILES[0],
    x = await fixture(t, 'long', 'BTCUSD', { scannerId: p.scanners[0] });
  x.observe(T + 100, 100.1);
  x.observe(T + 1100, 100.1);
  x.close(x.p.riskAmount, 'trail', T + 1200);
  const view = () => x.monitor.view().scannerProfitStudy.groups.find((g) => g.profile === p.name)!;
  assert.equal(view().covered, 1);
  x.db.run('UPDATE positions SET policy_id=? WHERE id=?', 'different-policy', x.p.id);
  assert.equal(view().covered, 0);
  assert.equal(view().unavailable, 1);
  x.db.run('UPDATE positions SET policy_id=? WHERE id=?', x.p.policy!.id, x.p.id);
  x.db.run(
    "INSERT INTO evidence_flags VALUES(?,?,'quarantined','owned fixture','test',?)",
    x.p.id,
    x.p.entryAt,
    T + 1300,
  );
  assert.equal(view().covered, 0);
  assert.equal(view().unavailable, 1);
  assert.equal(x.db.get<any>("SELECT count(*) n FROM evidence_flags WHERE status='quarantined'").n, 1);
});

test('scanner trigger writes and pending arms roll back atomically when its stress arm fails', async (t) => {
  const profile = SCANNER_PROFIT_PROFILES[0],
    ids = scannerProfitRules(profile),
    x = await fixture(t, 'long', 'INITUSD', { scannerId: profile.scanners[0] });
  x.db.db.exec(
    `CREATE TRIGGER reject_scanner_stress BEFORE INSERT ON advisory_exits WHEN NEW.rule='${ids.stressRule}' BEGIN SELECT RAISE(ABORT,'owned stress fault');END`,
  );
  const unit = Math.abs(x.p.entryPrice - x.p.slOriginal!),
    price = (r: number) => x.p.entryPrice + unit * r;
  x.observe(T + 100, price(0.43));
  for (let sec = 1; sec < 6; sec++) x.observe(T + 100 + sec * 1000, price(0.17));
  const original = JSON.stringify(x.p),
    orders = x.db.all('SELECT * FROM orders');
  assert.throws(() => x.observe(T + 6100, price(0.17)), /owned stress fault/);
  assert.equal(
    x.db.all('SELECT * FROM advisory_exits WHERE rule IN (?,?)', ids.rule, ids.stressRule).length,
    0,
  );
  assert.equal(x.monitor.due(T + 20000).filter((r) => [ids.rule, ids.stressRule].includes(r.rule)).length, 0);
  assert.equal(JSON.stringify(x.p), original);
  assert.deepEqual(x.db.all('SELECT * FROM orders'), orders);
});
test('scanner candidates conserve partial depth and cannot use an old book twice', async (t) => {
  const profile = SCANNER_PROFIT_PROFILES[0],
    ids = scannerProfitRules(profile),
    x = await fixture(t, 'long', 'ETHUSD', { scannerId: profile.scanners[0], riskPerTradePct: 3 });
  const unit = Math.abs(x.p.entryPrice - x.p.slOriginal!),
    price = (r: number) => x.p.entryPrice + unit * r;
  x.observe(T + 100, price(0.43), { marketQty: x.p.qty });
  for (let sec = 1; sec <= 6; sec++) x.observe(T + 100 + sec * 1000, price(0.17), { marketQty: x.p.qty });
  assert.ok(x.p.qty > 1, 'partial fixture needs more than one contract');
  const partial = book(T + 7000, price(0.15), 1);
  x.settle(T + 7000, partial);
  const first = x.db.get<any>('SELECT * FROM advisory_exits WHERE rule=?', ids.rule)!;
  assert.equal(first.status, 'partial');
  assert.equal(first.market_filled, 1);
  x.settle(T + 7000, partial);
  assert.equal(
    x.db.get<any>('SELECT market_filled FROM advisory_exits WHERE rule=?', ids.rule)!.market_filled,
    1,
  );
  for (let i = 0; i < 3; i++) x.settle(T + 10000 + i, book(T + 10000 + i, price(0.14), 100000));
  const done = x.db.all<any>(
    'SELECT status,market_qty,market_filled FROM advisory_exits WHERE rule IN (?,?)',
    ids.rule,
    ids.stressRule,
  );
  assert.ok(done.every((r) => r.status === 'filled' && r.market_qty === r.market_filled));
});

test('paper trades provide independent read-only controls; their candidate exits remain advisory and version-bound', async (t) => {
  const profile = SCANNER_PROFIT_PROFILES[0],
    ids = scannerProfitRules(profile),
    x = await fixture(t, 'long', 'PARTIUSD', { scannerId: profile.scanners[0], controlBook: 0 });
  assert.equal(
    x.db.get<any>('SELECT evidence_scope FROM positions WHERE id=?', x.p.id).evidence_scope,
    'account',
  );
  const before = JSON.stringify(x.p),
    orders = x.db.all('SELECT * FROM orders'),
    cfg = JSON.stringify(x.cfg),
    unit = Math.abs(x.p.entryPrice - x.p.slOriginal!),
    price = (r: number) => x.p.entryPrice + unit * r;
  x.observe(T + 100, price(0.43));
  for (let sec = 1; sec <= 7; sec++) x.observe(T + 100 + sec * 1000, price(0.17));
  const rows = x.db.all<any>('SELECT * FROM advisory_exits WHERE rule IN (?,?)', ids.rule, ids.stressRule);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.book === 0 && r.scope === 'paper' && r.promotion_eligible === 0));
  assert.equal(JSON.stringify(x.p), before);
  assert.deepEqual(x.db.all('SELECT * FROM orders'), orders);
  assert.equal(JSON.stringify(x.cfg), cfg);
  assert.equal(
    x.db.all('SELECT * FROM advisory_intrabar_cohort WHERE rule IN (?,?)', EARLY_PROFIT_RULE, INTRABAR_RULE)
      .length,
    0,
    'legacy studies remain shadow-only',
  );
  x.settle(T + 9600, book(T + 9600, price(0.15)));
  x.close(-x.p.riskAmount, 'sl', T + 11000);
  const g = x.monitor.view().scannerProfitStudy.groups.find((g) => g.profile === profile.name)!;
  assert.equal(g.controlBook, 'paper');
  assert.equal(g.covered, 1);
  assert.ok(g.deltaR > 0);
});

test('missing executable depth cannot become an unchanged verified control while the observer timer runs', async (t) => {
  const x = await fixture(t);
  x.observe(T + 100, 102);
  for (let i = 1; i <= 4; i++)
    x.monitor.observeIntrabar(x.input(), flow(T + 100 + i * 1000), null, T + 100 + i * 1000);
  const c = JSON.parse(x.cohort().payload);
  assert.equal(c.status, 'unverified');
  assert.match(c.reason, /Executable depth gap/);
  x.close(-10, 'sl', T + 5000);
  assert.equal(x.monitor.view().intrabarStudy.groups[0].covered, 0);
});
test('entry enrollment is immediate and idempotent but cannot invent an executable observation', async (t) => {
  const x = await fixture(t),
    before = JSON.stringify(x.p),
    orders = x.db.all('SELECT * FROM orders');
  x.monitor.enrollIntrabar(x.input(), T + 100);
  x.monitor.enrollIntrabar(x.input(), T + 200);
  const c = JSON.parse(x.cohort().payload);
  assert.equal(c.lastAt, T + 100);
  assert.equal(c.lastExecutableAt, 0);
  assert.equal(c.samples, 0);
  x.close(-10, 'sl', T + 2100);
  assert.equal(x.monitor.view().intrabarStudy.groups[0].covered, 0);
  assert.deepEqual(x.db.all('SELECT * FROM orders'), orders);
  assert.equal(JSON.stringify(x.p), before);
});

test('uniform retreat guard compares an otherwise unlisted paper scanner and fails closed on tampered paired fills', async (t) => {
  const x = await fixture(t, 'long', 'PARTIUSD', { scannerId: 'unlisted-scanner', controlBook: 0 });
  const ids = scannerProfitRules(RETREAT_GUARD_PROFILE),
    unit = Math.abs(x.p.entryPrice - x.p.slOriginal!),
    px = (r: number) => x.p.entryPrice + unit * r;
  x.db.run('INSERT OR IGNORE INTO scanner_source_versions VALUES(?,?)', 'source', 'test source');
  x.monitor.enrollIntrabar(x.input(), T + 10);
  x.observe(T + 100, px(0.43));
  for (let sec = 1; sec <= 7; sec++) x.observe(T + 100 + sec * 1000, px(0.17));
  const receipts = x.db.all<any>(
    'SELECT * FROM advisory_exits WHERE rule IN (?,?)',
    ids.rule,
    ids.stressRule,
  );
  assert.equal(receipts.length, 2);
  assert.ok(receipts.every((r) => r.scope === 'paper' && r.book === 0 && r.promotion_eligible === 0));
  x.settle(T + 9600, book(T + 9600, px(0.15)));
  x.close(-x.p.riskAmount, 'sl', T + 11000);
  const report = retreatEvidence(x.db, T + 12000),
    g = report.groups.find((g) => g.rule === ids.rule)!;
  assert.equal(g.scanner, 'unlisted-scanner');
  assert.equal(g.book, 0);
  assert.equal(g.assessment.controls, 1);
  assert.equal(g.assessment.triggers, 1);
  assert.equal(g.assessment.reviewReady, false);
  assert.equal(g.assessment.paperAction, 'keep-current');
  const receipt = x.db.get<any>('SELECT * FROM advisory_exits WHERE rule=?', ids.rule)!;
  const payload = JSON.parse(receipt.payload);
  assert.equal(payload.reports[0].consumedQty, 0);
  payload.reports[0].price += 1;
  x.db.run('UPDATE advisory_exits SET payload=? WHERE id=?', JSON.stringify(payload), receipt.id);
  assert.equal(
    retreatEvidence(x.db, T + 12000).groups.find((g) => g.rule === ids.rule)!.assessment.controls,
    0,
  );
});
