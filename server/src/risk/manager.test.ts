/** Phase 3 portfolio risk layer: kill switches, caps, cooldown, drawdown scaling, regime filter, correlation cap. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { DEFAULT_CONFIG, type AppConfig, type RiskConfig } from '../config.ts';
import { PaperEngine } from '../paper/engine.ts';
import { RiskManager, utcDayStart, utcWeekStart, isWeekend } from './manager.ts';
import { returnCorrelation } from './correlation.ts';
import type { Bar } from '../data/candleStore.ts';

const DAY = 86_400_000;
// Tuesday 2026-09-22 12:00 UTC
const T0 = Date.UTC(2026, 8, 22, 12, 0, 0);

function bars(n: number, step: (i: number) => number, tf = 900_000): Bar[] {
  const out: Bar[] = [];
  let c = 100;
  for (let i = 0; i < n; i++) {
    c *= 1 + step(i);
    out.push({ time: i * tf, open: c, high: c, low: c, close: c, volume: 1 });
  }
  return out;
}

function setup(
  t: { after: (fn: () => void) => void },
  risk: Partial<RiskConfig> = {},
  candles: Record<string, Bar[]> = {},
) {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const cfg: AppConfig = structuredClone(DEFAULT_CONFIG);
  Object.assign(cfg.paper, {
    slippageBps: 0,
    feeRatePct: 0,
    makerFeeRatePct: 0,
    liquidation: false,
    fillSource: 'candles',
    latencyMs: 0,
    minRiskFeeRatio: 0,
  });
  // the entry guards of decision 82 are off here unless a test asks for them: these tests drive many entries in quick succession
  Object.assign(
    cfg.risk,
    {
      regime: { enabled: false, minAtrPct: 0.3, noWeekend: true, exempt: [] },
      reentryCooldownMinutes: 0,
      burstWindowSec: 0,
    },
    risk,
  );
  const clock = { now: T0 };
  const paper = new PaperEngine(db, () => cfg);
  const mgr = new RiskManager({
    db,
    paper,
    candles: { get: (symbol) => candles[symbol] ?? [] },
    cfgRef: () => cfg,
    now: () => clock.now,
  });
  paper.risk = mgr;
  const entry = (
    o: {
      scannerId?: string;
      symbol?: string;
      side?: 'long' | 'short';
      atr?: number;
      at?: number;
      tf?: string;
    } = {},
  ) => {
    const side = o.side ?? 'long';
    return paper.onEntry(
      {
        kind: 'entry',
        side,
        price: 100,
        sl: side === 'long' ? 95 : 105,
        tp: side === 'long' ? [105, 110, 115] : [95, 90, 85],
        label: 'entry',
        message: '',
        source: 'alert',
        barTime: 0,
        barIndex: 0,
      },
      {
        scannerId: o.scannerId ?? 's',
        scannerName: 's',
        symbol: o.symbol ?? 'BTCUSD',
        tf: o.tf ?? '15m',
        market: { tickSize: 0.25, contractValue: 1 },
        refPrice: 100,
        at: o.at ?? clock.now,
        signalId: null,
        exitMode: 'both',
        atr: o.atr,
      },
    );
  };
  /** Close position `id` at `price` (a loss when below entry for longs). */
  const closeAt = (id: number, price: number) => {
    paper.setMark('BTCUSD', price);
    paper.setMark('ETHUSD', price);
    paper.closeManual(id, 'test', clock.now);
    paper.setMark('BTCUSD', 100);
    paper.setMark('ETHUSD', 100);
  };
  return { db, cfg, paper, mgr, clock, entry, closeAt };
}

test('UTC day / ISO week boundaries', () => {
  assert.equal(utcDayStart(T0), Date.UTC(2026, 8, 22));
  assert.equal(utcWeekStart(T0), Date.UTC(2026, 8, 21), 'Monday');
  assert.equal(
    utcWeekStart(Date.UTC(2026, 8, 20, 23)),
    Date.UTC(2026, 8, 14),
    'Sunday belongs to the previous Monday week',
  );
  assert.equal(isWeekend(Date.UTC(2026, 8, 19)), true);
  assert.equal(isWeekend(T0), false);
});

test('manual resume preserves loss-window baselines, losses, scanner cooldowns and configuration', (t) => {
  const { mgr, entry, closeAt, cfg } = setup(t, {
    cooldownAfterLosses: 1,
    cooldownMinutes: 60,
    maxDailyLossPct: 15,
    maxWeeklyLossPct: 30,
  });
  closeAt(entry().position!.id, 95);
  mgr.kill('operator pause');
  const before = mgr.state(),
    config = JSON.stringify(cfg);
  assert.equal(before.scanners.s.inCooldown, true);
  assert.deepEqual(mgr.resumeManual(), { ok: true });
  const after = mgr.state();
  assert.equal(after.manualHalt, null);
  assert.deepEqual(after.day, before.day);
  assert.deepEqual(after.week, before.week);
  assert.deepEqual(after.scanners, before.scanners);
  assert.equal(JSON.stringify(cfg), config);
  assert.match(entry().reason!, /cooldown/);
});

test('manual resume cannot clear a tripped loss limit', (t) => {
  const { mgr, entry, closeAt } = setup(t, { maxDailyLossPct: 1, maxWeeklyLossPct: 30 });
  closeAt(entry().position!.id, 90);
  mgr.kill('operator pause');
  const before = mgr.state();
  assert.equal(before.day.tripped, true);
  assert.equal(mgr.resumeManual().ok, false);
  const after = mgr.state();
  assert.deepEqual(after.day, before.day);
  assert.deepEqual(after.week, before.week);
  assert.deepEqual(after.manualHalt, before.manualHalt);
});

test('daily kill switch trips on the day loss, blocks entries and resets when the UTC day rolls', (t) => {
  const { mgr, entry, closeAt, clock } = setup(t, { maxDailyLossPct: 15, maxWeeklyLossPct: 30 });
  const p = entry().position!;
  assert.equal(p.qty, 200, '1% risk on a 5-point stop');
  closeAt(p.id, 20); // -16 000 = -16 %
  const st = mgr.state();
  assert.equal(st.day.tripped, true);
  assert.equal(st.week.tripped, false);
  assert.equal(st.halted, true);
  const d = entry();
  assert.equal(d.action, 'rejected');
  assert.match(d.reason!, /^risk daily loss limit 15%/);
  clock.now = utcDayStart(T0) + DAY + 1000;
  const d2 = entry();
  assert.equal(d2.action, 'opened', 'new UTC day → trading resumes');
  assert.equal(mgr.state().day.tripped, false);
  assert.equal(mgr.state().day.startEquity, mgr.state().equity, 'new day starts from the current equity');
});

test('weekly kill switch survives the day roll and resets on Monday; close-all on trip', (t) => {
  const { mgr, entry, closeAt, clock, paper } = setup(t, {
    maxDailyLossPct: 0,
    maxWeeklyLossPct: 10,
    closeAllOnKill: true,
  });
  const p = entry().position!;
  const q = entry({ scannerId: 'other' }).position!;
  closeAt(p.id, 40); // -12 %
  assert.equal(mgr.state().week.tripped, true);
  assert.equal(paper.openPositions().length, 0, 'closeAllOnKill flattened the other position');
  assert.equal(q.exitReason, 'risk-kill');
  clock.now += DAY;
  assert.match(entry().reason!, /weekly loss limit/);
  clock.now = utcWeekStart(T0) + 7 * DAY + 1000;
  assert.equal(entry().action, 'opened');
});

test('manual kill halts even with risk disabled, reset clears it; state persists across restarts', (t) => {
  const { mgr, entry, db, paper, cfg, clock } = setup(t, { enabled: false });
  mgr.kill('ops', false);
  assert.match(entry().reason!, /manual halt \(ops\)/);
  const again = new RiskManager({ db, paper, candles: null, cfgRef: () => cfg, now: () => clock.now });
  assert.equal(again.state().manualHalt?.reason, 'ops', 'kv-persisted');
  mgr.reset();
  assert.equal(entry().action, 'opened');
});

test('position caps: total, per symbol, per scanner (pending entries count too)', (t) => {
  const { entry, cfg } = setup(t, {
    maxPositionsTotal: 3,
    maxPositionsPerSymbol: 2,
    perScannerMaxPositions: 2,
  });
  assert.equal(entry({ scannerId: 'a', symbol: 'BTCUSD' }).action, 'opened');
  assert.equal(entry({ scannerId: 'a', symbol: 'ETHUSD' }).action, 'opened');
  assert.match(entry({ scannerId: 'a', symbol: 'SOLUSD' }).reason!, /scanner at its 2-position budget/);
  assert.equal(entry({ scannerId: 'b', symbol: 'BTCUSD' }).action, 'opened');
  assert.match(entry({ scannerId: 'c', symbol: 'BTCUSD' }).reason!, /max positions 3 reached/);
  cfg.risk.maxPositionsTotal = 10;
  assert.match(entry({ scannerId: 'c', symbol: 'BTCUSD' }).reason!, /max 2 positions on BTCUSD/);
  // tape mode: a pending entry occupies a slot
  cfg.paper.fillSource = 'tape';
  assert.equal(entry({ scannerId: 'c', symbol: 'ETHUSD' }).action, 'pending');
  assert.match(entry({ scannerId: 'd', symbol: 'ETHUSD' }).reason!, /max 2 positions on ETHUSD/);
});

test('cooldown after N consecutive losses per scanner, cleared by a win or by time', (t) => {
  const { entry, closeAt, clock, mgr } = setup(t, {
    cooldownAfterLosses: 2,
    cooldownMinutes: 30,
    maxDailyLossPct: 0,
    maxWeeklyLossPct: 0,
  });
  closeAt(entry().position!.id, 99);
  closeAt(entry().position!.id, 99);
  const d = entry();
  assert.match(d.reason!, /cooldown after 2 losses/);
  assert.equal(entry({ scannerId: 'other' }).action, 'opened', 'other scanners unaffected');
  assert.equal(mgr.state().scanners.s.inCooldown, true);
  clock.now += 31 * 60_000;
  const p = entry().position!;
  assert.ok(p);
  closeAt(p.id, 101); // a win resets the streak
  assert.equal(mgr.state().scanners.s.consecutive, 0);
});

test('drawdown-scaled sizing halves risk below the configured drawdown from the equity peak', (t) => {
  const { entry, closeAt, mgr } = setup(t, {
    ddScale: [
      { ddPct: 10, leverageMult: 0.5 },
      { ddPct: 20, leverageMult: 0.25 },
    ],
    ddFrom: 'peak',
    maxDailyLossPct: 0,
    maxWeeklyLossPct: 0,
  });
  const p = entry().position!;
  assert.equal(p.qty, 200);
  closeAt(p.id, 101); // small win → peak 100 200
  assert.equal(mgr.leverageMult(), 1);
  const q = entry().position!;
  closeAt(q.id, 40); // -60 × 200 = -12 000 → dd ≈ 12 %
  assert.ok(mgr.drawdownPct() > 10 && mgr.drawdownPct() < 20, `dd ${mgr.drawdownPct()}`);
  assert.equal(mgr.leverageMult(), 0.5);
  const r = entry().position!;
  const expected = Math.floor((mgr.state().equity * 0.005) / 5);
  assert.equal(r.qty, expected, 'risk per trade halved');
  closeAt(r.id, 5); // deeper
  assert.equal(mgr.leverageMult(), 0.25);
});

test('decision 188: measured from capital, a drawdown off the peak keeps full size until equity falls below the start', (t) => {
  const { entry, closeAt, mgr } = setup(t, {
    ddScale: [{ ddPct: 0, leverageMult: 0.5 }],
    ddFrom: 'capital',
    maxDailyLossPct: 0,
    maxWeeklyLossPct: 0,
  });
  const start = mgr.state().equity;
  const p = entry().position!;
  closeAt(p.id, 200); // a big win: well above the start
  const q = entry().position!;
  closeAt(q.id, 45); // a loss off the new peak, still above the start
  assert.ok(mgr.drawdownPct() > 10, `peak drawdown ${mgr.drawdownPct()}`);
  assert.ok(mgr.state().equity > start);
  assert.equal(mgr.leverageMult(), 1, 'above the starting capital: full size');
  assert.equal(mgr.state().sizing.drawdownPct, 0);
  while (mgr.state().equity >= start) {
    const r = entry().position!;
    closeAt(r.id, 60);
  }
  assert.ok(mgr.state().sizing.drawdownPct > 0);
  assert.equal(mgr.leverageMult(), 0.5, 'below the starting capital: half size');
});

test('regime filter: ATR floor and weekend, with per-scanner exemption', (t) => {
  const { entry, cfg } = setup(t, {
    maxPositionsPerSymbol: 10,
    regime: { enabled: true, minAtrPct: 0.3, noWeekend: true, exempt: ['vip'] },
  });
  assert.match(entry({ atr: 0.2 }).reason!, /regime: ATR 0\.20% < 0\.3%/);
  assert.equal(entry({ atr: 0.5 }).action, 'opened');
  const sat = Date.UTC(2026, 8, 19, 10);
  assert.match(entry({ scannerId: 'b', at: sat, atr: 1 }).reason!, /regime: weekend/);
  assert.equal(entry({ scannerId: 'vip', at: sat, atr: 0.1 }).action, 'opened', 'exempt scanner');
  assert.equal(entry({ scannerId: 'c', atr: undefined }).action, 'opened', 'no ATR → no ATR check');
  cfg.risk.regime.enabled = false;
  assert.equal(entry({ scannerId: 'd', at: sat, atr: 0.1 }).action, 'opened');
});

test('regime filter: the efficiency gate refuses a choppy entry timeframe and lets an efficient one through', (t) => {
  const saw = Array.from({ length: 40 }, (_, i) => ({
    time: i * 900_000,
    open: 100,
    high: 101,
    low: 99,
    close: i % 2 ? 100.8 : 99.2,
    volume: 1,
  }));
  const trend = Array.from({ length: 40 }, (_, i) => ({
    time: i * 900_000,
    open: 100 + i,
    high: 101 + i,
    low: 99.5 + i,
    close: 100.8 + i,
    volume: 1,
  }));
  const { entry } = setup(
    t,
    {
      maxPositionsPerSymbol: 10,
      regime: { enabled: true, minAtrPct: 0, noWeekend: false, exempt: [], minEr: 0.25 },
    },
    { CHOPUSD: saw, TRENDUSD: trend },
  );
  assert.match(entry({ symbol: 'CHOPUSD', atr: 1 }).reason!, /regime: choppy \(efficiency 0\.0\d < 0\.25\)/);
  assert.equal(entry({ symbol: 'TRENDUSD', atr: 1 }).action, 'opened');
  assert.equal(entry({ symbol: 'NOBARSUSD', atr: 1 }).action, 'opened', 'no candles → no opinion');
});

test('per-scanner daily loss budget', (t) => {
  const { entry, closeAt } = setup(t, { perScannerDailyLossPct: 5, maxDailyLossPct: 0, maxWeeklyLossPct: 0 });
  closeAt(entry().position!.id, 70); // -6 %
  assert.match(entry().reason!, /scanner daily loss -6\.00% ≤ -5%/);
  assert.equal(entry({ scannerId: 'other' }).action, 'opened');
});

test('return correlation of aligned bar series', () => {
  const a = bars(30, (i) => (i % 2 ? 0.01 : -0.01));
  const same = bars(30, (i) => (i % 2 ? 0.02 : -0.02));
  const inverse = bars(30, (i) => (i % 2 ? -0.01 : 0.01));
  assert.ok(returnCorrelation(a, same, 20)! > 0.999);
  assert.ok(returnCorrelation(a, inverse, 20)! < -0.999);
  assert.equal(
    returnCorrelation(
      a,
      bars(3, () => 0.01),
      20,
    ),
    null,
    'too little overlap',
  );
  assert.equal(
    returnCorrelation(
      a,
      bars(30, () => 0),
      20,
    ),
    null,
    'flat series',
  );
});

test('BTC-beta exposure cap uses the rolling correlation with BTCUSD', (t) => {
  const btc = bars(40, (i) => (i % 3 === 0 ? 0.01 : -0.004));
  const eth = bars(40, (i) => (i % 3 === 0 ? 0.02 : -0.008)); // corr +1
  const inv = bars(40, (i) => (i % 3 === 0 ? -0.01 : 0.004)); // corr -1
  const { entry, mgr, cfg } = setup(
    t,
    { maxBetaExposurePct: 30, maxPositionsTotal: 20 },
    { BTCUSD: btc, ETHUSD: eth, INVUSD: inv },
  );
  // each entry is 200 contracts × 100 = 20 000 notional = 20 % of equity
  assert.equal(entry({ scannerId: 'a', symbol: 'BTCUSD' }).action, 'opened');
  const x = mgr.exposure('15m');
  assert.ok(Math.abs(x.netBetaPct - 20) < 0.5, `net beta ${x.netBetaPct}`);
  const d = entry({ scannerId: 'b', symbol: 'ETHUSD' });
  assert.equal(d.action, 'rejected');
  assert.match(
    d.reason!,
    /^risk beta exposure 40% of equity would exceed ±30% \(corr ETHUSD\/BTCUSD 1\.00\)/,
  );
  assert.equal(
    entry({ scannerId: 'c', symbol: 'ETHUSD', side: 'short' }).action,
    'opened',
    'a short in a correlated symbol reduces net beta',
  );
  assert.equal(
    entry({ scannerId: 'd', symbol: 'INVUSD' }).action,
    'opened',
    'inversely correlated long also reduces net beta',
  );
  cfg.risk.maxBetaExposurePct = 0;
  assert.equal(entry({ scannerId: 'e', symbol: 'ETHUSD' }).action, 'opened', 'cap off');
});

test('risk state endpoint shape and rejection log', (t) => {
  const { entry, mgr } = setup(t, { maxPositionsTotal: 1 });
  entry();
  entry({ scannerId: 'b' });
  const st = mgr.state();
  assert.equal(st.positions.open, 1);
  assert.equal(st.rejections.length, 1);
  assert.equal(st.day.limitPct, 15);
  assert.equal(st.week.limitPct, 30);
  assert.equal(typeof st.drawdownPct, 'number');
  assert.equal(st.exposure.limitPct, 0);
});

test('pair cooldown spans scanners and directions; unrelated markets and the burst guard remain independent', (t) => {
  const { mgr, paper, clock } = setup(t, {
    reentryCooldownMinutes: 60,
    burstWindowSec: 120,
    regime: { enabled: false, minAtrPct: 0.3, noWeekend: false, exempt: [] },
  } as any);
  const req = (symbol: string, side: 'long' | 'short', scannerId = 's') => ({
    scannerId,
    symbol,
    tf: '15m',
    side,
    price: 100,
    sl: side === 'long' ? 95 : 105,
    atr: 1,
    at: clock.now,
  });
  const entry = (symbol: string, side: 'long' | 'short') =>
    paper.onEntry(
      {
        kind: 'entry',
        side,
        price: 100,
        sl: side === 'long' ? 95 : 105,
        tp: side === 'long' ? [105, 110, 115] : [95, 90, 85],
        label: 'e',
        message: '',
        source: 'alert',
        barTime: 0,
        barIndex: 0,
      },
      {
        scannerId: 's',
        scannerName: 's',
        symbol,
        tf: '15m',
        market: { tickSize: 0.25, contractValue: 1 },
        refPrice: 100,
        at: clock.now,
        signalId: null,
        exitMode: 'both',
      },
    );
  assert.equal(mgr.gate(req('BTCUSD', 'long')).reject, undefined, 'a clean book admits');
  const a = entry('BTCUSD', 'long');
  assert.equal(a.action, 'opened');
  assert.match(
    mgr.gate(req('ETHUSD', 'long')).reject ?? '',
    /^burst: a long entry/,
    'a second long inside two minutes is refused',
  );
  assert.equal(mgr.gate(req('ETHUSD', 'short')).reject, undefined, 'the other side is not a burst');
  clock.now += 3 * 60_000;
  assert.equal(mgr.gate(req('ETHUSD', 'long')).reject, undefined, 'after the window a long may enter again');
  // stop the BTC position, then the same scanner asks to re-enter BTC
  paper.onBar('BTCUSD', { time: clock.now, high: 100, low: 90, close: 92 }, clock.now);
  assert.equal(a.position!.exitReason, 'sl');
  assert.match(
    mgr.gate(req('BTCUSD', 'long')).reject ?? '',
    /^re-entry cooldown: BTCUSD stopped by s/,
    'no re-entry after a stop',
  );
  assert.match(
    mgr.gate(req('BTCUSD', 'long', 'other')).reject ?? '',
    /all scanners wait 60/,
    'another scanner cannot bypass the pair cooldown',
  );
  assert.match(
    mgr.gate({ ...req('BTCUSD', 'short', 'other'), tf: '1h' }).reject ?? '',
    /all scanners wait 60/,
    'direction and timeframe changes retain the cooldown',
  );
  assert.match(
    mgr.gate({ ...req('BTCUSD', 'short'), tf: '1h' }).reject ?? '',
    /all scanners wait 60/,
    'the originating scanner is covered too',
  );
  assert.equal(mgr.gate(req('ETHUSD', 'long', 'other')).reject, undefined, 'other pairs remain available');
  clock.now += 60 * 60_000;
  assert.equal(mgr.gate(req('BTCUSD', 'long')).reject, undefined, 'an hour later it may');
});

for (const limit of [false, true])
  for (const sameScanner of [false, true])
    test(`${sameScanner ? 'same' : 'other'}-scanner stop blocks queued ${limit ? 'limit' : 'market'} fill${limit ? ' after restart' : ''}`, (t) => {
      const { db, cfg, paper, clock, entry } = setup(t, {
        reentryCooldownMinutes: 60,
        maxPositionsPerSymbol: 2,
        maxPositionsTotal: 8,
        perScannerMaxPositions: 8,
      });
      const first = entry({ scannerId: 'first' }).position!;
      cfg.paper.fillSource = 'tape';
      cfg.paper.latencyMs = 1000;
      cfg.paper.limitEntry = { enabled: limit, atr: 0.1, bars: 2, tfs: ['15m', '1h'], books: ['account'] };
      clock.now += 1000;
      assert.equal(
        entry({ scannerId: sameScanner ? 'first' : 'second', tf: sameScanner ? '1h' : '15m', atr: 10 })
          .action,
        'pending',
      );
      clock.now += 1000;
      paper.setMark('BTCUSD', 94);
      paper.closeManual(first.id, 'sl', clock.now);
      const restored = limit ? new PaperEngine(db, () => cfg, { now: () => clock.now }) : paper;
      restored.risk = new RiskManager({
        db,
        paper: restored,
        candles: null,
        cfgRef: () => cfg,
        now: () => clock.now,
      });
      const cancelled: string[] = [];
      restored.on('pending', (e) => {
        if (e.type === 'cancelled') cancelled.push(e.reason);
      });
      clock.now += 1000;
      restored.onTrade('BTCUSD', limit ? 98 : 100, 1, clock.now, clock.now);
      assert.equal(restored.openPositions().length, 0);
      assert.equal(restored.pendingEntries().length, 0);
      assert.ok(cancelled.some((reason) => /re-entry cooldown.*stopped by first/.test(reason)));
    });

test('scanner ATR floor override preserves chop and weekend guards and other scanners floors', async () => {
  const { regimeRefusal } = await import('./manager.ts');
  const r = {
    enabled: true,
    minAtrPct: 0.3,
    minAtrPctByScanner: { maker: 0 },
    minEr: 0.1,
    noWeekend: false,
    exempt: [],
  };
  const req = { at: Date.UTC(2026, 10, 2), price: 100, atr: 0.1 };
  assert.match(regimeRefusal(r, 'old', req, [])!, /ATR/);
  assert.equal(regimeRefusal(r, 'maker', req, []), null);
  const bars = Array.from({ length: 30 }, (_, i) => ({
    time: req.at + i * 900000,
    open: 100,
    high: 102,
    low: 99,
    close: 100 + (i % 2),
    volume: 1,
  }));
  assert.match(regimeRefusal(r, 'maker', req, bars)!, /choppy/);
  assert.match(
    regimeRefusal({ ...r, noWeekend: true }, 'maker', { ...req, at: Date.UTC(2026, 10, 1) }, [])!,
    /weekend/,
  );
});

test('committed closes recover after a missed callback and are never counted twice', (t) => {
  const { db, cfg, paper, clock, entry, closeAt } = setup(t, { cooldownAfterLosses: 1, cooldownMinutes: 60 });
  const p = entry().position!;
  paper.removeAllListeners('trade');
  closeAt(p.id, 99);
  assert.equal(db.get<{ n: number }>('SELECT COUNT(*) n FROM risk_close_receipts')!.n, 0);
  const again = new RiskManager({ db, paper, candles: null, cfgRef: () => cfg, now: () => clock.now });
  assert.equal(again.state().scanners.s.consecutive, 1);
  assert.equal(db.get<{ n: number }>('SELECT COUNT(*) n FROM risk_close_receipts')!.n, 1);
  paper.removeAllListeners('trade');
  const twice = new RiskManager({ db, paper, candles: null, cfgRef: () => cfg, now: () => clock.now });
  assert.equal(twice.state().scanners.s.consecutive, 1);
});
test('loss-limit trips are recorded once even when no positions are force-closed', (t) => {
  const { db, mgr, entry, closeAt } = setup(t, {
    maxDailyLossPct: 1,
    maxWeeklyLossPct: 0,
    closeAllOnKill: false,
  });
  const p = entry().position!;
  closeAt(p.id, 90);
  mgr.state();
  mgr.state();
  assert.equal(db.get<{ n: number }>('SELECT COUNT(*) n FROM risk_halts')!.n, 1);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM positions WHERE exit_reason='risk-kill'")!.n, 0);
});

test('decision 369: the drawdown lock arms at current equity, locks at its limit, and only an operator unlocks it', (t) => {
  const { db, cfg, paper, mgr, entry, closeAt, clock } = setup(t, {
    maxDailyLossPct: 0,
    maxWeeklyLossPct: 0,
    drawdownLockPct: 15,
  });
  const start = mgr.state().equity;
  assert.deepEqual(
    [mgr.state().drawdownLock!.peak, mgr.state().drawdownLock!.locked, mgr.state().halted],
    [start, null, false],
  );
  // A win ratchets the high; the lock then measures from the new high, not the start.
  const w = entry().position!;
  closeAt(w.id, 110);
  const high = mgr.state().equity;
  assert.ok(high > start);
  assert.equal(mgr.state().drawdownLock!.peak, high);
  const p = entry().position!;
  closeAt(p.id, 20);
  const st = mgr.state();
  assert.ok(st.drawdownLock!.locked, 'equity fell more than 15% below the high');
  assert.equal(st.halted, true);
  assert.equal(st.haltReason, 'drawdown lock');
  assert.equal(db.all("SELECT * FROM risk_halts WHERE kind='drawdown'").length, 1);
  const refused = entry();
  assert.equal(refused.action, 'rejected');
  assert.match(refused.reason!, /^risk drawdown lock: equity fell \d+\.\d% from its high \(limit 15%\)/);
  // Neither a new day, a new week, a manual resume nor a restart clears it.
  clock.now = utcWeekStart(T0) + 8 * DAY;
  assert.equal(entry().action, 'rejected');
  assert.deepEqual(mgr.resumeManual(), {
    ok: false,
    reason: 'Entries remain paused: the drawdown lock is active. Unlock it on Operations.',
  });
  const restarted = new RiskManager({
    db,
    paper,
    candles: { get: () => [] },
    cfgRef: () => cfg,
    now: () => clock.now,
  });
  assert.ok(restarted.state().drawdownLock!.locked);
  // Unlocking restarts the high at today's equity, so the old loss is not counted again.
  assert.deepEqual(mgr.unlockDrawdown(), { ok: true });
  const after = mgr.state();
  assert.deepEqual(
    [after.drawdownLock!.locked, after.drawdownLock!.peak, after.halted],
    [null, after.equity, false],
  );
  assert.equal(entry().action, 'opened');
  assert.deepEqual(mgr.unlockDrawdown(), { ok: false, reason: 'The drawdown lock is not active.' });
});

test('decision 369: a lock switched on after a loss measures from that day, and switching it off forgets the high', (t) => {
  const { cfg, mgr, entry, closeAt } = setup(t, { maxDailyLossPct: 0, maxWeeklyLossPct: 0 });
  assert.equal(mgr.state().drawdownLock, null);
  const p = entry().position!;
  closeAt(p.id, 20); // far more than 15% below the account's all-time peak
  cfg.risk.drawdownLockPct = 15;
  const armed = mgr.state();
  assert.deepEqual(
    [armed.drawdownLock!.peak, armed.drawdownLock!.locked, armed.halted],
    [armed.equity, null, false],
  );
  assert.equal(entry().action, 'opened');
  cfg.risk.drawdownLockPct = 0;
  assert.equal(mgr.state().drawdownLock, null);
});
