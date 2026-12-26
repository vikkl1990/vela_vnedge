import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FocusedReplay } from '../research/focusedReplay.ts';
import { readReplay } from '../research/replayArchive.ts';
import { Db } from '../db.ts';
import { DEFAULT_CONFIG, ETH_SCANNER_PAPER_FRAMES, validateConfig } from '../config.ts';
import { EntryDepthGate, wireEntryDepth } from '../risk/entryDepth.ts';
import { RiskManager } from '../risk/manager.ts';
import { PaperEngine, type MarketInfo } from './engine.ts';
import { backtestPolicy } from './policy.ts';
import { runBacktest } from './backtest.ts';
import type { ScanEvent } from '../scanners/extractor.ts';
import { evaluate } from '../research/ethAgentPolicy.ts';

const T = 1800000000000;
const cell = { scannerId: 'scanner', symbol: 'ETHUSD', tf: '15m' };

function fixture(t: TestContext, scannerId = cell.scannerId) {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.ethScannerPaper = { minMarginUsd: 50, maxMarginUsd: 100, minLeverage: 5, maxLeverage: 50 };
  cfg.incubator.paperOnlyCells = ETH_SCANNER_PAPER_FRAMES.map((tf) => ({ symbol: 'ETHUSD', tf }));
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
    signalId: number | null = null,
  ) =>
    engine.onEntry(event, {
      ...cell,
      scannerId,
      symbol,
      scannerName: 'Scanner',
      exitMode: 'both',
      at: now,
      market,
      refPrice: event.price!,
      atr: 0.1,
      signalId,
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
  assert.equal(f.paper.policyForCell({ ...cell, tf: '2h' }).paper.ethScannerPaper, undefined);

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
  for (const outside of [{ scannerId: 'unknown' }, { symbol: 'BTCUSD' }, { tf: '2h' }]) {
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

test('an unapproved agent proposal cannot change fees, stops, depth evidence, entry or exit', async (t) => {
  const outcomes = [];
  for (const agent of [false, true]) {
    const f = fixture(t);
    f.cfg.runtimeProfile = 'eth-scalping';
    f.cfg.symbols = ['ETHUSD'];
    f.cfg.execution.allowProduction = false;
    f.paper.sourceHashFor = () => '000011112222';
    const vote = evaluate(
      { scanner: cell.scannerId, tf: cell.tf, side: 'long', policy: 'fake', source: 'fake' },
      [],
      T,
    );
    vote.wait = true;
    let n = 0;
    if (agent)
      f.paper.agentEntry = () => {
        n++;
        return vote;
      };
    await f.prepare();
    const d = f.enter(f.paper, cell.symbol, undefined, 42);
    assert.equal(d.action, 'opened', d.reason);
    assert.equal(n, Number(agent));
    const p = d.position!;
    assert.equal(f.paper.considerAgentExit(p, vote, vote), false);
    assert.deepEqual(f.paper.pendingExits(), []);
    outcomes.push([
      p.qty,
      p.entryPrice,
      p.fees,
      p.policy?.id,
      p.sl,
      p.tp,
      f.db.get('SELECT price,qty,source FROM entry_fill_evidence WHERE position_id=?', p.id),
    ]);
  }
  assert.deepEqual(outcomes[0], outcomes[1]);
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
test('ETH target uses shared printed volume across single-leg positions, retries and restart', async (t) => {
  const f = fixture(t);
  f.cfg.paper.tpSplit = [0, 0, 1];
  await f.prepare();
  const a = f.enter().position!;
  assert.equal(a.policy?.paper.ethScannerPaper?.targetFillModel, 'shared-print-v1');
  const b = f.paper.onEntry(f.event, {
    ...cell,
    scannerId: 'second',
    scannerName: 'Second',
    exitMode: 'both',
    at: T,
    market: { tickSize: 0.01, contractValue: 0.01 },
    refPrice: 100,
    atr: 0.1,
    signalId: null,
  }).position!;
  assert.ok(b);
  assert.deepEqual(a.legs, [0, 0, a.qty]);
  f.advance(500);
  const qty = a.qty;
  const tick = (engine: PaperEngine, n: number, id: string, side: 'buy' | 'sell' | null = 'buy') =>
    engine.onTrade('ETHUSD', 103.01, n, T + 500, T + 500, id, side);
  tick(f.paper, 1, 'wrong-way', 'sell');
  tick(f.paper, 1, 'unknown', null);
  assert.equal(a.qtyOpen, qty);
  tick(f.paper, 1, 'tiny');
  assert.equal(a.qtyOpen, qty - 1);
  assert.equal(a.tpHit[2], false);
  assert.equal(b.qtyOpen, b.qty);
  tick(f.paper, 1, 'tiny');
  assert.equal(b.qtyOpen, b.qty);
  const after = new PaperEngine(f.db, () => f.cfg, { now: () => T + 500 });
  after.causalExits = true;
  after.onTrade('ETHUSD', 103.01, qty, T + 499, T + 500, 'older', 'buy');
  tick(after, 1, 'tiny');
  assert.equal(after.position(a.id)?.qtyOpen, qty - 1);
  assert.equal(after.position(b.id)?.qtyOpen, b.qty);
  tick(after, qty + 2, 'larger');
  assert.equal(after.position(a.id)?.qtyOpen, 0);
  assert.equal(after.position(b.id)?.qtyOpen, b.qty - 3);
  assert.deepEqual(
    f.db
      .all<any>('select available,used from paper_target_volume order by rowid')
      .map((r) => [r.available, r.used]),
    [
      [1, 1],
      [qty + 2, qty + 2],
    ],
  );
  assert.equal(
    f.db.get(
      'select count(*) n from paper_target_allocations a join orders o on a.order_id=o.id and a.position_id=o.position_id and o.qty=a.qty',
    )!.n,
    3,
  );
  assert.equal(f.db.get('select sum(qty) n from paper_target_prints')!.n, qty + 3);
});
test('ETH failed receipt link rolls back fill, print debit and events, leaving a protective exit for the remainder', async (t) => {
  const f = fixture(t);
  f.cfg.paper.tpSplit = [0, 0, 1];
  await f.prepare();
  const a = f.enter().position!;
  const n = a.qty,
    fees = a.fees;
  const events: unknown[] = [];
  f.paper.on('order', (e) => events.push(e));
  f.advance(10);
  const tick = () => f.paper.onTrade('ETHUSD', 104, 1, T + 10, T + 10, undefined, 'buy');
  f.db.db.exec(
    "CREATE TRIGGER abortReceipt BEFORE INSERT ON paper_target_allocations BEGIN SELECT RAISE(ABORT,'test receipt failure'); END",
  );
  tick();
  assert.equal(a.qtyOpen, n);
  assert.equal(a.fees, fees);
  assert.equal(events.length, 0);
  for (const table of ['paper_target_allocations', 'paper_target_volume', 'paper_target_prints'])
    assert.equal(f.db.get('select count(*) n from ' + table)!.n, 0);
  f.db.db.exec('DROP TRIGGER abortReceipt');
  tick();
  tick();
  assert.equal(a.qtyOpen, n - 1);
  assert.equal(events.length, 1);
  f.advance(10);
  f.paper.onTrade('ETHUSD', 99, n, T + 20, T + 20, 'stop', 'sell');
  assert.equal(f.paper.pendingExits()[0].qty, n - 1);
  assert.equal(a.qtyOpen, n - 1);
});

test('ETH short TP3 on one sell print credits one of 19 contracts and leaves 18 protected', async (t) => {
  // Recorded price, size and relative clocks from the 15 Dec incident.
  const f = fixture(t);
  f.cfg.paper.tpSplit = [0, 0, 1];
  Object.assign(f.event, { side: 'short', price: 1384.9, sl: 1386.3, tp: [1383.7, 1382.45, 1381.15] });
  f.setBook(1384.9, 1384.95);
  await f.prepare();
  const r = f.enter(f.paper, cell.symbol, { tickSize: 0.05, contractValue: 0.01 });
  assert.equal(r.action, 'opened', r.reason);
  const p = r.position!;
  assert.deepEqual(p.legs, [0, 0, 19]);
  assert.equal(p.entryPrice, 1384.9);
  const at = T + 308429;
  f.advance(at - T);
  f.paper.onTrade(cell.symbol, 1381, 1, at - 473, at, undefined, 'sell');
  assert.equal(p.qtyOpen, 18);
  assert.equal(p.tpHit[2], false);
  assert.equal(p.sl, 1386.3);
  assert.deepEqual(
    p.fills.map((v) => [v.qty, v.price, v.reason]),
    [
      [19, 1384.9, 'entry'],
      [1, 1381.15, 'tp3'],
    ],
  );
  assert.equal(f.db.get<any>('SELECT used FROM paper_target_volume')!.used, 1);
  f.advance(1);
  f.paper.onScriptExit(cell.scannerId, cell.symbol, cell.tf, 'tp3', 1381, at + 1, 'both', 'short');
  assert.equal(p.qtyOpen, 18);
  assert.equal(f.paper.pendingExits()[0]?.qty, 18);
  f.advance(100);
  f.paper.settleExits(
    cell.symbol,
    {
      receivedAt: at + 101,
      exchangeAt: at + 101,
      bids: [{ price: 1381.05, size: 20 }],
      asks: [{ price: 1381.1, size: 18 }],
    },
    at + 101,
  );
  assert.equal(p.status, 'closed');
  assert.equal(p.qtyOpen, 0);
  assert.deepEqual(
    p.fills.map((v) => v.qty),
    [19, 1, 18],
  );
  assert.equal(
    p.fees,
    p.fills.reduce((sum, v) => sum + v.fee, 0),
  );
  assert.equal(f.db.get<any>('SELECT sum(fee) total FROM orders WHERE position_id=?', p.id)!.total, p.fees);
});

test('sealed ETH prints reproduce split targets, receipts and fees under an independent Paper account', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'eth-target-replay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const archive = new FocusedReplay({ dir, now: () => T, freeBytes: async () => 30 * 1024 ** 3 }, true);
  const live = fixture(t),
    copy = fixture(t);
  for (const f of [live, copy]) {
    f.cfg.paper.tpSplit = [0.2, 0.3, 0.5];
    await f.prepare();
    assert.equal(f.enter().action, 'opened');
  }
  const send = (f: typeof live, tick: any, at: number) =>
    f.paper.onTrade(tick.symbol, tick.price, tick.qty, tick.timeMs, at, tick.id, tick.aggressor);
  const qty = live.paper.openPositions()[0].qty;
  for (const [i, n] of [2, qty - 2].entries()) {
    const at = T + 10 + i;
    const tick = { symbol: 'ETHUSD', price: 104, qty: n, timeMs: at - 1, id: String(i), aggressor: 'buy' };
    archive.record(tick.symbol, 'trade', tick, at, 'execution-feed');
    send(live, tick, at);
  }
  await archive.close();
  for await (const e of readReplay(dir))
    if (e.source === 'execution-feed' && e.kind === 'trade') send(copy, e.payload, e.receivedAt);
  assert.equal(live.paper.openPositions().length, 0);
  assert.equal(copy.paper.openPositions().length, 0);
  const audit = (f: typeof live) =>
    f.db.all(
      'SELECT o.id,o.reason,o.at,o.qty,o.price,o.fee,o.price_source,a.print_key,a.qty allocated FROM orders o LEFT JOIN paper_target_allocations a ON a.order_id=o.id ORDER BY o.id',
    );
  assert.equal(audit(live).length, 5);
  assert.deepEqual(audit(copy), audit(live));
  assert.equal(copy.db.get<any>('SELECT sum(used) n FROM paper_target_volume')!.n, qty);
});

test('ETH 1m skips an already filled decision after a fast exit and admits the next fresh candle', async (t) => {
  const f = fixture(t);
  f.cfg.runtimeProfile = 'eth-scalping';
  f.cfg.symbols = ['ETHUSD'];
  const tf = '1m';
  const submit = (time: number, signalId: number, label: string) => {
    const barTime = time - 60000;
    f.db.run(
      `INSERT INTO signals(id,at,bar_time,scanner_id,scanner_name,symbol,tf,kind,side,label,message,source,action)
  VALUES(?,?,?,'scanner','Scanner','ETHUSD','1m','entry','long',?,'','alert','new')`,
      signalId,
      time,
      barTime,
      label,
    );
    return f.paper.onEntry(
      { ...f.event, barTime, label },
      {
        ...cell,
        tf,
        scannerName: 'Scanner',
        exitMode: 'both',
        at: time,
        market: { tickSize: 0.01, contractValue: 0.01 },
        refPrice: 100,
        atr: 0.1,
        signalId,
      },
    );
  };
  await f.prepare();
  const d = submit(T, 7, 'first');
  assert.equal(d.action, 'opened', d.reason);
  f.db.updateSignalAction(7, 'opened', d.position!.id);
  f.advance(100);
  f.paper.onScriptExit(cell.scannerId, cell.symbol, tf, 'close', 100.3, T + 100, 'both', 'long');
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
  assert.equal(d.position!.status, 'closed');
  const receipts = f.db.all('SELECT * FROM orders');
  f.advance(200);
  const dup = submit(T, 8, 'relabeled');
  assert.equal(dup.action, 'ignored', dup.reason);
  assert.match(dup.reason!, /already filled/);
  assert.deepEqual(f.db.all('SELECT * FROM orders'), receipts);
  f.advance(59700);
  await f.prepare();
  const fresh = submit(T + 60000, 9, 'first');
  assert.equal(fresh.action, 'opened', fresh.reason);
  assert.notEqual(fresh.position!.id, d.position!.id);
});

function sharedFixture(t: TestContext) {
  const f = fixture(t);
  f.cfg.runtimeProfile = 'eth-scalping';
  f.cfg.symbols = [cell.symbol];
  f.cfg.paper.latencyMs = 100;
  const submit = (
    scannerId: string,
    side: 'long' | 'short',
    at = T,
    tf = '1m',
    engine = f.paper,
    close = T,
  ) => {
    f.cfg.scanners[scannerId] = { ...f.cfg.scanners.scanner, timeframes: [tf] };
    return engine.onEntry(
      {
        ...f.event,
        side,
        sl: side === 'long' ? 99.8 : 100.2,
        tp: side === 'long' ? [101, 102, 103] : [99, 98, 97],
        barTime: close - Number.parseInt(tf) * 60000,
      },
      {
        scannerId,
        scannerName: scannerId,
        symbol: cell.symbol,
        tf,
        exitMode: 'both',
        at,
        market: { tickSize: 0.01, contractValue: 0.01 },
        refPrice: 100,
        atr: 0.1,
        signalId: null,
      },
    );
  };
  return { ...f, submit };
}

test('ETH first funded reservation coordinates frames and survives an atomic rollback', async (t) => {
  const f = sharedFixture(t);
  await f.prepare();
  assert.throws(
    () =>
      f.paper.commitDecision(() => {
        assert.equal(f.submit('one', 'short').action, 'pending');
        throw Error('abort admission');
      }),
    /abort admission/,
  );
  assert.equal(f.paper.ethPortfolio().pendingMargin, 0);
  const a = f.submit('two', 'long');
  assert.equal(a.action, 'pending', a.reason);
  assert.match(f.submit('three', 'short', T, '30m').reason!, /conflict with reserved long/);
  assert.equal(f.submit('four', 'long', T, '5m').action, 'pending');
  const reserved = f.paper.ethPortfolio();
  assert.equal(reserved.pendingMargin, 100);
  assert.equal(reserved.pendingFees, 0.295);
  assert.equal(reserved.available, 899.705);
  f.advance(150);
  await f.prepare();
  f.paper.onBar(cell.symbol, { time: T, high: 100, low: 100, close: 100 }, T + 150);
  const held = f.paper.ethPortfolio();
  assert.equal(held.pendingMargin, 0);
  assert.equal(held.openMargin, 100);
  assert.equal(held.available, reserved.available);
  assert.equal(held.net, 500);
  f.paper.setMark(cell.symbol, 101);
  assert.equal(f.paper.ethPortfolio().available, held.available);
  f.paper.setMark(cell.symbol, 99);
  assert.equal(f.paper.ethPortfolio().available, held.available - 5);
  f.paper.setMark(cell.symbol, 100);
  assert.match(f.submit('five', 'short', T + 150, '15m').reason!, /conflict with open long/);
  assert.equal(f.paper.openPositions().length, 2);
  const restored = new PaperEngine(f.db, () => f.cfg, { now: () => T + 160 });
  restored.causalExits = true;
  restored.quotes = f.paper.quotes;
  wireEntryDepth(restored, f.shadow, f.gate);
  assert.equal(restored.ethPortfolio().openMargin, held.openMargin);
  assert.match(f.submit('six', 'short', T + 160, '3m', restored).reason!, /conflict with open long/);
});

test('ETH reserves pending opening costs without charging them or borrowing unrealized gains', async (t) => {
  const f = sharedFixture(t);
  f.cfg.paper.initialEquity = 100.2;
  await f.prepare();
  const a = f.submit('a', 'long');
  assert.equal(a.action, 'pending', a.reason);
  const b = f.submit('b', 'long');
  assert.equal(b.action, 'rejected', b.reason);
  assert.match(b.reason!, /margin/);
  assert.equal(f.paper.realizedPnl(), 0);
  assert.equal(f.db.all('SELECT id FROM orders').length, 0);
  f.advance(61000);
  f.paper.housekeeping(T + 61000);
  assert.equal(f.paper.ethPortfolio().pendingMargin, 0);
  assert.equal(f.paper.ethPortfolio().available, 100.2);
});

test('ETH waits for an exchange observation at readiness, even if an older REST response arrives later', async (t) => {
  const f = sharedFixture(t);
  let now = T,
    stamp = T;
  const gate = new EntryDepthGate({
    cfg: () => f.cfg,
    now: () => now,
    book: async () => ({
      timestamp: stamp * 1000,
      buy: [{ price: 99.99, size: 5000 }],
      sell: [{ price: 100, size: 5000 }],
    }),
  });
  wireEntryDepth(f.paper, f.shadow, gate);
  await gate.prepare('ETHUSD');
  assert.equal(f.submit('a', 'long').action, 'pending');
  const due = T + 100;
  now = T + 110;
  f.advance(110);
  stamp = due - 1;
  await f.paper.prepareEntryDepth!('ETHUSD');
  const tick = () => f.paper.onBar(cell.symbol, { time: T, high: 100, low: 100, close: 100 }, now);
  tick();
  assert.equal(f.paper.openPositions().length, 0);
  assert.equal(f.paper.pendingEntries()[0].dueAt, due);
  assert.equal(gate.counts.requests, 2);
  now += 300;
  f.advance(300);
  stamp = due;
  await f.paper.prepareEntryDepth!('ETHUSD');
  tick();
  const p = f.paper.openPositions()[0];
  assert.ok(p);
  const depth = JSON.parse(
    f.db.get<{ depth: string }>('SELECT depth FROM entry_fill_evidence WHERE position_id=?', p.id)!.depth,
  );
  assert.deepEqual(
    [depth.readyAt, depth.exchangeAt, depth.requestedAt, depth.receivedAt],
    [due, due, now, now],
  );
});

test('verified ETH terminal TP3 without a ladder requests the remainder once and waits for post-ready depth', async (t) => {
  const scannerId = 'stealthtrail-supertrend-ml-pro';
  const f = fixture(t, scannerId);
  f.cfg.runtimeProfile = 'eth-scalping';
  f.paper.sourceHashFor = () => '49238c844a5e';
  f.event.tp = [];
  await f.prepare();
  f.db.run(
    `INSERT INTO signals(id,at,bar_time,scanner_id,scanner_name,symbol,tf,kind,side,label,message,source,action)
    VALUES(55,?,?,?,'ML Pro','ETHUSD','15m','entry','long','LONG','','alert','new')`,
    T,
    T - 900000,
    scannerId,
  );
  const entry = f.paper.onEntry(f.event, {
    ...cell,
    scannerId,
    scannerName: 'ML Pro',
    exitMode: 'both',
    at: T,
    market: { tickSize: 0.01, contractValue: 0.01 },
    refPrice: 100,
    atr: 0.1,
    signalId: 55,
  });
  assert.equal(entry.action, 'opened', entry.reason);
  const p = entry.position!;
  assert.deepEqual(p.tp, []);
  f.db.updateSignalAction(55, 'opened', p.id);
  const at = T + 900100;
  f.advance(at - T);
  const trigger = (type: 'tp1' | 'tp2' | 'tp3', id = p.id, barTime = T, side?: 'long' | 'short') =>
    f.paper.onScriptExit(
      scannerId,
      cell.symbol,
      cell.tf,
      type,
      500,
      at,
      'both',
      side,
      { positionId: id, pendingIds: [] },
      { barTime, source: 'alert', label: '🎯 ' + type.toUpperCase() + ' HIT' },
    );
  trigger('tp1');
  trigger('tp2');
  trigger('tp3', p.id + 1);
  trigger('tp3', p.id, T - 900000);
  trigger('tp3', p.id, T + 900000);
  trigger('tp3', p.id, T, 'short');
  const policy = p.policy!;
  p.policy = { ...policy, sourceHash: 'different-reader' };
  trigger('tp3');
  p.policy = policy;
  f.db.run(
    `INSERT INTO signals(id,at,bar_time,scanner_id,scanner_name,symbol,tf,kind,side,label,message,source,action)
    VALUES(56,?,?,?,'ML Pro','ETHUSD','15m','entry','long','LONG','','alert','rejected')`,
    at,
    T,
    scannerId,
  );
  trigger('tp3');
  f.db.run('DELETE FROM signals WHERE id=56');
  assert.equal(f.paper.pendingExits().length, 0);
  trigger('tp3');
  trigger('tp3');
  assert.equal(f.paper.pendingExits().length, 1);
  const i = f.paper.pendingExits()[0];
  assert.equal(i.reason, 'script_tp3');
  assert.equal(i.qty, p.qtyOpen);
  const book = {
    receivedAt: at + 10,
    exchangeAt: at - 1,
    bids: [{ price: 102, size: 1 }],
    asks: [{ price: 102.01, size: 1000 }],
  };
  assert.equal(f.paper.settleExits('ETHUSD', book, at + 10), 0);
  assert.equal(p.qtyOpen, p.qty);
  assert.equal(f.paper.settleExits('ETHUSD', { ...book, exchangeAt: at }, at + 10), 1);
  assert.equal(p.qtyOpen, p.qty - 1);
  trigger('tp3');
  const restored = new PaperEngine(f.db, () => f.cfg, { now: () => at + 20 });
  restored.causalExits = true;
  assert.equal(restored.pendingExits()[0].id, i.id);
  assert.equal(
    restored.settleExits(
      'ETHUSD',
      { ...book, exchangeAt: at + 20, receivedAt: at + 20, bids: [{ price: 101, size: 10000 }] },
      at + 20,
    ),
    1,
  );
  assert.equal(restored.openPositions().length, 0);
  assert.equal(restored.pendingExits().length, 0);
  assert.equal(f.db.get('SELECT count(*) n FROM paper_exit_intents')!.n, 1);
  assert.deepEqual(
    f.db.all('SELECT price FROM paper_exit_reports ORDER BY id').map((r) => r.price),
    [102, 101],
  );
});

test('ETH reversal reserves one wallet, keeps the old margin and needs fresh depth after settlement', async (t) => {
  const f = sharedFixture(t);
  f.cfg.paper.allowReversal = true;
  f.cfg.paper.reversalMinR = 0;
  const bar = (at: number) => f.paper.onBar(cell.symbol, { time: T, high: 100, low: 100, close: 100 }, at);
  await f.prepare();
  assert.equal(f.submit('first', 'long').action, 'pending');
  f.advance(300);
  await f.prepare();
  bar(T + 300);
  const original = f.paper.openPositions()[0];
  const d = f.submit('first', 'short', T + 300);
  assert.equal(d.action, 'pending', d.reason);
  const pending = f.paper.ethPortfolio();
  assert.equal(pending.openMargin, 50);
  assert.ok(pending.pendingMargin < 1);
  assert.ok(pending.available < 950 && pending.available > 949);
  assert.match(f.submit('second', 'long', T + 300, '5m').reason!, /reserved short/);
  f.advance(300);
  await f.prepare();
  bar(T + 600);
  assert.equal(f.paper.pendingExits()[0]?.reason, 'reversal');
  assert.equal(f.paper.openPositions()[0].id, original.id);
  const reportAt = T + 750;
  f.advance(150);
  assert.equal(
    f.paper.settleExits(
      'ETHUSD',
      {
        receivedAt: reportAt,
        exchangeAt: reportAt,
        bids: [{ price: 99.99, size: 800 }],
        asks: [{ price: 100, size: 800 }],
      },
      reportAt,
    ),
    1,
  );
  assert.equal(original.status, 'closed');
  bar(reportAt);
  assert.equal(f.paper.openPositions().length, 0);
  assert.equal(f.paper.pendingEntries()[0].dueAt, T + 400);
  f.advance(300);
  await f.prepare();
  bar(T + 1050);
  const replacement = f.paper.openPositions()[0];
  assert.equal(replacement.side, 'short');
  const depth = JSON.parse(
    f.db.get<{ depth: string }>('SELECT depth FROM entry_fill_evidence WHERE position_id=?', replacement.id)!
      .depth,
  );
  assert.equal(depth.readyAt, reportAt);
  assert.ok(depth.exchangeAt >= reportAt);
  assert.equal(f.paper.pendingEntries().length, 0);
});

test('ETH keeps an explicit flip exit working when a different frame blocks the replacement', async (t) => {
  const f = sharedFixture(t);
  f.cfg.paper.allowReversal = true;
  f.cfg.paper.reversalMinR = 0;
  await f.prepare();
  assert.equal(f.submit('squeeze', 'long', T, '5m').action, 'pending');
  assert.equal(f.submit('matrix', 'long').action, 'pending');
  f.advance(300);
  await f.prepare();
  f.paper.onBar(cell.symbol, { time: T, high: 100, low: 100, close: 100 }, T + 300);
  const first = f.paper.findOpen('matrix', cell.symbol, '1m')!;
  const other = f.paper.findOpen('squeeze', cell.symbol, '5m')!;
  assert.equal(f.paper.ethPortfolio().openMargin, 100);
  // A contrary entry alone must never request an exit.
  assert.match(f.submit('matrix', 'short', T + 300).reason!, /position kept: ETH portfolio conflict/);
  assert.equal(f.paper.pendingExits().length, 0);
  f.advance(20);
  f.paper.onScriptExit('matrix', cell.symbol, '1m', 'flip', 101, T + 320, 'both', 'long');
  const before = f.paper.pendingExits();
  assert.equal(before.length, 1);
  assert.equal(before[0].reason, 'script_flip');
  const denied = f.submit('matrix', 'short', T + 320);
  assert.equal(denied.action, 'rejected');
  assert.match(denied.reason!, /independent close retained: ETH portfolio conflict/);
  assert.deepEqual(f.paper.pendingExits(), before);
  assert.equal(f.paper.pendingEntries().length, 0);
  assert.equal(f.paper.ethPortfolio().openMargin, 100);
  const settle = (at: number, size: number) =>
    f.paper.settleExits(
      cell.symbol,
      {
        exchangeAt: at,
        receivedAt: at,
        bids: [{ price: 100.2, size }],
        asks: [{ price: 100.3, size }],
      },
      at,
    );
  assert.equal(settle(T + 419, 1000), 0);
  assert.equal(settle(T + 430, 70), 1);
  assert.equal(first.qtyOpen, first.qty - 70);
  f.advance(110);
  assert.match(f.submit('matrix', 'short', T + 430).reason!, /independent close retained/);
  assert.equal(settle(T + 550, 1000), 1);
  assert.equal(first.status, 'closed');
  assert.equal(first.exitReason, 'script_flip');
  assert.equal(other.status, 'open');
  assert.equal(f.paper.pendingEntries().length, 0);
  assert.equal(f.paper.pendingExits().length, 0);
  assert.equal(f.paper.ethPortfolio().openMargin, 50);
  assert.equal(f.paper.openPositions().length, 1);
});

async function pairedAlert(t: TestContext, tf = '1m') {
  const f = sharedFixture(t);
  const span = Number.parseInt(tf) * 60_000;
  const bar = (at: number) => f.paper.onBar(cell.symbol, { time: at, high: 100, low: 100, close: 100 }, at);
  await f.prepare();
  assert.equal(f.submit('scanner', 'long', T, tf).action, 'pending');
  f.advance(300);
  await f.prepare();
  bar(T + 300);
  const p = f.paper.openPositions()[0];
  const at = T + 2 * span + 500;
  f.advance(at - T - 300);
  await f.prepare();
  const barTime = at - span - 500;
  const next = (sl: number | undefined = 99.8) =>
    f.paper.onEntry(
      { ...f.event, barTime, sl },
      {
        ...cell,
        scannerName: 'Scanner',
        tf,
        at,
        exitMode: 'both',
        market: { tickSize: 0.01, contractValue: 0.01 },
        refPrice: 100,
        atr: 0.1,
        signalId: 12,
      },
    );
  f.db.run(
    `INSERT INTO signals(id,at,bar_time,scanner_id,scanner_name,symbol,tf,kind,side,label,message,source,action)
     VALUES(12,?,?,'scanner','Scanner','ETHUSD',?,'entry','long','long','','alert','received:awaiting decision')`,
    at,
    barTime,
    tf,
  );
  assert.equal(next().action, 'ignored');
  f.paper.onScriptExit('scanner', cell.symbol, tf, 'sl', 99.8, at, 'both', 'long');
  assert.equal(f.paper.pendingExits().length, 1);
  assert.equal(next().action, 'ignored');
  f.db.run(
    `INSERT INTO signals(id,at,bar_time,scanner_id,scanner_name,symbol,tf,kind,side,label,message,source,action,position_id)
     VALUES(11,?,?,'scanner','Scanner','ETHUSD',?,'exit',NULL,'sl','','alert','exit-requested',?)`,
    at,
    barTime,
    tf,
    p.id,
  );
  const settle = (time: number, size: number) =>
    f.paper.settleExits(
      cell.symbol,
      {
        receivedAt: time,
        exchangeAt: time,
        bids: [{ price: 99.99, size }],
        asks: [{ price: 100, size }],
      },
      time,
    );
  return { ...f, bar, next, at, p, settle };
}

for (const tf of ['1m', '3m', '5m', '15m', '30m']) {
  test('ETH ' + tf + ' same-side alert waits for full settlement and new depth', async (t) => {
    const f = await pairedAlert(t, tf);
    const { at, p } = f;
    assert.equal(f.next(101).action, 'rejected');
    assert.equal(f.paper.pendingEntries().length, 0);
    assert.throws(
      () =>
        f.paper.commitDecision(() => {
          assert.equal(f.next().action, 'pending');
          throw Error('abort paired alert');
        }),
      /abort paired alert/,
    );
    assert.equal(f.paper.pendingEntries().length, 0);
    assert.equal(f.paper.pendingExits().length, 1);
    const d = f.next();
    assert.equal(d.action, 'pending', d.reason);
    assert.match(f.next().reason!, /already pending/);
    assert.equal(f.paper.ethPortfolio().openMargin, 50);
    assert.equal(f.paper.pendingEntries().length, 1);
    f.advance(300);
    await f.prepare();
    assert.equal(f.settle(at + 300, 50), 1);
    f.bar(at + 300);
    assert.equal(f.paper.openPositions()[0].id, p.id);
    assert.equal(f.paper.openPositions()[0].qtyOpen, p.qty - 50);
    assert.equal(f.paper.pendingEntries().length, 1);
    assert.match(f.submit('other', 'short', at + 300, '1m', f.paper, at - 500).reason!, /conflict/);
    f.advance(200);
    assert.equal(f.settle(at + 500, 1000), 1);
    f.bar(at + 500);
    assert.equal(f.paper.openPositions().length, 0);
    assert.equal(f.paper.pendingEntries().length, 1);
    f.advance(300);
    await f.prepare();
    f.bar(at + 800);
    assert.equal(f.paper.pendingEntries().length, 0);
    assert.equal(f.paper.openPositions().length, 1);
    const entry = f.paper.openPositions()[0];
    assert.equal(entry.id, d.pendingId);
    assert.equal(entry.side, 'long');
    assert.equal(entry.signalId, 12);
    assert.equal(entry.tf, tf);
    const depth = JSON.parse(
      f.db.get<{ depth: string }>('SELECT depth FROM entry_fill_evidence WHERE position_id=?', entry.id)!
        .depth,
    );
    assert.equal(depth.readyAt, at + 500);
    assert.ok(depth.exchangeAt > at + 500);
  });
}

for (const path of ['bar', 'housekeeping']) {
  test('ETH expires a paired entry without disturbing the old stop via ' + path, async (t) => {
    const f = await pairedAlert(t);
    f.cfg.paper.maxSignalAgeSec = 10;
    assert.equal(f.next().action, 'pending');
    f.advance(9500);
    await f.prepare();
    if (path === 'bar') f.bar(f.at + 9500);
    else f.paper.housekeeping(f.at + 9500);
    assert.equal(f.paper.pendingEntries().length, 0);
    assert.equal(f.paper.openPositions()[0].id, f.p.id);
    assert.equal(f.paper.pendingExits().length, 1);
    assert.equal(f.paper.ethPortfolio().openMargin, 50);
  });
}

function independentFixture(t: TestContext) {
  const f = sharedFixture(t);
  f.cfg.ethScannerPaper!.independentSides = true;
  f.cfg.paper.allowReversal = true;
  f.cfg.paper.reversalMinR = 0;
  const tick = async (ms = 300) => {
    f.advance(ms);
    await f.prepare();
    f.paper.onBar(cell.symbol, { time: T, high: 100, low: 99.99, close: 100 }, T + ms);
  };
  return { ...f, tick };
}

test('independent ETH Paper reserves both sides on all five frames with no netting or duplicate slots', async (t) => {
  const f = independentFixture(t);
  await f.prepare();
  for (const tf of ['1m', '3m', '5m', '15m', '30m']) {
    for (const side of ['long', 'short'] as const) {
      const d = f.submit('one', side, T, tf);
      assert.equal(d.action, 'pending', d.reason);
      assert.match(f.submit('one', side, T, tf).reason!, /already pending/);
    }
  }
  assert.equal(f.paper.pendingEntries().length, 10);
  assert.ok(f.paper.pendingEntries().every((p) => p.replacingId === undefined));
  assert.ok(f.paper.ethPortfolio().pendingMargin >= 500);
  assert.ok(f.paper.ethPortfolio().available < 500);
  assert.equal(f.paper.ethPortfolio().gross, 0);
  assert.equal(f.paper.pendingExits().length, 0);
  await f.tick();
  const ps = f.paper.openPositions();
  assert.equal(ps.length, 10);
  assert.ok(
    ps.every((p) => p.policy?.paper.ethScannerPaper?.independentSides && p.fees > 0 && (p.sl ?? 0) > 0),
  );
  assert.equal(f.db.get<{ n: number }>('SELECT count(*) n FROM entry_fill_evidence')!.n, 10);
  const a = f.paper.ethPortfolio();
  assert.equal(a.independentSides, true);
  assert.equal(a.pendingMargin, 0);
  assert.ok(a.openMargin >= 500 && a.gross >= 2500);
  assert.equal(a.gross, a.long + a.short);
  assert.equal(a.net, a.long - a.short);
  assert.ok(Math.abs(a.net) < 10);
  assert.equal(f.paper.pendingExits().length, 0);
  const restored = new PaperEngine(f.db, () => f.cfg, { now: () => T + 310 });
  restored.causalExits = true;
  restored.quotes = f.paper.quotes;
  wireEntryDepth(restored, f.shadow, f.gate);
  assert.equal(restored.ethPortfolio().openMargin, a.openMargin);
  for (const p of ps) {
    assert.equal(restored.findOpen(p.scannerId, p.symbol, p.tf, p.side)?.id, p.id);
    assert.match(f.submit('one', p.side, T + 310, p.tf, restored).reason!, /already in position/);
  }
  assert.equal(f.submit('two', 'short', T + 310, '1m', restored).action, 'pending');
  assert.equal(f.submit('three', 'long', T + 310, '1m', restored).action, 'pending');
  assert.equal(restored.pendingExits().length, 0);
});

test('independent ETH assigns side-free exits to the prior journaled setup and never the surviving leg', async (t) => {
  const f = independentFixture(t);
  await f.prepare();
  const long = f.submit('one', 'long');
  const short = f.submit('one', 'short');
  await f.tick();
  const j = (side: 'long' | 'short', id: number, signal: number, bar: number) => {
    f.db.run(
      `INSERT INTO signals(id,at,bar_time,scanner_id,scanner_name,symbol,tf,kind,side,label,message,source,action,position_id)
  VALUES(?,?,?,'one','one','ETHUSD','1m','entry',?,'entry','','alert','opened',?)`,
      signal,
      bar + 60000,
      bar,
      side,
      id,
    );
    f.db.run('UPDATE positions SET signal_id=? WHERE id=?', signal, id);
    f.paper.findOpen('one', 'ETHUSD', '1m', side)!.signalId = signal;
  };
  const exit = { barTime: T + 60000, label: 'SL HIT', source: 'alert' as const };
  const hit = (id: number, side?: 'short' | 'long') =>
    f.paper.onScriptExit(
      'one',
      'ETHUSD',
      '1m',
      'sl',
      100,
      T + 120005,
      'both',
      side,
      { positionId: id, pendingIds: [] },
      exit,
    );
  assert.equal(hit(long.pendingId!), undefined);
  j('long', long.pendingId!, 1, T - 120000);
  j('short', short.pendingId!, 2, T - 60000);
  assert.equal(hit(long.pendingId!), undefined);
  assert.equal(hit(short.pendingId!, 'long'), undefined);
  assert.equal(f.paper.pendingExits().length, 0);
  assert.equal(hit(short.pendingId!)?.id, short.pendingId);
  assert.equal(f.paper.pendingExits().length, 1);
  const at = T + 120305;
  f.advance(120005);
  assert.equal(
    f.paper.settleExits(
      'ETHUSD',
      {
        exchangeAt: at,
        receivedAt: at,
        bids: [{ price: 99.99, size: 1000 }],
        asks: [{ price: 100, size: 1000 }],
      },
      at,
    ),
    1,
  );
  assert.equal(f.paper.openPositions().length, 1);
  assert.equal(f.paper.openPositions()[0].id, long.pendingId);
  assert.equal(hit(long.pendingId!), undefined);
  assert.equal(f.paper.pendingExits().length, 0);
  assert.equal(
    f.paper.onScriptExit('one', 'ETHUSD', '1m', 'flip', 100, at, 'both', 'long')?.id,
    long.pendingId,
  );
  assert.equal(f.paper.pendingExits().length, 1);
});

test('independent ETH Paper preserves shared cash, risk budgets, rollback and policy checks at fill', async (t) => {
  const f = independentFixture(t);
  f.cfg.paper.initialEquity = 100.2;
  await f.prepare();
  assert.equal(f.submit('one', 'long').action, 'pending');
  assert.match(f.submit('one', 'short').reason!, /margin/);
  assert.equal(f.paper.pendingEntries().length, 1);
  f.cfg.paper.initialEquity = 1000;
  f.cfg.paper.maxOpenPositions = 1;
  assert.match(f.submit('one', 'short').reason!, /max open positions/);
  f.cfg.paper.maxOpenPositions = 0;
  assert.throws(
    () =>
      f.paper.commitDecision(() => {
        assert.equal(f.submit('one', 'short').action, 'pending');
        throw Error('rollback second side');
      }),
    /rollback second side/,
  );
  assert.equal(f.paper.pendingEntries().length, 1);
  assert.equal(f.paper.ethPortfolio().pendingMargin, 50);
  f.cfg.ethScannerPaper!.independentSides = false;
  await f.tick();
  assert.equal(f.paper.openPositions().length, 0);
  assert.equal(f.paper.pendingEntries().length, 0);
  assert.equal(f.paper.ethPortfolio().openMargin, 0);
  assert.equal(f.paper.ethPortfolio().pendingMargin, 0);
});

test('independent ETH Paper keeps the original one-way position and its policy through activation', async (t) => {
  const f = sharedFixture(t);
  await f.prepare();
  assert.equal(f.submit('one', 'long').action, 'pending');
  f.advance(300);
  await f.prepare();
  f.paper.onBar('ETHUSD', { time: T, high: 100, low: 100, close: 100 }, T + 300);
  const held = f.paper.openPositions()[0];
  const policy = held.policy?.id;
  assert.match(f.submit('two', 'short', T + 300).reason!, /conflict/);
  f.cfg.ethScannerPaper!.independentSides = true;
  const d = f.submit('one', 'short', T + 300);
  assert.equal(d.action, 'pending', d.reason);
  f.advance(300);
  await f.prepare();
  f.paper.onBar('ETHUSD', { time: T, high: 100, low: 100, close: 100 }, T + 600);
  assert.equal(f.paper.findOpen('one', 'ETHUSD', '1m', 'long')?.id, held.id);
  assert.equal(held.policy?.id, policy);
  assert.equal(held.policy?.paper.ethScannerPaper?.independentSides, undefined);
  const short = f.paper.findOpen('one', 'ETHUSD', '1m', 'short')!;
  assert.equal(short.id, d.pendingId);
  assert.notEqual(short.policy?.id, policy);
  assert.equal(f.paper.pendingExits().length, 0);
  assert.equal(
    f.paper.onScriptExit('one', 'ETHUSD', '1m', 'flip', 100, T + 605, 'both', 'short')?.id,
    d.pendingId,
  );
  assert.equal(f.paper.pendingExits().length, 1);
  assert.equal(held.status, 'open');
});

test('independent slots cannot outvote scanner caps, an operator pause or a production lock', async (t) => {
  const f = independentFixture(t);
  f.cfg.risk.enabled = true;
  f.cfg.risk.perScannerMaxPositions = 1;
  f.cfg.ethScannerPaper!.skipAtrAndChop = true;
  const risk = new RiskManager({
    db: f.db,
    paper: f.paper,
    candles: null,
    cfgRef: () => f.cfg,
    now: () => T,
  });
  f.paper.risk = risk;
  await f.prepare();
  assert.equal(f.submit('liquidity-trail-matrix', 'long').action, 'pending');
  assert.match(f.submit('liquidity-trail-matrix', 'short', T, '5m').reason!, /position budget/);
  assert.equal(f.submit('phantom-trend-cloud', 'short', T, '5m').action, 'pending');
  risk.setEthScannerEntriesPaused('phantom-trend-cloud', '5m', true);
  await f.tick();
  assert.equal(f.paper.openPositions().length, 1);
  assert.equal(f.paper.openPositions()[0].scannerId, 'liquidity-trail-matrix');
  assert.equal(f.paper.pendingEntries().length, 0);
  f.cfg.execution.allowProduction = true;
  assert.match(f.submit('three', 'short', T + 300).reason!, /policy changed or unavailable/);
  f.cfg.execution.allowProduction = false;
  f.cfg.runtimeProfile = undefined;
  assert.ok(validateConfig(f.cfg).some((x) => x.includes('independentSides')));
  assert.match(f.submit('three', 'short', T + 300).reason!, /policy changed or unavailable/);
});

test('independent ETH cancels a new leg with no executable depth and preserves opposite exposure', async (t) => {
  const f = independentFixture(t);
  await f.prepare();
  assert.equal(f.submit('one', 'long').action, 'pending');
  await f.tick();
  const first = f.paper.openPositions()[0];
  assert.equal(f.submit('one', 'short', T + 300).action, 'pending');
  f.advance(400);
  f.setBook(99.99, 100, 1);
  await f.prepare();
  f.paper.onBar('ETHUSD', { time: T, high: 100, low: 99.99, close: 100 }, T + 700);
  assert.equal(f.paper.openPositions().length, 1);
  assert.equal(f.paper.pendingExits().length, 0);
  assert.equal(f.paper.openPositions()[0].id, first.id);
  assert.equal(f.db.all('SELECT * FROM entry_fill_evidence').length, 1);
  f.advance(61000);
  f.paper.housekeeping(T + 61700);
  assert.equal(f.paper.pendingEntries().length, 0);
  assert.equal(f.paper.ethPortfolio().openMargin, 50);
});

test('one-sided ETH Paper preserves one whole opposite ticket, including pending reservations and fees', async (t) => {
  for (const side of ['short', 'long'] as const) {
    const f = independentFixture(t);
    f.cfg.ethScannerPaper!.reserveOpposite = true;
    f.cfg.paper.initialEquity = 101;
    const other = side === 'short' ? 'long' : 'short';
    await f.prepare();
    assert.equal(f.submit('one', side).action, 'pending');
    assert.match(f.submit('two', side).reason!, new RegExp('margin reserved for first ' + other));
    assert.equal(f.paper.pendingEntries().length, 1);
    assert.equal(f.submit('two', other).action, 'pending');
    await f.tick();
    const positions = f.paper.openPositions();
    assert.equal(positions.length, 2);
    assert.equal(new Set(positions.map((p) => p.side)).size, 2);
    assert.ok(f.paper.ethPortfolio().available >= 0);
    assert.ok(positions.every((p) => p.fees > 0 && p.policy?.paper.ethScannerPaper?.reserveOpposite));
    assert.match(f.submit('three', other, T + 310).reason!, /margin/);
    assert.equal(f.paper.pendingExits().length, 0);
  }
});
test('opposite headroom is reversible and never turns scarce cash into collateral', async (t) => {
  const f = independentFixture(t);
  f.cfg.ethScannerPaper!.reserveOpposite = true;
  f.cfg.paper.initialEquity = 150.25;
  await f.prepare();
  assert.equal(f.submit('one', 'short').action, 'pending');
  assert.match(f.submit('two', 'short').reason!, /margin reserved/);
  assert.throws(
    () =>
      f.paper.commitDecision(() => {
        assert.equal(f.submit('other', 'long').action, 'pending');
        throw Error('abort');
      }),
    /abort/,
  );
  assert.equal(f.paper.pendingEntries().length, 1);
  await f.tick();
  assert.equal(f.paper.openPositions().length, 1);
  assert.match(f.submit('two', 'short', T + 310).reason!, /margin reserved/);
  assert.equal(f.submit('other', 'long', T + 310).action, 'pending');
  await f.tick(640);
  assert.equal(f.paper.openPositions().length, 2);
  assert.ok(f.paper.ethPortfolio().available < 50);
});

test('frame lanes stop one timeframe taking the whole ETH wallet, name the lane and survive restart', async (t) => {
  const f = independentFixture(t);
  assert.equal(f.paper.ethPortfolio().frames, undefined, 'lanes are off unless configured');
  f.cfg.ethScannerPaper!.frameLanes = true;
  assert.ok(!validateConfig(f.cfg).some((e) => /frameLanes/.test(e)));
  await f.prepare();
  // Decision 367: a frame takes a share only when a scanner is assigned to it. One assigned frame is the whole wallet.
  assert.deepEqual(Object.keys(f.paper.ethPortfolio().frames!), ['15m']);
  assert.equal(f.paper.ethPortfolio().frames!['15m'].cap, 1000);
  f.cfg.scanners.lanes = {
    enabled: true,
    symbols: null,
    timeframes: null,
    exitMode: 'both',
    pairs: ['1m', '3m', '5m', '15m', '30m'].map((tf) => ({ symbol: 'ETHUSD', tf })),
  };
  assert.equal(Object.keys(f.paper.ethPortfolio().frames!).length, 5);
  // A 1,000 USD wallet over five assigned frames is 200 USD each; a minimum ticket is 50 USD plus its fee.
  assert.equal(f.paper.ethPortfolio().frames!['1m'].cap, 200);
  const taken: string[] = [];
  let refusal = '';
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) {
    const d = f.submit(id, 'long', T, '1m');
    if (d.action !== 'pending') {
      refusal = d.reason ?? '';
      break;
    }
    taken.push(id);
  }
  assert.equal(taken.length, 3, refusal);
  assert.match(refusal, /^1m margin lane is full \(1\d\d\.\d\d of its 200\.00 USD share committed\)$/);
  const lanes = f.paper.ethPortfolio().frames!;
  assert.ok(lanes['1m'].committed > 150 && lanes['1m'].available < 50);
  assert.equal(lanes['3m'].committed, 0);
  // The wallet itself still has room: every other frame keeps executing.
  assert.ok(f.paper.ethPortfolio().available > 800);
  for (const tf of ['3m', '5m', '15m', '30m']) assert.equal(f.submit('a', 'long', T, tf).action, 'pending');
  await f.tick();
  assert.equal(f.paper.openPositions().length, 7);
  assert.match(f.submit('g', 'short', T + 300, '1m').reason!, /1m margin lane is full/);
  const restored = new PaperEngine(f.db, () => f.cfg, { now: () => T + 310 });
  assert.deepEqual(restored.ethPortfolio().frames, f.paper.ethPortfolio().frames);
  // Without lanes the same order is admitted, as before this option existed.
  f.cfg.ethScannerPaper!.frameLanes = false;
  assert.equal(f.submit('g', 'short', T + 300, '1m').action, 'pending');
});

test('frame lanes are an ETH scalping Paper option only', (t) => {
  const f = fixture(t);
  f.cfg.ethScannerPaper!.frameLanes = true;
  assert.ok(
    validateConfig(f.cfg).includes('ethScannerPaper.frameLanes requires the ETH scalping Paper profile'),
  );
  f.cfg.ethScannerPaper!.frameLanes = false;
  assert.ok(!validateConfig(f.cfg).some((e) => /frameLanes/.test(e)));
});

test('decision 366: named frames rest a post-only limit that only a trade through its price can fill, whole, as a maker', async (t) => {
  const f = fixture(t);
  f.cfg.ethScannerPaper!.limitEntry = { frames: ['15m'], waitMs: 30_000 };
  let now = T;
  const step = async (ms: number) => {
    f.advance(ms);
    now += ms;
    await f.prepare();
  };
  const print = (price: number, id: string, qty = 5) =>
    f.paper.onTrade('ETHUSD', price, qty, now, now, id, 'sell');
  await f.prepare();
  const placed = f.enter();
  assert.equal(placed.action, 'pending', placed.reason);
  assert.match(placed.reason ?? '', /post-only limit at 99\.99, cancelled unfilled after 30 s/);
  assert.equal(f.paper.openPositions().length, 0);
  // The order is counted against the wallet while it rests.
  const resting = f.paper.ethPortfolio();
  assert.ok(resting.pendingMargin >= 50 && resting.available < resting.wallet);

  // A print at the limit proves nothing about the queue; a second identical signal cannot stack an order.
  await step(1000);
  print(99.99, 'touch');
  assert.equal(f.paper.openPositions().length, 0);
  assert.match(f.enter().reason ?? '', /pending/);

  // A print through it fills the whole order at its own price, as a maker.
  await step(1000);
  print(99.98, 'through', 1);
  const [pos] = f.paper.openPositions();
  assert.ok(pos, 'filled');
  assert.equal(pos.entryPrice, 99.99);
  assert.equal(pos.slOriginal, f.event.sl);
  assert.deepEqual(pos.tp, f.event.tp);
  // Whole contracts at the limit price: the smallest ticket at or above the $50 minimum.
  const margin = (pos.qty * pos.entryPrice * pos.contractValue) / pos.marginLeverage!;
  assert.ok(margin >= 50 && margin < 50 + (99.99 * pos.contractValue) / pos.marginLeverage!, String(margin));
  const makerFee = (99.99 * pos.qty * pos.contractValue * 0.02 * 1.18) / 100;
  assert.ok(Math.abs(pos.fees - makerFee) < 1e-9, `maker fee ${pos.fees} vs ${makerFee}`);
  const evidence = f.db.get<{ role: string; source: string }>(
    'SELECT role,source FROM entry_fill_evidence WHERE position_id=?',
    pos.id,
  );
  assert.equal(evidence?.role, 'maker');
});

test('decision 366: an unfilled limit is cancelled after its wait, and other frames still enter at market', async (t) => {
  const f = fixture(t);
  f.cfg.ethScannerPaper!.limitEntry = { frames: ['30m'], waitMs: 30_000 };
  await f.prepare();
  // 15m is not named: the market entry at observed depth is unchanged.
  const market = f.enter();
  assert.equal(market.action, 'opened', market.reason);
  assert.equal(market.position!.entryPrice, 100);

  const g = fixture(t);
  g.cfg.ethScannerPaper!.limitEntry = { frames: ['15m'], waitMs: 30_000 };
  await g.prepare();
  assert.equal(g.enter().action, 'pending');
  // Price walks away; nothing trades through 99.99.
  g.advance(10_000);
  await g.prepare();
  g.paper.onTrade('ETHUSD', 100.2, 5, T + 10_000, T + 10_000, 'away', 'buy');
  assert.equal(g.paper.openPositions().length, 0);
  g.advance(21_000);
  g.paper.housekeeping();
  assert.equal(g.paper.openPositions().length, 0);
  assert.equal(g.db.get<{ n: number }>("SELECT count(*) n FROM positions WHERE status='pending'")!.n, 0);
  assert.equal(g.paper.ethPortfolio().pendingMargin, 0);
  // A late print through the old price cannot revive it.
  g.paper.onTrade('ETHUSD', 99.9, 5, T + 31_500, T + 31_500, 'late', 'sell');
  assert.equal(g.paper.openPositions().length, 0);
});

test('decision 366: limit frames must be ETH Paper frames with a wait no longer than one candle', () => {
  const base = () => {
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.runtimeProfile = 'eth-scalping';
    cfg.ethScannerPaper = { minMarginUsd: 50, maxMarginUsd: 100, minLeverage: 5, maxLeverage: 50 };
    return cfg;
  };
  const errors = (limitEntry: unknown) => {
    const cfg = base();
    (cfg.ethScannerPaper as any).limitEntry = limitEntry;
    return validateConfig(cfg).filter((e) => e.includes('limitEntry'));
  };
  assert.deepEqual(errors({ frames: ['15m', '30m'], waitMs: 30_000 }), []);
  for (const bad of [
    { frames: [], waitMs: 30_000 },
    { frames: ['2h'], waitMs: 30_000 },
    { frames: ['15m', '15m'], waitMs: 30_000 },
    { frames: ['1m'], waitMs: 61_000 },
    { frames: ['15m'], waitMs: 500 },
    { frames: ['15m'] },
  ])
    assert.equal(errors(bad).length, 1, JSON.stringify(bad));
  const other = structuredClone(DEFAULT_CONFIG);
  other.ethScannerPaper = {
    minMarginUsd: 50,
    maxMarginUsd: 100,
    minLeverage: 5,
    maxLeverage: 50,
    limitEntry: { frames: ['15m'], waitMs: 30_000 },
  };
  assert.equal(validateConfig(other).filter((e) => e.includes('limitEntry')).length, 1);
});

function reversionMinutes(close: number) {
  return [241, 31].map((n) => ({
    time: T - n * 60_000,
    close,
    open: close,
    high: close,
    low: close,
    volume: 10,
  }));
}

test('ETH reversion observation records the executable side without changing admissions', async (t) => {
  const f = independentFixture(t);
  f.paper.alignmentBars = (symbol, tf) => {
    assert.equal(symbol, 'ETHUSD');
    assert.equal(tf, '1m');
    return reversionMinutes(99.995);
  };
  await f.prepare();
  assert.equal(f.submit('one', 'long').action, 'pending');
  assert.equal(f.submit('one', 'short').action, 'pending');
  const rows = f.db.all<{ snapshot: string }>(
    "SELECT snapshot FROM decision_trace WHERE stage='pending' ORDER BY id",
  );
  const evidence = rows.map((r) => JSON.parse(r.snapshot).ethReversion);
  assert.deepEqual(
    evidence.map((x) => [x.mode, x.verdict, x.price]),
    [
      ['observe', 'skip', 100],
      ['observe', 'skip', 99.99],
    ],
  );
  await f.tick();
  assert.equal(f.paper.openPositions().length, 2);
});

test('enforced ETH reversion rejects before reservation, freezes the comparison and preserves scanner exits', async (t) => {
  const f = independentFixture(t);
  f.cfg.ethScannerPaper!.reversion30m4h = 'enforce';
  await f.prepare();
  assert.match(f.submit('one', 'long').reason!, /exact closes/);
  f.paper.alignmentBars = () => reversionMinutes(101);
  assert.match(f.submit('one', 'short').reason!, /move against/);
  assert.equal(f.paper.ethPortfolio().pendingMargin, 0);
  assert.equal(f.submit('one', 'long').action, 'pending');
  f.paper.alignmentBars = () => reversionMinutes(98);
  await f.tick();
  const [pos] = f.paper.openPositions();
  assert.equal(pos.policy?.paper.ethScannerPaper?.reversion30m4h, 'enforce');
  assert.equal(pos.slOriginal, 99.8);
  assert.deepEqual(pos.tp, [101, 102, 103]);
  assert.equal(f.submit('one', 'short', T + 300).action, 'pending');
  f.cfg.ethScannerPaper!.reversion30m4h = 'observe';
  f.advance(300);
  await f.prepare();
  f.paper.onBar(cell.symbol, { time: T, high: 100, low: 99.99, close: 100 }, T + 600);
  assert.equal(f.paper.pendingEntries().length, 0);
  assert.equal(f.paper.openPositions().length, 1);
  assert.equal(f.paper.openPositions()[0].id, pos.id);
});

test('reversion requires the dedicated ETH Paper profile and a known mode', (t) => {
  const f = fixture(t);
  f.cfg.ethScannerPaper!.reversion30m4h = 'enforce';
  const invalid = () => validateConfig(f.cfg).some((e) => e.includes('reversion30m4h'));
  assert.ok(invalid());
  f.cfg.runtimeProfile = 'eth-scalping';
  assert.equal(invalid(), false);
  Object.assign(f.cfg.ethScannerPaper!, { reversion30m4h: 'yes' });
  assert.ok(invalid());
});

test('ETH reversion cannot override a portfolio veto or admit an unscreened pending order after a policy change', async (t) => {
  const f = independentFixture(t);
  await f.prepare();
  assert.equal(f.submit('one', 'long').action, 'pending');
  f.cfg.ethScannerPaper!.reversion30m4h = 'enforce';
  f.paper.alignmentBars = () => reversionMinutes(101);
  await f.tick();
  assert.equal(f.paper.openPositions().length, 0);
  assert.equal(f.paper.ethPortfolio().pendingMargin, 0);
  f.paper.risk = {
    gate: () => ({ reject: 'portfolio veto', leverageMult: 1 }),
    exposureCheck: () => null,
  };
  assert.match(f.submit('two', 'long', T + 300).reason!, /portfolio veto/);
  assert.equal(f.paper.pendingEntries().length, 0);
});

test('ETH reversion classifies the executable ask before reserving a post-only limit', async (t) => {
  const f = independentFixture(t);
  f.cfg.ethScannerPaper!.limitEntry = { frames: ['15m'], waitMs: 30_000 };
  f.cfg.ethScannerPaper!.reversion30m4h = 'enforce';
  await f.prepare();
  // The passive bid qualifies, but the executable ask does not.
  f.paper.alignmentBars = () => reversionMinutes(99.995);
  assert.match(f.submit('one', 'long', T, '15m').reason!, /move against/);
  assert.equal(f.paper.ethPortfolio().pendingMargin, 0);
  f.paper.alignmentBars = () => reversionMinutes(101);
  const admitted = f.submit('one', 'long', T, '15m');
  assert.equal(admitted.action, 'pending', admitted.reason);
  assert.match(admitted.reason!, /post-only limit/);
});
