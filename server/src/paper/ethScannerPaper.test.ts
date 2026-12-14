import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { DEFAULT_CONFIG, validateConfig } from '../config.ts';
import { EntryDepthGate, wireEntryDepth } from '../risk/entryDepth.ts';
import { RiskManager } from '../risk/manager.ts';
import { PaperEngine, type MarketInfo } from './engine.ts';
import { backtestPolicy } from './policy.ts';
import { runBacktest } from './backtest.ts';
import type { ScanEvent } from '../scanners/extractor.ts';

const T = 1800000000000;
const cell = { scannerId: 'scanner', symbol: 'ETHUSD', tf: '15m' };

function fixture(t: TestContext, scannerId = cell.scannerId) {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.ethScannerPaper = { minMarginUsd: 50, maxMarginUsd: 100, minLeverage: 5, maxLeverage: 50 };
  cfg.incubator.paperOnlyCells = ['1m', '3m', '5m', '15m', '30m'].map((tf) => ({ symbol: 'ETHUSD', tf }));
  cfg.scanners[scannerId] = {
    enabled: true,
    symbols: [cell.symbol],
    timeframes: [cell.tf],
    entryProtection: 'atr',
    entryLimit: { tfs: [cell.tf], atr: 1, minutes: 1 },
    exitMode: 'both',
    exit: { scriptTargets: 'ignore', trailAfterR: 0.5, staleBars: 1 },
  };
  Object.assign(cfg.paper, {
    maxLeverage: 75,
    initialEquity: 1000,
    liquidation: true,
    feeRatePct: 0.05,
    feeTaxPct: 18,
    minRiskFeeRatio: 6,
    skipScriptStops: true,
    requireQuote: true,
    useSpread: true,
    latencyMs: 0,
    breakEvenAfterTp1: true,
    maxSignalAgeSec: 60,
  });
  cfg.risk.marketGate = {
    ...cfg.risk.marketGate!,
    enabled: true,
    freshDepth: true,
    maxBookCostPct: 0.1,
  };
  let now = T,
    bid = 99.99,
    ask = 100,
    size = 100000;
  const paper = new PaperEngine(db, () => cfg, { now: () => now });
  paper.causalExits = true;
  paper.quotes = { executable: (_symbol, side) => (side === 'buy' ? ask : bid) };
  const gate = new EntryDepthGate({
    cfg: () => cfg,
    now: () => now,
    book: async () => ({
      timestamp: now * 1000,
      buy: [{ price: bid, size }],
      sell: [{ price: ask, size }],
    }),
  });
  const shadow = new PaperEngine(db, () => cfg, { book: 2, now: () => now });
  wireEntryDepth(paper, shadow, gate);
  const event: ScanEvent = {
    kind: 'entry',
    side: 'long',
    price: 100,
    sl: 99.8,
    tp: [101, 102, 103],
    label: 'long',
    message: '',
    source: 'alert',
    barTime: T - 900000,
    barIndex: 30,
  };
  const enter = (
    engine = paper,
    symbol = cell.symbol,
    market: MarketInfo = { tickSize: 0.01, contractValue: 0.01 },
  ) =>
    engine.onEntry(event, {
      ...cell,
      scannerId,
      symbol,
      scannerName: 'Scanner',
      exitMode: 'both',
      at: now,
      market,
      refPrice: 100,
      atr: 0.1,
      signalId: null,
    });
  const prepare = (symbol = cell.symbol) => gate.prepare(symbol, true, now);
  return {
    cfg,
    db,
    paper,
    shadow,
    gate,
    event,
    enter,
    prepare,
    advance: (ms: number) => {
      now += ms;
    },
    setBook: (b: number, a: number, q = 100000) => {
      bid = b;
      ask = a;
      size = q;
    },
  };
}

test('ETH Paper trades scanner levels at observed market depth and charges fees on entry and exit', async (t) => {
  const f = fixture(t);
  assert.deepEqual(validateConfig(f.cfg), []);
  await f.prepare();
  const result = f.enter();
  assert.equal(result.action, 'opened', result.reason);
  const pos = result.position!;
  assert.equal(pos.slOriginal, f.event.sl);
  assert.deepEqual(pos.tp, f.event.tp);
  assert.equal(pos.marginLeverage, 5);
  assert.equal((pos.qty * pos.entryPrice * pos.contractValue) / pos.marginLeverage, 50);
  assert.ok(pos.fees > 0);
  assert.equal(pos.policy!.paper.trailAfterR, 0);
  assert.equal(pos.policy!.paper.breakEvenAfterTp1, false);
  assert.equal(pos.policy!.paper.staleBars, 0);
  assert.equal(
    f.db.get<{ source: string }>('SELECT source FROM entry_fill_evidence WHERE position_id=?', pos.id)!
      .source,
    'depth',
  );
  assert.equal(f.db.all("SELECT id FROM decision_trace WHERE stage='fee-budget'").length, 0);
  assert.equal(f.cfg.paper.minRiskFeeRatio, 6);

  f.advance(100);
  const entryFee = pos.fees;
  f.paper.onScriptExit(cell.scannerId, cell.symbol, cell.tf, 'close', 200, T + 100, 'both', 'long');
  assert.equal(pos.status, 'open');
  f.paper.settleExits(
    cell.symbol,
    {
      receivedAt: T + 200,
      exchangeAt: T + 200,
      bids: [{ price: 100.3, size: 10000 }],
      asks: [{ price: 100.31, size: 10000 }],
    },
    T + 200,
  );
  assert.equal(pos.status, 'closed');
  assert.equal(pos.exitPrice, 100.3);
  assert.ok(pos.fees > entryFee);
});

test('ETH mode preserves depth, stop and portfolio vetoes and stays out of other books and symbols', async (t) => {
  const f = fixture(t);
  await f.prepare();
  assert.match(f.enter(f.shadow).reason!, /reserved for paper/);
  const btc = f.paper.policyForCell({ ...cell, symbol: 'BTCUSD' });
  assert.equal(btc.paper.ethScannerPaper, undefined);
  assert.equal(btc.paper.minRiskFeeRatio, 6);
  assert.equal(btc.paper.trailAfterR, 0.5);
  assert.equal(f.paper.policyForCell({ ...cell, tf: '1h' }).paper.ethScannerPaper, undefined);

  f.event.sl = undefined;
  assert.match(f.enter().reason!, /did not publish a stop/);
  f.event.sl = 100.01;
  assert.match(f.enter().reason!, /crossed or changed/);
  f.event.sl = 99.8;
  f.paper.risk = {
    gate: () => ({ reject: 're-entry cooldown', leverageMult: 1 }),
    exposureCheck: () => null,
  };
  assert.equal(f.enter().reason, 'risk re-entry cooldown');
  f.paper.risk = null;
  f.cfg.paper.maxStopLossPct = 0.03;
  assert.match(f.enter().reason!, /scanner minimum/);
  f.cfg.paper.maxStopLossPct = DEFAULT_CONFIG.paper.maxStopLossPct;
  f.advance(100);
  f.setBook(99.6, 100, 1);
  await f.prepare();
  assert.match(f.enter().reason!, /depth/);
});

test('higher allocation stays within the margin, contract and liquidation limits', async (t) => {
  const f = fixture(t);
  f.paper.cellLeverage = () => ({ leverage: 50, avgR: 1, n: 20 });
  await f.prepare();
  const d = f.enter(f.paper, cell.symbol, { tickSize: 0.01, contractValue: 0.01, maxLeverage: 25 });
  assert.equal(d.action, 'opened', d.reason);
  assert.equal(d.position!.marginLeverage, 25);
  assert.equal((d.position!.qty * d.position!.entryPrice * d.position!.contractValue) / 25, 100);
  assert.ok(d.position!.riskAmount <= 30);

  const invalid = structuredClone(f.cfg);
  invalid.execution.allowProduction = true;
  assert.ok(validateConfig(invalid).some((x) => x.includes('ethScannerPaper requires')));
  assert.throws(
    () =>
      runBacktest({
        ...cell,
        scannerName: 'Scanner',
        bars: [],
        events: [],
        contractValue: 0.01,
        tickSize: 0.01,
        ...backtestPolicy(f.cfg, cell.scannerId, cell.tf, 'account'),
      }),
    /require executable depth/,
  );
});

test('ETH contract lots round into the margin band without exceeding risk limits', async (t) => {
  const f = fixture(t);
  await f.prepare();
  const d = f.enter(f.paper, cell.symbol, { tickSize: 0.01, contractValue: 0.14675 });
  assert.equal(d.action, 'opened', d.reason);
  const pos = d.position!;
  assert.equal(pos.qty, 18);
  assert.equal(pos.marginLeverage, 5);
  const used = (pos.qty * pos.entryPrice * pos.contractValue) / pos.marginLeverage!;
  assert.ok(used >= 50 && used <= 100, String(used));
  assert.equal(pos.policy!.paper.ethScannerPaper!.wholeContractBounds, true);
});

test('an entry waiting for latency cannot use old depth or revert to fee gating at the fill', async (t) => {
  const f = fixture(t);
  f.cfg.paper.latencyMs = 100;
  await f.prepare();
  assert.equal(f.enter().action, 'pending');
  f.advance(150);
  f.paper.onBar(cell.symbol, { time: T, high: 100, low: 100, close: 100 }, T + 150);
  assert.equal(f.paper.openPositions().length, 0);
  assert.equal(f.paper.pendingEntries().length, 1);
  f.advance(50);
  await f.prepare();
  f.paper.onBar(cell.symbol, { time: T, high: 100, low: 100, close: 100 }, T + 200);
  assert.equal(f.paper.openPositions().length, 1);
  assert.ok(f.paper.openPositions()[0].fees > 0);
});

test('Willy ETH skips ATR and chop at admission and when a pending fill gets fresh depth', async (t) => {
  const scannerId = 'liquidity-trail-matrix';
  const f = fixture(t, scannerId);
  f.cfg.paper.latencyMs = 100;
  f.cfg.risk.regime = { enabled: true, minAtrPct: 0.3, minEr: 0.25, noWeekend: true, exempt: [] };
  const bars = Array.from({ length: 40 }, (_, i) => ({
    time: T - (40 - i) * 900_000,
    open: 100,
    high: 101,
    low: 99,
    close: i % 2 ? 100.8 : 99.2,
    volume: 1,
  }));
  const risk = new RiskManager({
    db: f.db,
    paper: f.paper,
    candles: { get: () => bars },
    cfgRef: () => f.cfg,
    now: () => T,
  });
  f.paper.risk = risk;
  await f.prepare();
  assert.match(f.enter().reason!, /regime: ATR/);
  const req = { ...cell, scannerId, side: 'long', price: 100, sl: 99.8, atr: 1, at: T } as const;
  assert.match(risk.gate(req).reject!, /regime: choppy/);
  f.cfg.ethScannerPaper!.skipAtrAndChop = true;
  assert.match(risk.gate(req).reject!, /regime: choppy/, 'existing policies retain their gates');
  for (const outside of [{ scannerId: 'unknown' }, { symbol: 'BTCUSD' }, { tf: '1h' }]) {
    assert.match(risk.gate({ ...req, ...outside, skipAtrAndChop: true }).reject!, /regime: choppy/);
  }
  const saturday = Date.UTC(2027, 0, 16);
  assert.match(risk.gate({ ...req, at: saturday, skipAtrAndChop: true }).reject!, /regime: weekend/);
  const result = f.enter();
  assert.equal(result.action, 'pending', result.reason);
  f.advance(200);
  await f.prepare();
  f.paper.onBar(cell.symbol, { time: T, high: 100, low: 100, close: 100 }, T + 200);
  const pos = f.paper.openPositions()[0];
  assert.ok(pos, 'the fresh, executable depth should fill the pending entry');
  assert.equal(pos.policy!.paper.ethScannerPaper!.skipAtrAndChop, true);
  assert.equal(pos.slOriginal, 99.8);
  assert.ok(pos.fees > 0);
  assert.equal(
    f.db.get<{ source: string }>('SELECT source FROM entry_fill_evidence WHERE position_id=?', pos.id)
      ?.source,
    'depth',
  );
});

test('the ETH-only profile rejects all new legacy account and shadow exposure', async (t) => {
  const f = fixture(t);
  f.cfg.runtimeProfile = 'eth-scalping';
  await f.prepare();
  assert.match(f.enter(f.paper, 'BTCUSD').reason!, /only ETH Paper entries/);
  assert.match(f.enter(f.shadow).reason!, /only ETH Paper entries/);
  assert.equal(f.enter().action, 'opened');
});

test('a Paper scanner pause survives restart, covers pending fills and leaves other cells available', async (t) => {
  const scannerId = 'liquidity-trail-matrix';
  const f = fixture(t, scannerId);
  f.cfg.runtimeProfile = 'eth-scalping';
  f.cfg.ethScannerPaper!.skipAtrAndChop = true;
  f.cfg.paper.latencyMs = 100;
  const newRisk = () =>
    new RiskManager({
      db: f.db,
      paper: f.paper,
      candles: null,
      cfgRef: () => f.cfg,
      now: () => T,
    });
  const risk = newRisk();
  f.paper.risk = risk;
  await f.prepare();
  assert.equal(f.enter().action, 'pending');
  risk.setEthScannerEntriesPaused(scannerId, cell.tf, true);
  const restored = newRisk();
  f.paper.risk = restored;
  assert.equal(restored.ethScannerEntriesPaused(scannerId, cell.tf), true);
  const req = { ...cell, scannerId, side: 'long', price: 100, sl: 99.8, at: T } as const;
  assert.match(restored.gate(req).reject!, /scanner entries paused by operator/);
  assert.doesNotMatch(restored.gate({ ...req, tf: '5m' }).reject ?? '', /paused by operator/);
  assert.doesNotMatch(restored.gate({ ...req, scannerId: 'another' }).reject ?? '', /paused by operator/);
  f.advance(200);
  await f.prepare();
  f.paper.onBar(cell.symbol, { time: T, high: 100, low: 100, close: 100 }, T + 200);
  assert.deepEqual(f.paper.openPositions(), []);
  assert.deepEqual(f.paper.pendingEntries(), []);
  restored.setEthScannerEntriesPaused(scannerId, cell.tf, false);
  assert.equal(newRisk().ethScannerEntriesPaused(scannerId, cell.tf), false);
  assert.equal(f.enter().action, 'pending');
});
