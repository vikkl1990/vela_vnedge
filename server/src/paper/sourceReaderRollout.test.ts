import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  enableSourceReaders,
  READER_PLANS,
  FISHER_CONTROL,
} from '../../../ops/enable-source-reader-shadow.ts';
import { ConfigStore, DEFAULT_CONFIG } from '../config.ts';
import { ScannerRegistry } from '../scanners/registry.ts';
import { PRECISION_NATIVE, NEO_NATIVE } from '../scanners/sourceReaders.ts';
import { planSnapshot, validateExecutionPlans, MAX_RESEARCH_PLANS } from './executionPlans.ts';
function fixture(t: any) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-shadow-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  const c = structuredClone(DEFAULT_CONFIG);
  c.incubator.enabled = true;
  c.execution.mode = 'paper';
  c.execution.allowProduction = false;
  c.paper.marginPerTrade = 150;
  c.paper.maxStopLossPct = 3;
  c.executionPlans = [];
  c.scanners[FISHER_CONTROL] = { enabled: false, symbols: null, timeframes: null, exitMode: 'both' };
  fs.writeFileSync(file, JSON.stringify(c));
  return { file, c };
}
test('source reader activation is dry-run safe, retains other settings and is idempotent', (t) => {
  const { file, c } = fixture(t);
  const before = fs.readFileSync(file, 'utf8');
  const dry = enableSourceReaders(file, true);
  assert.equal(dry.plans.length, 4);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  const result = enableSourceReaders(file);
  assert.ok(result.changed);
  const cfg = new ConfigStore(file).get();
  assert.deepEqual(cfg.paper, c.paper);
  assert.deepEqual(cfg.risk, c.risk);
  assert.deepEqual(cfg.incubator, c.incubator);
  assert.equal(cfg.scanners[PRECISION_NATIVE].enabled, false);
  assert.equal(cfg.scanners[NEO_NATIVE].enabled, false);
  assert.equal(cfg.executionPlans?.length, 4);
  const written = fs.readFileSync(file, 'utf8');
  assert.equal(enableSourceReaders(file).changed, false);
  assert.equal(fs.readFileSync(file, 'utf8'), written);
});
test('activation refuses production, drifted files, edited plans and unreviewed source hashes', (t) => {
  const { file, c } = fixture(t);
  assert.throws(() => enableSourceReaders(file, true, 'wrong hash'), /changed/);
  c.execution.mode = 'dry-run';
  fs.writeFileSync(file, JSON.stringify(c));
  assert.throws(() => enableSourceReaders(file, true), /paper-only/);
  c.execution.mode = 'paper';
  fs.writeFileSync(file, JSON.stringify(c));
  assert.throws(
    () =>
      enableSourceReaders(file, true, undefined, () => ({
        status: 'ok',
        source: 'changed',
        patched: 'changed',
      })),
    /Pinned source/,
  );
  enableSourceReaders(file);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.executionPlans[0].referenceEquity = 2000;
  fs.writeFileSync(file, JSON.stringify(raw));
  assert.throws(() => enableSourceReaders(file), /Edited plan/);
});
test('Fisher comparison rejects different economics and keeps the existing bounded studies', (t) => {
  const { file } = fixture(t);
  enableSourceReaders(file);
  const cfg = new ConfigStore(file).get();
  assert.deepEqual(validateExecutionPlans(cfg.executionPlans, { '15m': 900 }, cfg), []);
  cfg.executionPlans!.at(-1)!.referenceEquity = 2000;
  assert.ok(
    validateExecutionPlans(cfg.executionPlans, { '15m': 900 }, cfg).some((e) => /Fisher source arms/.test(e)),
  );
  assert.equal(MAX_RESEARCH_PLANS, 193);
  const reg = new ScannerRegistry(),
    fresh = new ConfigStore(file).get();
  for (const p of READER_PLANS) {
    const snap = planSnapshot(fresh, p, 'pinned');
    assert.equal(snap.paper.maxStopLossPct, 3);
    assert.equal(snap.paper.marginPerTrade, 150);
    if (p.scannerId === PRECISION_NATIVE || p.scannerId === NEO_NATIVE) {
      assert.deepEqual(snap.paper.fallbackRR, [0, 0, 0]);
      assert.deepEqual(snap.paper.tpSplit, [0, 0, 1]);
      assert.equal(snap.paper.skipScriptStops, false);
      assert.ok(reg.get(p.scannerId));
    }
  }
});

test('Fisher report pairs same-side confirmed markers across source versions and keeps evidence experimental', async (t) => {
  const { file } = fixture(t);
  enableSourceReaders(file);
  const c = new ConfigStore(file).get();
  c.executionPlans = c.executionPlans!.filter((p) => p.comparison);
  const { Db } = await import('../db.ts'),
    { PaperEngine } = await import('./engine.ts'),
    { PlanComparisons } = await import('./planComparisons.ts');
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  let now = 1_800_000_000_000;
  Object.assign(c.paper, {
    fillSource: 'tape',
    latencyMs: 1,
    minRiskFeeRatio: 0,
    requireQuote: false,
    useSpread: false,
    slippageBps: 0,
    quotedSlippageBps: 0,
    liquidation: false,
    skipScriptStops: false,
    maxSignalAgeSec: 0,
  });
  const e = new PaperEngine(db, () => c, { book: 2, now: () => now });
  e.causalExits = true;
  const svc = new PlanComparisons(
    db,
    () => c,
    e,
    () => 'source',
  );
  const bars = Array.from({ length: 60 }, (_, i) => ({
    time: now - (60 - i) * 900000,
    open: 100,
    high: 102,
    low: 98,
    close: 100,
    volume: 100,
  }));
  for (const p of c.executionPlans!) {
    const title = p.comparison!.role === 'control' ? 'Cross Up' : 'Buy Cross Signal';
    svc.observeScan({
      scannerId: p.scannerId,
      scannerName: 'Fisher',
      symbol: 'AIOTUSD',
      tf: '15m',
      patched: 'plotshape(true)',
      since: bars.at(-1)!.time,
      newLabelKeys: new Set(),
      bars,
      market: { tickSize: 0.01, contractValue: 0.01 },
      at: now,
      refPrice: 100,
      refusal: () => null,
      result: {
        id: 1,
        ok: true,
        ms: 1,
        bars: 60,
        lastBarTime: bars.at(-1)!.time,
        warnings: 0,
        alerts: [],
        shapes: [{ title, times: [bars.at(-1)!.time] }],
        labels: [],
        plots: [],
      },
    });
  }
  now += 2;
  e.onTrade('AIOTUSD', 100, 100000, now, now);
  const v = svc.view().comparisons[0];
  assert.equal(v.kind, 'source-update');
  assert.equal(v.sharedSignals, 1);
  assert.equal(v.promotionEligible, false);
  assert.equal(v.matchedClosed, 0);
  const count = db.get<{ n: number }>('SELECT count(*) n FROM execution_plan_cohorts')!.n;
  assert.equal(count, 2);
});

test('corrected native entries use causal shadow fills, exact stops/targets and current-price full exits', async (t) => {
  const { file } = fixture(t);
  enableSourceReaders(file);
  const cfg = new ConfigStore(file).get();
  Object.assign(cfg.paper, {
    fillSource: 'tape',
    latencyMs: 10,
    minRiskFeeRatio: 6,
    requireQuote: false,
    useSpread: false,
    slippageBps: 0,
    quotedSlippageBps: 0,
    depthUsdPerBp: 0,
    liquidation: false,
    maxSignalAgeSec: 0,
    limitEntry: undefined,
  });
  cfg.paper.marginLeverage = {
    base: 5,
    strong: 5,
    weak: 5,
    minTrades: 20,
    lookback: 30,
    strongAboveR: 0.05,
    weakBelowR: -0.05,
  };
  const { Db } = await import('../db.ts'),
    { PaperEngine } = await import('./engine.ts'),
    { planScannerId } = await import('./executionPlans.ts');
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  let now = 1_800_000_000_000;
  const engine = new PaperEngine(db, () => cfg, { book: 2, now: () => now });
  engine.causalExits = true;
  for (const source of [PRECISION_NATIVE, NEO_NATIVE]) {
    const def = cfg.executionPlans!.find((p) => p.scannerId === source)!,
      snap = planSnapshot(cfg, def, 'source-hash'),
      id = planScannerId(snap);
    const ev = {
      kind: 'entry' as const,
      side: 'long' as const,
      barTime: now - 900000,
      barIndex: 0,
      price: 100,
      sl: 98,
      tp: source === PRECISION_NATIVE ? [102, 104, 106] : [102],
      label: 'LONG native entry',
      message: '',
      source: 'alert' as const,
      ...(source === PRECISION_NATIVE ? { authorEntryAt: now } : {}),
    };
    const placed = engine.onEntry(ev, {
      scannerId: id,
      scannerName: 'native',
      symbol: def.symbol,
      tf: def.tf,
      market: { tickSize: 0.01, contractValue: 0.01 },
      at: now,
      refPrice: 100,
      atr: 2,
      exitMode: snap.exitMode,
      signalId: null,
      executionPlan: snap,
    });
    assert.ok(['pending', 'opened'].includes(placed.action), placed.reason);
    now += 20;
    engine.onTrade(def.symbol, 100, 100000, now, now);
    const p = engine.findOpen(id, def.symbol, def.tf)!;
    assert.ok(p);
    assert.equal(p.sl, 98);
    assert.deepEqual(p.tp, ev.tp);
    assert.ok(p.riskAmount <= 30);
    assert.ok(p.fees > 0);
    if (source === PRECISION_NATIVE) {
      now += 900000;
      engine.onScriptExit(id, def.symbol, def.tf, 'close', 106, now, 'script', 'long', undefined, {
        barTime: ev.barTime + 900000,
        source: 'alert',
        label: 'Precision close',
        authorEntryAt: ev.authorEntryAt,
      });
      assert.equal(p.status, 'open');
      now += 20;
      engine.settleExits(
        def.symbol,
        {
          receivedAt: now,
          exchangeAt: now,
          bids: [{ price: 99, size: 100000 }],
          asks: [{ price: 99.1, size: 100000 }],
        },
        now,
      );
      assert.equal(p.status, 'closed');
      assert.equal(p.exitPrice, 99, 'author target is never a retrospective execution price');
      assert.ok(p.fees > p.fills[0].fee);
    }
  }
  const unplanned = engine.onEntry(
    {
      kind: 'entry',
      side: 'long',
      barTime: now - 900000,
      barIndex: 0,
      price: 100,
      sl: 98,
      tp: [102],
      label: 'LONG',
      message: '',
      source: 'alert',
    },
    {
      scannerId: NEO_NATIVE,
      scannerName: 'native',
      symbol: 'SOLUSD',
      tf: '15m',
      market: { tickSize: 0.01, contractValue: 0.01 },
      at: now,
      refPrice: 100,
      atr: 2,
      signalId: null,
      exitMode: 'levels',
    },
  );
  assert.equal(unplanned.action, 'rejected');
});
