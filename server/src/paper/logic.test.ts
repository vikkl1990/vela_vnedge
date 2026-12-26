import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, type PaperConfig } from '../config.ts';
import {
  applyBar,
  applyLiveBar,
  applyTrade,
  closingFeeWaived,
  feeFor,
  fillExit,
  trendExit,
  trendSide,
  applyScriptExit,
  computeStats,
  openPosition,
  openR,
  resolveLevels,
  reversalAllowed,
  sizeContracts,
  splitLegs,
  leverageForScore,
  liquidationPrice,
  roundTick,
  checkRiskVsFees,
  contractRiskShare,
  leverageForStop,
  recordLeverage,
  trendGateReason,
  higherTrend,
  trendPerBar,
  exitConfigFor,
  trailStop,
  giveBackPct,
  earlyStallExit,
  scriptModeExit,
  scriptModeProtection,
} from './logic.ts';

const cfg = {
  ...DEFAULT_CONFIG.paper,
  slippageBps: 0,
  feeRatePct: 0,
  makerFeeRatePct: 0,
  feeTaxPct: 0,
  liquidation: false,
};

test('sizeContracts refuses a scrap: margin that funds under minSizeShare of the intended size is a rejection, not a tiny trade', () => {
  const c = {
    ...cfg,
    sizingMode: 'risk' as const,
    riskPerTradePct: 2,
    maxLeverage: 5,
    minSizeShare: 0.5,
    depthUsdPerBp: 0,
  };
  // $1,000 equity, 2% risk on a 5-point stop with contract 1 → wants 3 contracts; margin for 3 at 5x is $60
  const full = sizeContracts(100, 95, {
    equity: 1000,
    contractValue: 1,
    tickSize: 0.5,
    cfg: c,
    availableMargin: 200,
  });
  assert.ok(full.qty >= 3, `wants a few contracts, got ${full.qty}`);
  // margin for one contract only: a fraction of the intended size
  const scrap = sizeContracts(100, 95, {
    equity: 1000,
    contractValue: 1,
    tickSize: 0.5,
    cfg: c,
    availableMargin: 25,
  });
  assert.equal(scrap.qty, 0);
  assert.match(scrap.reason ?? '', new RegExp(`funds only ${Math.round(100 / full.qty)}%`));
  const lenient = sizeContracts(100, 95, {
    equity: 1000,
    contractValue: 1,
    tickSize: 0.5,
    cfg: { ...c, minSizeShare: 1 / full.qty - 0.01 },
    availableMargin: 25,
  });
  assert.equal(lenient.qty, 1, 'a minimum just under the funded share still takes the trade');
  const off = sizeContracts(100, 95, {
    equity: 1000,
    contractValue: 1,
    tickSize: 0.5,
    cfg: { ...c, minSizeShare: 0 },
    availableMargin: 25,
  });
  assert.equal(off.qty, 1);
});

test('resolveLevels: scriptTargets widen lets a script push a leg out but never in; ignore keeps the ladder', () => {
  const c = { ...cfg, fallbackRR: [2, 4, 6] as [number, number, number] };
  // risk 5 → ladder 110 / 120 / 130; the script asks for a closer first leg and a further second
  const use = resolveLevels(
    { side: 'long', price: 100, sl: 95, tp: [103, 125] },
    { ...c, scriptTargets: 'use' },
    0.5,
  );
  const widen = resolveLevels(
    { side: 'long', price: 100, sl: 95, tp: [103, 125] },
    { ...c, scriptTargets: 'widen' },
    0.5,
  );
  const ignore = resolveLevels(
    { side: 'long', price: 100, sl: 95, tp: [103, 125] },
    { ...c, scriptTargets: 'ignore' },
    0.5,
  );
  assert.deepEqual('tp' in use && use.tp, [103, 125]);
  assert.deepEqual('tp' in widen && widen.tp, [110, 125, 130]);
  assert.deepEqual('tp' in ignore && ignore.tp, [110, 120, 130]);
  assert.equal('source' in ignore && ignore.source, 'mixed', "the stop is still the script's");
  const short = resolveLevels(
    { side: 'short', price: 100, sl: 105, tp: [97, 70] },
    { ...c, scriptTargets: 'widen' },
    0.5,
  );
  assert.deepEqual('tp' in short && short.tp, [90, 70], "the script's far leg replaces both remaining legs");
});

test('resolveLevels uses script levels, else ATR fallback', () => {
  const r = resolveLevels({ side: 'long', price: 100, sl: 95, tp: [110, 120, 130] }, cfg, 0.5);
  assert.deepEqual(r, { sl: 95, tp: [110, 120, 130], source: 'script' });
  const f = resolveLevels({ side: 'short', price: 100, atr: 2 }, cfg, 0.5) as any;
  assert.equal(f.source, 'atr-fallback');
  assert.equal(f.sl, 103);
  assert.deepEqual(f.tp, [97, 94, 91]);
  const bad = resolveLevels({ side: 'long', price: 100, sl: 105 }, cfg, 0.5) as any;
  assert.ok('error' in bad);
  const mixed = resolveLevels({ side: 'long', price: 100, sl: 98 }, cfg, 0.5) as any;
  assert.equal(mixed.source, 'mixed');
  assert.deepEqual(mixed.tp, [102, 104, 106]);
});

test('sizing respects risk and leverage', () => {
  const s = sizeContracts(100, 95, { equity: 100_000, contractValue: 0.001, tickSize: 0.5, cfg });
  assert.equal(s.qty, 200_000); // 1000 risk / (5 * 0.001) = 200000 → but leverage caps: 100000*10/(100*0.001)=10,000,000 so ok
  const capped = sizeContracts(100, 99.999, {
    equity: 1000,
    contractValue: 0.001,
    tickSize: 0.5,
    cfg: { ...cfg, maxLeverage: 1 },
  });
  assert.equal(capped.qty, 10_000);
  assert.deepEqual(splitLegs(10, [0.4, 0.3, 0.3], 3), [4, 3, 3]);
  assert.deepEqual(splitLegs(1, [0.4, 0.3, 0.3], 3), [0, 0, 1]);
  assert.deepEqual(splitLegs(7, [0.4, 0.3, 0.3], 1), [7]);
});

function pos(side: 'long' | 'short' = 'long') {
  return openPosition({
    id: 1,
    scannerId: 's',
    scannerName: 's',
    symbol: 'BTCUSD',
    tf: '15m',
    side,
    qty: 10,
    contractValue: 0.001,
    entryPrice: 100,
    at: 0,
    sl: side === 'long' ? 95 : 105,
    tp: side === 'long' ? [105, 110, 115] : [95, 90, 85],
    riskAmount: 0.05,
    levelsSource: 'script',
    signalId: null,
    cfg,
    bt: true,
  });
}

test('SL before TP on ambiguous bar; TP legs and break-even', () => {
  const p = pos();
  const f = applyBar(p, { time: 1, high: 106, low: 94, close: 100 }, cfg);
  assert.equal(f.length, 1);
  assert.equal(f[0].reason, 'sl');
  assert.equal(p.status, 'closed');
  const q = pos();
  const f1 = applyBar(q, { time: 1, high: 105, low: 99, close: 104 }, cfg);
  assert.equal(f1[0].reason, 'tp1');
  assert.equal(f1[0].qty, 4);
  assert.equal(q.qtyOpen, 6);
  assert.equal(q.sl, 100);
  assert.equal(q.breakEven, true);
  const f2 = applyBar(q, { time: 2, high: 104, low: 100, close: 101 }, cfg);
  assert.equal(f2[0].reason, 'be');
  assert.equal(q.status, 'closed');
  assert.ok(Math.abs(q.realizedPnl - 4 * 5 * 0.001) < 1e-9);
  const r = pos('short');
  const f3 = applyBar(r, { time: 1, high: 101, low: 84, close: 85 }, cfg);
  assert.deepEqual(
    f3.map((x) => x.reason),
    ['tp1', 'tp2', 'tp3'],
  );
  assert.equal(r.status, 'closed');
  assert.equal(r.qtyOpen, 0);
});

test('script exits honour exit mode', () => {
  const p = pos();
  assert.equal(applyScriptExit(p, 'sl', 96, 5, cfg, 'levels', 96).length, 0);
  const f = applyScriptExit(p, 'tp2', 111, 5, cfg, 'both', 111);
  assert.deepEqual(
    f.map((x) => x.reason),
    ['tp1', 'tp2'],
  );
  assert.equal(p.qtyOpen, 3);
  const g = applyScriptExit(p, 'flip', 112, 6, cfg, 'script', 112);
  assert.equal(g[0].reason, 'script_flip');
  assert.equal(p.status, 'closed');
});

test('stats', () => {
  const a = pos();
  applyBar(a, { time: 1, high: 120, low: 99, close: 115 }, cfg);
  const b = pos();
  applyBar(b, { time: 1, high: 101, low: 90, close: 95 }, cfg);
  const s = computeStats([a, b], 1000);
  assert.equal(s.trades, 2);
  assert.equal(s.wins, 1);
  assert.equal(s.losses, 1);
  assert.ok(s.profitFactor! > 1);
});

test('quality sizing scales leverage with score and models liquidation', () => {
  const q = {
    ...cfg,
    sizingMode: 'quality' as const,
    minLeverage: 5,
    maxLeverage: 50,
    liquidation: true,
    maintenanceMarginPct: 0.5,
    maxStopLossPct: 0,
  }; // stop cap tested separately
  assert.equal(leverageForScore(undefined, q), 5);
  assert.equal(leverageForScore(50, q), 27.5);
  assert.equal(leverageForScore(100, q), 50);
  // a score of 100 asks for 50x, but a 2% stop only leaves room for 1/(2%×1.25 + 0.5%) = 33.3x:
  // at 50x the liquidation price is 98.5, inside the stop, and the stop could never be reached
  const s = sizeContracts(100, 98, { equity: 1000, contractValue: 0.001, tickSize: 0.5, cfg: q }, 0, 100);
  assert.ok(Math.abs(s.marginLeverage - 100 / 3) < 0.1, `capped to ${s.marginLeverage}`);
  assert.ok(liquidationPrice('long', 100, s.marginLeverage, q)! < 98);
  assert.ok(Math.abs(liquidationPrice('long', 100, 50, q)! - 98.5) < 1e-9); // 1/50 = 2% minus 0.5% maintenance
  const p = openPosition({
    id: 1,
    scannerId: 's',
    scannerName: 's',
    symbol: 'BTCUSD',
    tf: '15m',
    side: 'long',
    qty: 500,
    contractValue: 0.001,
    entryPrice: 100,
    at: 0,
    sl: 97,
    tp: [105],
    riskAmount: 1.5,
    levelsSource: 'script',
    signalId: null,
    cfg: q,
    bt: true,
    leverage: 50,
  });
  const f = applyBar(p, { time: 1, high: 100, low: 98, close: 99 }, q);
  assert.equal(f[0].reason, 'liquidation');
  assert.equal(p.status, 'closed');
});

test('roundTick preserves fractional tick precision including scientific notation', () => {
  for (const [price, tick, expected] of [
    [100.25, 0.25, 100.25],
    [100.37, 0.25, 100.25],
    [100.38, 0.25, 100.5],
    [10.125, 0.125, 10.125],
    [2.5, 2.5, 2.5],
    [0.000000025, 2.5e-8, 2.5e-8],
    [100.5, 0.5, 100.5],
  ]) {
    assert.equal(roundTick(price, tick), expected);
  }
});

test('isolated leverage is independent of account exposure and reserves margin plus entry fees', () => {
  const c = { ...cfg, liquidation: true, maxLeverage: 10, feeRatePct: 0.1, slippageBps: 10 };
  const s = sizeContracts(100, 95, {
    equity: 1000,
    availableMargin: 1000,
    contractValue: 1,
    tickSize: 0.01,
    cfg: c,
  });
  assert.equal(s.marginLeverage, 10);
  assert.ok(s.leverage < 1);
  assert.ok(s.riskAmount <= 10);
  const p = openPosition({
    ...pos(),
    contractValue: 1,
    entryPrice: 100,
    at: 0,
    qty: s.qty,
    sl: 95,
    tp: [110],
    riskAmount: s.riskAmount,
    cfg: c,
    leverage: s.leverage,
    marginLeverage: s.marginLeverage,
  });
  assert.ok(p.liqPrice! > 90 && p.liqPrice! < 91);
  const fill = applyBar(p, { time: 1, high: 100, low: 94, close: 95 }, c)[0];
  assert.equal(fill.reason, 'sl');
  assert.ok(Math.abs(p.realizedPnl - p.fees + s.riskAmount) < 1e-9);
  const exhausted = sizeContracts(100, 95, {
    equity: 1000,
    availableMargin: 0,
    contractValue: 1,
    tickSize: 0.01,
    cfg: c,
  });
  assert.equal(exhausted.qty, 0);
  const q = sizeContracts(100, 95, {
    equity: 1000,
    availableMargin: 100,
    contractValue: 1,
    tickSize: 0.01,
    cfg: { ...c, sizingMode: 'quality' },
  });
  assert.ok(q.qty * 100.1 * (1 / q.marginLeverage + 0.001) <= 100);
});

test('long and short stop risk budgets include both fees and slippage', () => {
  for (const side of ['long', 'short'] as const) {
    const c = { ...cfg, feeRatePct: 0.1, slippageBps: 20 };
    const sl = side === 'long' ? 95 : 105;
    const size = sizeContracts(100, sl, { equity: 10000, contractValue: 1, tickSize: 0.01, cfg: c });
    const p = openPosition({
      ...pos(side),
      contractValue: 1,
      entryPrice: 100,
      qty: size.qty,
      at: 0,
      sl,
      tp: [],
      cfg: c,
      riskAmount: size.riskAmount,
    });
    applyScriptExit(p, 'sl', sl, 1, c, 'both', sl);
    assert.ok(Math.abs(p.realizedPnl - p.fees + size.riskAmount) < 1e-8);
    assert.ok(size.riskAmount <= 100);
  }
});

test('liquidation handles both sides, unreachable prices and invalid initial margin', () => {
  const c = { ...cfg, liquidation: true, maintenanceMarginPct: 0.5 };
  assert.equal(liquidationPrice('long', 100, 0.5, c), null);
  assert.ok(Math.abs(liquidationPrice('short', 100, 50, c)! - 101.5) < 1e-9);
  // 200x would post less margin than the maintenance requirement; the stop cap brings it to ~14.8x
  const sized = sizeContracts(100, 95, {
    equity: 1000,
    contractValue: 1,
    tickSize: 0.1,
    cfg: { ...c, maxLeverage: 200 },
  });
  assert.ok(sized.qty > 0 && sized.marginLeverage < 15);
  assert.ok(liquidationPrice('long', 100, sized.marginLeverage, c)! < 95);
  for (const side of ['long', 'short'] as const) {
    const p = openPosition({
      ...pos(side),
      entryPrice: 100,
      at: 0,
      sl: side === 'long' ? 90 : 110,
      cfg: c,
      leverage: 0.1,
      marginLeverage: 50,
    });
    const f = applyScriptExit(p, 'tp1', side === 'long' ? 98 : 102, 1, c, 'both', 100);
    assert.equal(f.length, 1);
    assert.equal(f[0].reason, 'liquidation');
    assert.equal(p.qtyOpen, 0, 'liquidation closes the entire remainder, not a TP allocation');
  }
});

test('liquidation loss including its exit fee is bounded by allocated margin', () => {
  const c = { ...cfg, liquidation: true, feeRatePct: 0.1, slippageBps: 1000 };
  for (const side of ['long', 'short'] as const) {
    const p = openPosition({
      ...pos(side),
      entryPrice: 100,
      at: 0,
      sl: side === 'long' ? 1 : 1000,
      cfg: c,
      marginLeverage: 50,
    });
    const margin = (p.entryPrice * p.qty * p.contractValue) / 50;
    const f = applyBar(p, { time: 1, high: 1000, low: 1, close: 100 }, c)[0];
    assert.equal(f.reason, 'liquidation');
    assert.ok(-f.pnl + f.fee <= margin + 1e-9);
  }
});

test('rounded levels must remain positive and on the correct side of entry', () => {
  for (const request of [
    { side: 'long' as const, price: 100, sl: 99.99, tp: [110] },
    { side: 'short' as const, price: 100, sl: 100.01, tp: [90] },
    { side: 'long' as const, price: 100, sl: 95, tp: [100.01] },
    { side: 'long' as const, price: 1, atr: 10 },
    { side: 'short' as const, price: 1, sl: 2 },
  ])
    assert.ok('error' in resolveLevels(request, cfg, 0.5));
});

test('zero-contract script TP legs remain unhit and do not move the stop to break-even', () => {
  const p = pos();
  p.qty = p.qtyOpen = 1;
  p.legs = [0, 0, 1];
  assert.equal(applyScriptExit(p, 'tp1', 105, 1, cfg, 'both', 105).length, 0);
  assert.deepEqual(p.tpHit, [false, false, false]);
  assert.equal(p.breakEven, false);
  assert.equal(p.sl, 95);
  const fills = applyScriptExit(p, 'tp3', 115, 2, cfg, 'both', 115);
  assert.deepEqual(
    fills.map((f) => [f.reason, f.qty]),
    [['tp3', 1]],
  );
  assert.deepEqual(p.tpHit, [false, false, true]);
  assert.equal(p.status, 'closed');
});

test('partial target P&L and maker fees reconcile exactly with closed-trade statistics', () => {
  const c = { ...cfg, feeRatePct: 0.1, makerFeeRatePct: 0.02 };
  const p = openPosition({ ...pos(), entryPrice: 100, at: 0, sl: 95, cfg: c });
  applyBar(p, { time: 1, high: 115, low: 100, close: 115 }, c);
  assert.ok(Math.abs(p.realizedPnl - 0.095) < 1e-12);
  assert.ok(Math.abs(p.fees - (0.001 + 0.000219)) < 1e-12);
  const stats = computeStats([p], 1000);
  assert.ok(Math.abs(stats.pnl - 0.093781) < 1e-12);
  assert.equal(stats.wins, 1);
  assert.equal(stats.losses, 0);
});

test('GST is charged on top of every fee, as on Delta India', () => {
  assert.equal(DEFAULT_CONFIG.paper.feeTaxPct, 18);
  const c = { ...cfg, feeRatePct: 0.05, makerFeeRatePct: 0.02, feeTaxPct: 18 };
  // $10,000 notional: 0.05% = $5 taker, plus 18% = $5.90; maker 0.02% = $2, plus 18% = $2.36
  assert.ok(Math.abs(feeFor(100, 100, 1, c) - 5.9) < 1e-9);
  assert.ok(Math.abs(feeFor(100, 100, 1, c, true) - 2.36) < 1e-9);
});

test('fee-aware entry filter rejects stops tighter than N× round-trip fees', () => {
  const c = { ...DEFAULT_CONFIG.paper, feeRatePct: 0.05, minRiskFeeRatio: 4 };
  assert.ok(checkRiskVsFees(100, 99.8, c)); // 0.2% stop vs 0.1% round trip → 2× < 4×
  assert.equal(checkRiskVsFees(100, 99.5, c), null); // 0.5% stop = 5×
  assert.equal(checkRiskVsFees(100, 99.8, { ...c, minRiskFeeRatio: 0 }), null);
});

test('max stop-loss cap bounds the loss in quality sizing (audit #94/#95 regression)', () => {
  const q = {
    ...cfg,
    sizingMode: 'quality' as const,
    minLeverage: 5,
    maxLeverage: 50,
    maxStopLossPct: 2,
    liquidation: false,
  };
  // AKEUSD #95: 5x quality leverage, ATR-fallback stop ~11 % away, $892 account.
  // One contract alone loses ~$69 (7.7 % of the account), so the trade must be refused outright.
  const entry = 0.0606,
    sl = entry * 0.886;
  const akeusd = sizeContracts(
    entry,
    sl,
    { equity: 892, contractValue: 10_000, tickSize: 0.000001, cfg: q },
    0,
    0,
  );
  assert.equal(akeusd.qty, 0);
  assert.match(String(akeusd.reason), /max stop-loss cap/);
  // uncapped, the same trade really did risk over half the account (it lost $480 of $892)
  const uncapped = sizeContracts(
    entry,
    sl,
    { equity: 892, contractValue: 10_000, tickSize: 0.000001, cfg: { ...q, maxStopLossPct: 0 } },
    0,
    0,
  );
  assert.ok(
    Math.abs(entry - sl) * 10_000 * uncapped.qty > 892 * 0.4,
    'uncapped sizing really was that dangerous',
  );
  // a normal 2 % stop is sized DOWN to the cap rather than refused
  const sized = sizeContracts(100, 98, { equity: 1000, contractValue: 0.001, tickSize: 0.5, cfg: q }, 0, 100);
  assert.equal(sized.qty, 10_000); // 1000 × 2 % / (2 × 0.001) — not the 500,000 the leverage alone would buy
  assert.ok(Math.abs(100 - 98) * 0.001 * sized.qty <= 1000 * 0.02 + 1e-9);
  // risk mode is capped too
  const riskMode = sizeContracts(
    100,
    90,
    {
      equity: 1000,
      contractValue: 0.001,
      tickSize: 0.5,
      cfg: { ...q, sizingMode: 'risk', riskPerTradePct: 10 },
    },
    0,
  );
  assert.ok(
    Math.abs(100 - 90) * 0.001 * riskMode.qty <= 1000 * 0.02 + 1e-9,
    'riskPerTradePct above the cap is clamped',
  );
});

test('trailing stop follows the peak, never loosens, and cannot be hit by the bar that raised it', () => {
  const cfg = {
    ...DEFAULT_CONFIG.paper,
    slippageBps: 0,
    feeRatePct: 0,
    makerFeeRatePct: 0,
    liquidation: false,
    breakEvenAfterTp1: false,
    trailAfterR: 1,
    trailDistanceR: 1,
    tpSplit: [0, 0, 1] as [number, number, number],
  };
  const pos = openPosition({
    id: 1,
    scannerId: 's',
    scannerName: 's',
    symbol: 'BTCUSD',
    tf: '15m',
    side: 'long',
    qty: 10,
    contractValue: 1,
    entryPrice: 100,
    at: 0,
    sl: 95,
    tp: [130],
    riskAmount: 50,
    levelsSource: 'script',
    signalId: null,
    cfg,
    bt: true,
  });
  assert.equal(pos.sl, 95, 'risk is 5, so 1R = 5');

  // a bar that reaches +2R must not also be stopped out by the stop that same bar raises
  const fills = applyBar(pos, { time: 1, high: 110, low: 99, close: 109 }, cfg);
  assert.equal(fills.length, 0);
  assert.equal(pos.sl, 105, 'stop trails 1R behind the +2R peak');
  assert.equal(pos.breakEven, true, 'a stop above entry counts as protected');

  // a weaker bar cannot pull the stop back down
  applyBar(pos, { time: 2, high: 106, low: 105.5, close: 106 }, cfg);
  assert.equal(pos.sl, 105, 'the trail never moves against the position');

  // and the stop does fire on a later bar
  const out = applyBar(pos, { time: 3, high: 106, low: 104, close: 104 }, cfg);
  assert.equal(out.length, 1);
  assert.equal(out[0].price, 105);
  assert.equal(pos.status, 'closed');
});

test('trailing does nothing before the arming threshold, and is off by default', () => {
  const base = {
    ...DEFAULT_CONFIG.paper,
    slippageBps: 0,
    feeRatePct: 0,
    makerFeeRatePct: 0,
    liquidation: false,
    breakEvenAfterTp1: false,
  };
  const make = (cfg: typeof base) =>
    openPosition({
      id: 1,
      scannerId: 's',
      scannerName: 's',
      symbol: 'BTCUSD',
      tf: '15m',
      side: 'long',
      qty: 10,
      contractValue: 1,
      entryPrice: 100,
      at: 0,
      sl: 95,
      tp: [130],
      riskAmount: 50,
      levelsSource: 'script',
      signalId: null,
      cfg,
      bt: true,
    });
  const armed = { ...base, trailAfterR: 2, trailDistanceR: 1 };
  const p = make(armed);
  applyBar(p, { time: 1, high: 107, low: 99, close: 107 }, armed); // +1.4R: below the 2R threshold
  assert.equal(p.sl, 95, 'the stop stays put until the trade has shown 2R');
  assert.equal(DEFAULT_CONFIG.paper.trailAfterR, 0, 'trailing ships disabled');
  const q = make(base);
  applyBar(q, { time: 1, high: 120, low: 99, close: 120 }, base);
  assert.equal(q.sl, 95, 'with trailing off the stop never moves');
});

test('a short trails downward', () => {
  const cfg = {
    ...DEFAULT_CONFIG.paper,
    slippageBps: 0,
    feeRatePct: 0,
    makerFeeRatePct: 0,
    liquidation: false,
    breakEvenAfterTp1: false,
    trailAfterR: 1,
    trailDistanceR: 1,
    tpSplit: [0, 0, 1] as [number, number, number],
  };
  const pos = openPosition({
    id: 1,
    scannerId: 's',
    scannerName: 's',
    symbol: 'BTCUSD',
    tf: '15m',
    side: 'short',
    qty: 10,
    contractValue: 1,
    entryPrice: 100,
    at: 0,
    sl: 105,
    tp: [70],
    riskAmount: 50,
    levelsSource: 'script',
    signalId: null,
    cfg,
    bt: true,
  });
  applyBar(pos, { time: 1, high: 101, low: 90, close: 91 }, cfg);
  assert.equal(pos.sl, 95, 'stop trails 1R above the -2R low');
});

test('a profit floor banks a small gain without capping the runner', () => {
  const c = {
    ...DEFAULT_CONFIG.paper,
    slippageBps: 0,
    feeRatePct: 0,
    makerFeeRatePct: 0,
    liquidation: false,
    breakEvenAfterTp1: false,
    floorAtR: 0.5,
    floorKeepR: 0.25,
    tpSplit: [0, 0, 1] as [number, number, number],
  };
  const pos = openPosition({
    id: 1,
    scannerId: 's',
    scannerName: 's',
    symbol: 'BTCUSD',
    tf: '15m',
    side: 'long',
    qty: 10,
    contractValue: 1,
    entryPrice: 100,
    at: 0,
    sl: 95,
    tp: [200],
    riskAmount: 50,
    levelsSource: 'script',
    signalId: null,
    cfg: c,
    bt: true,
  });
  applyBar(pos, { time: 60_000, high: 102, low: 99.5, close: 102 }, c); // +0.4R: below the floor
  assert.equal(pos.sl, 95, 'the floor is not armed yet');
  applyBar(pos, { time: 120_000, high: 103, low: 101, close: 103 }, c); // +0.6R: arms
  assert.equal(pos.sl, 101.25, 'stop moves to +0.25R and banks it');
  applyBar(pos, { time: 180_000, high: 130, low: 102, close: 130 }, c); // +6R
  assert.equal(pos.sl, 101.25, 'the floor does not keep tightening, so the runner is not capped');
});

// ARIA paper #10646: the decimal +0.5R price became 0.4999999999999946 in JS.
const decimalTrailCases = [
  { side: 'long' as const, entry: 0.13977, stop: 0.13719, boundary: 0.14106 },
  { side: 'short' as const, entry: 0.1397, stop: 0.14228, boundary: 0.13841 },
];
for (const sample of decimalTrailCases) {
  for (const protection of ['floor', 'trail'] as const) {
    for (const path of ['backtest candle', 'live candle', 'tape'] as const) {
      test(`${sample.side} ${protection} activates at the decimal R boundary on ${path}`, () => {
        const c = {
          ...cfg,
          breakEvenAfterTp1: false,
          trailAfterR: protection === 'trail' ? 0.5 : 0,
          floorAtR: protection === 'floor' ? 0.5 : 0,
          floorKeepR: 0.25,
          trailGiveBackPct: 10,
          trailSteps: [],
          trailStall: undefined,
        };
        const make = () =>
          openPosition({
            ...pos(sample.side),
            entryPrice: sample.entry,
            sl: sample.stop,
            tp: [],
            at: 0,
            cfg: c,
          });
        const p = make(),
          dir = sample.side === 'long' ? 1 : -1;
        const risk = Math.abs(sample.entry - sample.stop);
        assert.ok(
          ((sample.boundary - sample.entry) * dir) / risk < 0.5,
          'fixture reproduces the rounding miss',
        );
        const advance = (price: number, time: number) => {
          if (path === 'tape') return applyTrade(p, { time, price, qty: 1 }, c);
          const open = time >= 180_000 ? sample.boundary : sample.entry;
          const bar = { time, open, high: Math.max(open, price), low: Math.min(open, price), close: price };
          return path === 'live candle' ? applyLiveBar(p, bar, c, time + 1) : applyBar(p, bar, c);
        };
        assert.equal(advance(sample.boundary - dir * 0.00001, 60_000).length, 0);
        assert.equal(p.sl, sample.stop, 'one real price tick below the threshold must not arm protection');
        assert.equal(
          advance(sample.boundary, 120_000).length,
          0,
          'the event raising a stop cannot trigger that stop',
        );
        const expected = sample.entry + dir * risk * (protection === 'floor' ? 0.25 : 0.45);
        assert.ok(Math.abs(p.sl! - expected) < 1e-14, `expected ${expected}, got ${p.sl}`);
        assert.equal(p.breakEven, true);
        // A later event actually triggers the new stop; do not merely check a stored flag.
        const exit = sample.entry + dir * risk * 0.2;
        const fills =
          path === 'tape' ? applyTrade(p, { time: 180_000, price: exit }, c) : advance(exit, 180_000);
        assert.equal(fills.length, 1);
        assert.equal(fills[0].reason, 'trail');
        assert.ok(fills[0].pnl > 0, 'the later retracement closes on the profitable side of entry');
        assert.equal(p.status, 'closed');
      });
    }
  }
}

test('profit protection does not round a genuinely sub-threshold R up to the threshold', () => {
  for (const sample of decimalTrailCases) {
    const c = { ...cfg, trailAfterR: 0.5, floorAtR: 0.5, floorKeepR: 0.25, trailGiveBackPct: 10 };
    const p = openPosition({
      ...pos(sample.side),
      entryPrice: sample.entry,
      sl: sample.stop,
      tp: [],
      at: 0,
      cfg: c,
    });
    const dir = sample.side === 'long' ? 1 : -1;
    trailStop(p, sample.entry + dir * Math.abs(sample.entry - sample.stop) * (0.5 - 1e-8), c);
    assert.equal(p.sl, sample.stop, 'a difference 100 times the rounding tolerance is still below threshold');
  }
});

test('stepped giveback recognizes numerical boundaries without tightening early', () => {
  const c = {
    ...cfg,
    trailGiveBackPct: 10,
    trailSteps: [
      [2, 8],
      [4, 6],
    ] as Array<[number, number]>,
    trailStall: { minutes: 45, factor: 0.6 },
  };
  assert.equal(giveBackPct(2 - 1e-14, c), 8);
  assert.equal(giveBackPct(4 - 1e-14, c), 6);
  assert.equal(giveBackPct(2 - 1e-8, c), 10);
  assert.equal(giveBackPct(4 - 1e-8, c), 8);
  assert.ok(Math.abs(giveBackPct(4 - 1e-14, c, 45) - 3.6) < 1e-12);
});

test('restored and late-enabled trails use their own eligible peak at numerical boundaries', () => {
  const c = {
    ...cfg,
    trailAfterR: 0.5,
    floorAtR: 0.5,
    floorKeepR: 0.25,
    trailGiveBackPct: 10,
    trailSteps: [],
    trailStall: undefined,
  };
  const sample = decimalTrailCases[0];
  const p = openPosition({ ...pos(), entryPrice: sample.entry, sl: sample.stop, tp: [], at: 0, cfg: c });
  p.peakR = 0.4999999999999946;
  p.peakAt = 60_000;
  const restored = JSON.parse(JSON.stringify(p));
  trailStop(restored, 0.141, c, undefined, 120_000);
  assert.ok(restored.sl > restored.entryPrice, 'the persisted boundary peak remains eligible after restart');
  const late = JSON.parse(JSON.stringify(p));
  late.peakR = 5;
  late.trailOff = true;
  trailStop(late, 0.14, c, undefined, 120_000);
  assert.equal(late.sl, sample.stop, 'enabling protection cannot reuse a peak from when protection was off');
  trailStop(late, sample.boundary, c, undefined, 180_000);
  assert.ok(late.sl > late.entryPrice, 'a fresh boundary crossing after enablement does protect the trade');
});

test('proportional give-back is tight when small and loose when running', () => {
  const c = {
    ...DEFAULT_CONFIG.paper,
    slippageBps: 0,
    feeRatePct: 0,
    makerFeeRatePct: 0,
    liquidation: false,
    breakEvenAfterTp1: false,
    trailAfterR: 0.5,
    trailDistanceR: 0,
    trailGiveBackPct: 40,
    tpSplit: [0, 0, 1] as [number, number, number],
  };
  const pos = openPosition({
    id: 1,
    scannerId: 's',
    scannerName: 's',
    symbol: 'BTCUSD',
    tf: '15m',
    side: 'long',
    qty: 10,
    contractValue: 1,
    entryPrice: 100,
    at: 0,
    sl: 95,
    tp: [200],
    riskAmount: 50,
    levelsSource: 'script',
    signalId: null,
    cfg: c,
    bt: true,
  });
  applyBar(pos, { time: 60_000, high: 103, low: 99, close: 103 }, c); // peak 0.6R → keep 60% = 0.36R
  assert.ok(Math.abs(pos.sl! - 101.8) < 1e-9, `kept 0.36R, got ${pos.sl}`);
  applyBar(pos, { time: 120_000, high: 125, low: 102, close: 125 }, c); // peak 5R → keep 3R
  assert.ok(Math.abs(pos.sl! - 115) < 1e-9, `kept 3R, got ${pos.sl}`);
});

test('the time stop closes a trade that never got going, and spares one that did', () => {
  const c = {
    ...DEFAULT_CONFIG.paper,
    slippageBps: 0,
    feeRatePct: 0,
    makerFeeRatePct: 0,
    liquidation: false,
    breakEvenAfterTp1: false,
    staleBars: 4,
    staleMinR: 1,
    tpSplit: [0, 0, 1] as [number, number, number],
  };
  const make = () =>
    openPosition({
      id: 1,
      scannerId: 's',
      scannerName: 's',
      symbol: 'BTCUSD',
      tf: '15m',
      side: 'long',
      qty: 10,
      contractValue: 1,
      entryPrice: 100,
      at: 0,
      sl: 95,
      tp: [200],
      riskAmount: 50,
      levelsSource: 'script',
      signalId: null,
      cfg: c,
      bt: true,
    });
  const dull = make();
  applyBar(dull, { time: 3 * 900_000, high: 101, low: 99.5, close: 100.5 }, c);
  assert.equal(dull.status, 'open', 'not yet old enough');
  const out = applyBar(dull, { time: 4 * 900_000, high: 101, low: 99.5, close: 100.5 }, c);
  assert.equal(out.at(-1)?.reason, 'stale');
  assert.equal(dull.status, 'closed');

  const runner = make();
  applyBar(runner, { time: 900_000, high: 106, low: 99.5, close: 106 }, c); // peak 1.2R
  applyBar(runner, { time: 5 * 900_000, high: 106, low: 103, close: 104 }, c);
  assert.equal(runner.status, 'open', 'a trade that reached the threshold is left alone');
  assert.equal(DEFAULT_CONFIG.paper.staleBars, 0, 'the time stop ships disabled');
});

test('the volatility trail measures its distance in current ATR, not in entry risk', () => {
  const c = {
    ...DEFAULT_CONFIG.paper,
    slippageBps: 0,
    feeRatePct: 0,
    makerFeeRatePct: 0,
    liquidation: false,
    breakEvenAfterTp1: false,
    trailAfterR: 1,
    trailAtrMult: 3,
    tpSplit: [0, 0, 1] as [number, number, number],
  };
  const mk = () =>
    openPosition({
      id: 1,
      scannerId: 's',
      scannerName: 's',
      symbol: 'BTCUSD',
      tf: '15m',
      side: 'long',
      qty: 10,
      contractValue: 1,
      entryPrice: 100,
      at: 0,
      sl: 95,
      tp: [300],
      riskAmount: 50,
      levelsSource: 'script',
      signalId: null,
      cfg: c,
      bt: true,
    });

  // calm market: ATR 1 -> the stop sits 3 points under the peak
  const calm = mk();
  applyBar(calm, { time: 1, high: 120, low: 99, close: 119 }, c, 1);
  assert.equal(calm.sl, 117, `calm trail, got ${calm.sl}`);

  // same peak, noisy market: ATR 5 -> the stop gives the trade 15 points of room
  const noisy = mk();
  applyBar(noisy, { time: 1, high: 120, low: 99, close: 119 }, c, 5);
  assert.equal(noisy.sl, 105, `noisy trail, got ${noisy.sl}`);

  // it still never loosens
  applyBar(noisy, { time: 2, high: 121, low: 110, close: 111 }, c, 20);
  assert.equal(noisy.sl, 105, 'a volatility spike must not pull the stop back down');

  // and with no ATR supplied it falls back to the R-based rule rather than doing nothing
  const noAtr = mk();
  applyBar(noAtr, { time: 1, high: 120, low: 99, close: 119 }, { ...c, trailDistanceR: 1 }, undefined);
  assert.equal(noAtr.sl, 115, `fallback trail, got ${noAtr.sl}`);
  assert.equal(DEFAULT_CONFIG.paper.trailAtrMult, 0, 'ships disabled');

  // the live 1m path hands the ATR through, so live trails exactly like the backtest
  const live = openPosition({
    id: 2,
    scannerId: 's',
    scannerName: 's',
    symbol: 'BTCUSD',
    tf: '15m',
    side: 'long',
    qty: 10,
    contractValue: 1,
    entryPrice: 100,
    at: 0,
    sl: 95,
    tp: [300],
    riskAmount: 50,
    levelsSource: 'script',
    signalId: null,
    cfg: c,
    bt: false,
  });
  applyLiveBar(live, { time: 60_000, high: 120, low: 99, close: 119 }, c, 120_000, 5);
  assert.equal(live.sl, 105, `live ATR trail, got ${live.sl}`);
});

test('a reversal only banks the trade once it is actually ahead', () => {
  const base = {
    ...DEFAULT_CONFIG.paper,
    slippageBps: 0,
    feeRatePct: 0,
    makerFeeRatePct: 0,
    liquidation: false,
    allowReversal: true,
  };
  const pos = openPosition({
    id: 1,
    scannerId: 's',
    scannerName: 's',
    symbol: 'BTCUSD',
    tf: '15m',
    side: 'long',
    qty: 10,
    contractValue: 1,
    entryPrice: 100,
    at: 0,
    sl: 95,
    tp: [130],
    riskAmount: 50,
    levelsSource: 'script',
    signalId: null,
    cfg: base,
    bt: true,
  });

  // risk is 5 points on 10 contracts, so 1R = 50 and each point of price is 0.2R
  assert.equal(openR(pos, 100), 0);
  assert.equal(openR(pos, 102), 0.4);
  assert.equal(openR(pos, 97), -0.6);

  // default: every opposite signal reverses, win or lose
  assert.equal(reversalAllowed(pos, 97, base), true);

  // with a threshold, a losing position is left to its stop and a winning one is banked
  const gated = { ...base, reversalMinR: 0.25 };
  assert.equal(reversalAllowed(pos, 97, gated), false, 'underwater: hold it');
  assert.equal(reversalAllowed(pos, 100.5, gated), false, 'barely ahead: still below the threshold');
  assert.equal(reversalAllowed(pos, 102, gated), true, 'ahead by 0.4R: bank it');

  // and the switch that turns reversals off entirely still wins
  assert.equal(reversalAllowed(pos, 102, { ...gated, allowReversal: false }), false);
  assert.equal(DEFAULT_CONFIG.paper.reversalMinR, 0, 'ships as today’s behaviour');
});

test('tape prints advance the profit floor and the trail, from the next print on', () => {
  const c = {
    ...cfg,
    fillSource: 'tape' as const,
    breakEvenAfterTp1: false,
    trailAfterR: 1.5,
    trailGiveBackPct: 40,
    floorAtR: 1,
    floorKeepR: 0.5,
    tpSplit: [0, 0, 1] as [number, number, number],
  };
  const p = openPosition({
    id: 9,
    scannerId: 's',
    scannerName: 's',
    symbol: 'BTCUSD',
    tf: '15m',
    side: 'long',
    qty: 10,
    contractValue: 1,
    entryPrice: 100,
    at: 1000,
    sl: 95,
    tp: [130],
    riskAmount: 50,
    levelsSource: 'script',
    signalId: null,
    cfg: c,
    bt: false,
  });
  applyTrade(p, { time: 2000, price: 106, qty: 1 }, c); // +1.2R: the floor locks +0.5R
  assert.equal(p.sl, 102.5);
  applyTrade(p, { time: 3000, price: 110, qty: 1 }, c); // +2R: keep 60% of the peak
  assert.equal(p.sl, 106);
  const out = applyTrade(p, { time: 4000, price: 105.9, qty: 1 }, c); // falls through the raised stop
  assert.equal(out[0]?.reason, 'trail', 'a stop that sat in profit is a trail exit, not a break-even');
  assert.equal(p.status, 'closed');
});

test('with depth impact, the loss at the stop stays within the risk budget and the stop cap', () => {
  const c = {
    ...cfg,
    sizingMode: 'risk' as const,
    riskPerTradePct: 2,
    maxStopLossPct: 2,
    maxLeverage: 10,
    depthUsdPerBp: 10,
    liquidation: false,
  };
  for (const [entry, sl] of [
    [100, 95],
    [100, 105],
    [100, 99],
  ] as const) {
    const sz = sizeContracts(entry, sl, {
      equity: 1000,
      availableMargin: 1000,
      contractValue: 1,
      tickSize: 0.25,
      cfg: c,
    });
    assert.ok(sz.qty >= 1);
    const p = openPosition({
      id: 3,
      scannerId: 's',
      scannerName: 's',
      symbol: 'X',
      tf: '15m',
      side: sl < entry ? 'long' : 'short',
      qty: sz.qty,
      contractValue: 1,
      entryPrice: entry,
      at: 1,
      sl,
      tp: [entry * 2],
      riskAmount: sz.riskAmount,
      levelsSource: 'script',
      signalId: null,
      cfg: c,
      bt: true,
      marginLeverage: sz.marginLeverage,
    });
    fillExit(p, sl, p.qtyOpen, 'sl', 2, c, true);
    const loss = -(p.realizedPnl - p.fees);
    assert.ok(loss <= 20 + 1e-9, `entry ${entry} stop ${sl}: lost ${loss} on a 20 budget`);
    assert.ok(Math.abs(loss - sz.riskAmount) < 1e-6, 'the reported risk is the loss the fills produce');
  }
});

test('Scalper Offer: no closing fee inside the window (30 min BTC/ETH, 15 min others), never on liquidation', () => {
  const on = {
    ...cfg,
    feeRatePct: 0.05,
    feeTaxPct: 18,
    scalperOffer: {
      enabled: true,
      joinedAt: 0,
      majors: ['BTCUSD', 'ETHUSD'],
      majorsMinutes: 30,
      othersMinutes: 15,
      excluded: ['PAXGUSD'],
    },
  };
  const pos = (symbol: string) =>
    openPosition({
      id: 1,
      scannerId: 's',
      scannerName: 's',
      symbol,
      tf: '15m',
      side: 'long',
      qty: 10,
      contractValue: 1,
      entryPrice: 100,
      at: 0,
      sl: 95,
      tp: [300],
      riskAmount: 50,
      levelsSource: 'script',
      signalId: null,
      cfg: on,
      bt: false,
    });
  const MIN = 60_000;
  assert.equal(
    fillExit(pos('BTCUSD'), 101, 10, 'be', 25 * MIN, on, false).fee,
    0,
    'BTC closed at 25 min: free',
  );
  assert.ok(
    fillExit(pos('BTCUSD'), 101, 10, 'be', 31 * MIN, on, false).fee > 0,
    'BTC closed at 31 min: charged',
  );
  assert.equal(
    fillExit(pos('SOLUSD'), 101, 10, 'be', 14 * MIN, on, false).fee,
    0,
    'alt closed at 14 min: free',
  );
  assert.ok(
    fillExit(pos('SOLUSD'), 101, 10, 'be', 16 * MIN, on, false).fee > 0,
    'alt closed at 16 min: charged',
  );
  assert.ok(
    fillExit(pos('PAXGUSD'), 101, 10, 'be', 1 * MIN, on, false).fee > 0,
    'excluded contract: charged',
  );
  assert.equal(closingFeeWaived(pos('BTCUSD'), MIN, 'liquidation', on), false);
  assert.equal(closingFeeWaived(pos('BTCUSD'), MIN, 'be', cfg), false, 'off unless the account opted in');
  // the backtest fills at the signal bar close, so the window starts there, not at the bar open
  const bt = openPosition({
    id: 2,
    scannerId: 's',
    scannerName: 's',
    symbol: 'SOLUSD',
    tf: '15m',
    side: 'long',
    qty: 10,
    contractValue: 1,
    entryPrice: 100,
    at: 0,
    openedAt: 15 * MIN,
    sl: 95,
    tp: [300],
    riskAmount: 50,
    levelsSource: 'script',
    signalId: null,
    cfg: on,
    bt: true,
  });
  assert.equal(fillExit(bt, 101, 10, 'be', 29 * MIN, on, false).fee, 0);
});

test('the fee filter can be stricter on chosen markets', () => {
  const c = {
    ...DEFAULT_CONFIG.paper,
    feeRatePct: 0.05,
    feeTaxPct: 18,
    minRiskFeeRatio: 4,
    minRiskFeeRatioBySymbol: { BTCUSD: 8 },
  };
  // a 0.6% stop: 5× the 0.118% round trip — passes 4×, fails 8×
  assert.equal(checkRiskVsFees(100, 99.4, c, 'SOLUSD'), null);
  assert.ok(checkRiskVsFees(100, 99.4, c, 'BTCUSD'));
  assert.equal(checkRiskVsFees(100, 99.4, c), null, 'no symbol: the global ratio');
});

test('the trend exit takes what is there when a profitable trade turns, and leaves the rest alone', () => {
  const c = {
    ...cfg,
    trailAfterR: 1.5,
    trailGiveBackPct: 40,
    floorAtR: 1,
    floorKeepR: 0.5,
    trendExit: { enabled: true, emaLen: 20, minR: 1 },
    tpSplit: [0, 0, 1] as [number, number, number],
  };
  const mk = () =>
    openPosition({
      id: 1,
      scannerId: 's',
      scannerName: 's',
      symbol: 'BTCUSD',
      tf: '15m',
      side: 'long',
      qty: 10,
      contractValue: 1,
      entryPrice: 100,
      at: 0,
      sl: 95,
      tp: [130],
      riskAmount: 50,
      levelsSource: 'script',
      signalId: null,
      cfg: c,
      bt: true,
    });

  // a trade that has been +1.4R and whose 15m trend turns down is closed at the market price
  const turned = mk();
  applyBar(turned, { time: 1, high: 107, low: 100, close: 106 }, c); // peak 1.4R
  const fill = trendExit(turned, -1, 104, 2, c);
  assert.equal(fill?.reason, 'trend');
  assert.equal(turned.status, 'closed');
  assert.ok(turned.realizedPnl - turned.fees > 0, 'it banks the profit that is there');

  // still trending: nothing happens, the trade keeps running to the far ceiling
  const running = mk();
  applyBar(running, { time: 1, high: 107, low: 100, close: 106 }, c);
  assert.equal(trendExit(running, 1, 106, 2, c), null);
  assert.equal(running.status, 'open');

  // not yet 1R ahead: a turn is ignored, the stop still does the work
  const early = mk();
  applyBar(early, { time: 1, high: 103, low: 100, close: 102 }, c); // peak 0.6R
  assert.equal(trendExit(early, -1, 101, 2, c), null);
  assert.equal(early.status, 'open');

  // a short is closed when the trend turns up
  const short = openPosition({
    id: 2,
    scannerId: 's',
    scannerName: 's',
    symbol: 'BTCUSD',
    tf: '15m',
    side: 'short',
    qty: 10,
    contractValue: 1,
    entryPrice: 100,
    at: 0,
    sl: 105,
    tp: [70],
    riskAmount: 50,
    levelsSource: 'script',
    signalId: null,
    cfg: c,
    bt: true,
  });
  applyBar(short, { time: 1, high: 100, low: 93, close: 94 }, c); // peak 1.4R
  assert.equal(trendExit(short, 1, 96, 2, c)?.reason, 'trend');

  // and it is off unless asked for
  const off = mk();
  applyBar(off, { time: 1, high: 107, low: 100, close: 106 }, c);
  assert.equal(
    trendExit(off, -1, 104, 2, { ...c, trendExit: { enabled: false, emaLen: 20, minR: 1 } }),
    null,
  );
  assert.equal(DEFAULT_CONFIG.paper.trendExit?.enabled, false, 'ships disabled');
});

test('trendSide reads the close against an EMA of closes', () => {
  const rising = Array.from({ length: 50 }, (_, i) => 100 + i);
  const falling = [...rising].reverse();
  assert.equal(trendSide(rising, 20), 1);
  assert.equal(trendSide(falling, 20), -1);
  assert.equal(trendSide([], 20), 1, 'no data: treated as up rather than triggering exits');
});

test('contract risk share exposes markets too coarse for the account to size', () => {
  const c = { ...cfg, riskPerTradePct: 1 };
  // AKEUSD: one contract is 10,000 tokens, a 1.5xATR stop is 0.0011, on 1,154 of equity
  assert.ok(
    Math.abs(contractRiskShare(0.0011, 10_000, 1154, c) - 0.953) < 0.01,
    'one contract is most of the budget',
  );
  // BTCUSD: one contract is 0.001 BTC, the same stop in dollars is a rounding error of the budget
  assert.ok(contractRiskShare(283, 0.001, 1154, c) < 0.03);
  // a bigger account makes the same market sizeable again
  assert.ok(contractRiskShare(0.0011, 10_000, 20_000, c) < 0.06);
  assert.equal(contractRiskShare(1, 1, 0, c), Infinity, 'no equity, no budget');
});

test('leverage is capped so the stop is always reached before liquidation', () => {
  const c = {
    ...cfg,
    liquidation: true,
    maintenanceMarginPct: 0.5,
    sizingMode: 'quality' as const,
    minLeverage: 5,
    maxLeverage: 50,
  };
  const entry = 0.05473,
    sl = 0.05292; // the MUBARAKUSD trade: a 3.31% stop
  assert.equal(leverageForScore(54, c), 29.3, 'score alone would ask for 29x');
  const lev = leverageForStop(entry, sl, 29.2, c);
  assert.ok(lev < 29.2 && lev > 20, `capped to ${lev}`);
  const liq = liquidationPrice('long', entry, lev, c)!;
  assert.ok(liq < sl, `liquidation ${liq} must sit below the stop ${sl}`);

  // shorts too, and a wide stop caps leverage harder than a tight one
  assert.ok(
    liquidationPrice('short', entry, leverageForStop(entry, entry * 1.0331, 29.2, c), c)! > entry * 1.0331,
  );
  assert.ok(leverageForStop(100, 90, 50, c) < leverageForStop(100, 99, 50, c));

  // a request that already leaves room is left alone, and the cap is off when liquidation is not modelled
  assert.equal(leverageForStop(100, 90, 5, c), 5);
  assert.equal(leverageForStop(entry, sl, 29.2, { ...c, liquidation: false }), 29.2);
});

test('the trend gate follows, fades, or stands aside', () => {
  assert.equal(trendGateReason('long', 1, 'follow'), null);
  assert.match(trendGateReason('long', -1, 'follow')!, /against the trend/);
  assert.match(trendGateReason('short', 1, 'follow')!, /against the trend/);
  assert.equal(trendGateReason('short', -1, 'follow'), null);
  // a dip-buyer wants the opposite test
  assert.equal(trendGateReason('long', -1, 'fade'), null);
  assert.match(trendGateReason('long', 1, 'fade')!, /fades it/);
  // no opinion without enough history, and none at all when off
  assert.equal(trendGateReason('long', undefined, 'follow'), null);
  assert.equal(trendGateReason('long', -1, 'off'), null);
});

test('a higher-timeframe trend never reads a bar that has not closed', () => {
  // 15m bars inside 1h buckets: the first hour falls hard, the second rallies hard
  const bars = Array.from({ length: 48 }, (_, i) => ({
    time: i * 900_000,
    close: i < 24 ? 100 - i : 76 + (i - 24) * 4,
  }));
  const htf = higherTrend(bars, 900_000, 3_600_000, 4);
  // inside the very first bucket nothing has closed yet, so the gate has no opinion
  assert.equal(htf[0], undefined);
  assert.equal(htf[3], undefined);
  // the rally starts at bar 24; the bars inside that first rallying hour can only see the falling
  // hour before it, so they must still read "down" however far price has run within the bucket
  assert.equal(htf[25], -1, 'reading the forming bucket would already call this up');
  assert.ok(
    htf.slice(30).some((v) => v === 1),
    'once rallying hours have closed the trend turns up',
  );
  // a same-timeframe trend has no such lag
  const own = trendPerBar(bars, 4);
  assert.equal(own[25], 1);
});

test('a market can override the exit policy without touching the global one', () => {
  const base = {
    ...cfg,
    floorAtR: 1,
    floorKeepR: 0.5,
    trailAfterR: 1.5,
    trailGiveBackPct: 40,
    exitBySymbol: { AKEUSD: { floorAtR: 0.5, floorKeepR: 0 }, ZECUSD: { trailGiveBackPct: 20 } },
  };
  assert.equal(exitConfigFor(base, 'BTCUSD').floorAtR, 1, 'unlisted markets keep the global policy');
  const ake = exitConfigFor(base, 'AKEUSD');
  assert.equal(ake.floorAtR, 0.5);
  assert.equal(ake.floorKeepR, 0);
  assert.equal(ake.trailAfterR, 1.5, 'keys not overridden still come from the global policy');
  assert.equal(exitConfigFor(base, 'ZECUSD').trailGiveBackPct, 20);
  assert.equal(base.floorAtR, 1, 'the global policy is not mutated');

  // and the override actually moves the stop: break even at +0.5R instead of +0.5R locked at +1R
  const p = openPosition({
    id: 1,
    scannerId: 's',
    scannerName: 's',
    symbol: 'AKEUSD',
    tf: '15m',
    side: 'long',
    qty: 10,
    contractValue: 1,
    entryPrice: 100,
    at: 0,
    sl: 90,
    tp: [130],
    riskAmount: 100,
    levelsSource: 'script',
    signalId: null,
    cfg: ake,
    bt: true,
  });
  trailStop(p, 105, ake); // +0.5R
  assert.equal(p.sl, 100, 'the stop is at break even');
  const q = openPosition({
    id: 2,
    scannerId: 's',
    scannerName: 's',
    symbol: 'BTCUSD',
    tf: '15m',
    side: 'long',
    qty: 10,
    contractValue: 1,
    entryPrice: 100,
    at: 0,
    sl: 90,
    tp: [130],
    riskAmount: 100,
    levelsSource: 'script',
    signalId: null,
    cfg: base,
    bt: true,
  });
  trailStop(q, 105, base);
  assert.equal(q.sl, 90, 'the global policy has not armed at +0.5R');
});

test('the trail gives back less as a trade grows, and tightens when it stalls', () => {
  const c = {
    ...cfg,
    trailGiveBackPct: 40,
    trailSteps: [
      [2, 30],
      [4, 20],
    ] as Array<[number, number]>,
    trailStall: { minutes: 30, factor: 0.5 },
  };
  assert.equal(giveBackPct(1, c), 40, 'below the first step it is the flat percentage');
  assert.equal(giveBackPct(2, c), 30);
  assert.equal(giveBackPct(3.9, c), 30);
  assert.equal(giveBackPct(4, c), 20, 'a large runner is protected harder');
  // a trade that has stopped making highs is tightened by the stall factor
  assert.equal(giveBackPct(1, c, 29), 40);
  assert.equal(giveBackPct(1, c, 30), 20);
  assert.equal(giveBackPct(4, c, 60), 10);
  // both are off by default, so nothing changes for a configuration that does not set them
  assert.equal(giveBackPct(5, { ...cfg, trailGiveBackPct: 40 }, 999), 40);

  // and it moves a real stop: 3R peak, stepped give-back of 30% keeps 2.1R rather than 1.8R
  const mk = (over: Partial<typeof c>) =>
    openPosition({
      id: 1,
      scannerId: 's',
      scannerName: 's',
      symbol: 'BTCUSD',
      tf: '15m',
      side: 'long',
      qty: 10,
      contractValue: 1,
      entryPrice: 100,
      at: 0,
      sl: 90,
      tp: [200],
      riskAmount: 100,
      levelsSource: 'script',
      signalId: null,
      cfg: { ...c, ...over },
      bt: true,
    });
  const stepped = mk({});
  trailStop(stepped, 130, { ...c, trailAfterR: 1 }, undefined, 0);
  const flat = mk({ trailSteps: [] });
  trailStop(flat, 130, { ...c, trailAfterR: 1, trailSteps: [] }, undefined, 0);
  assert.ok(stepped.sl! > flat.sl!, `stepped ${stepped.sl} should protect more than flat ${flat.sl}`);
  assert.equal(Math.round(stepped.sl!), 121);
  assert.equal(Math.round(flat.sl!), 118);
});

test('exit rules layer: the fleet, then the market, then the scanner', () => {
  const base = {
    ...cfg,
    floorAtR: 1,
    floorKeepR: 0.5,
    trailAfterR: 1.5,
    tpSplit: [0, 0, 1] as [number, number, number],
    exitBySymbol: { AKEUSD: { trailAfterR: 1.5, floorAtR: 0.75 } },
  };
  const scanner = { tpSplit: [0.5, 0.3, 0.2] as [number, number, number], trailAfterR: 1 };

  // nothing set: the fleet's policy
  assert.equal(exitConfigFor(base, 'BTCUSD').trailAfterR, 1.5);
  // the market speaks
  assert.equal(exitConfigFor(base, 'AKEUSD').floorAtR, 0.75);
  // the scanner speaks louder, and only about what it names
  const both = exitConfigFor(base, 'AKEUSD', scanner);
  assert.equal(both.trailAfterR, 1, 'the scanner overrides the market');
  assert.equal(both.floorAtR, 0.75, 'what the scanner is silent about still comes from the market');
  assert.equal(both.floorKeepR, 0.5, 'and the rest from the fleet');
  assert.deepEqual(both.tpSplit, [0.5, 0.3, 0.2]);
  // nothing is mutated
  assert.equal(base.trailAfterR, 1.5);
  assert.deepEqual(base.tpSplit, [0, 0, 1]);
});

test('the early stall takes what is there when a small winner stops moving', () => {
  const c = { ...cfg, floorAtR: 1, earlyStall: { minR: 0.3, maxR: 1, minutes: 30 } };
  const mk = () =>
    openPosition({
      id: 1,
      scannerId: 's',
      scannerName: 's',
      symbol: 'BTCUSD',
      tf: '15m',
      side: 'long',
      qty: 10,
      contractValue: 1,
      entryPrice: 100,
      at: 0,
      sl: 90,
      tp: [130],
      riskAmount: 100,
      levelsSource: 'script',
      signalId: null,
      cfg: c,
      bt: true,
    });

  // peaked at +0.5R and stalled: closed at market
  const p = mk();
  p.peakR = 0.5;
  p.peakAt = 0;
  assert.equal(earlyStallExit(p, 104, 29 * 60_000, c), null, 'not yet stalled');
  const f = earlyStallExit(p, 104, 30 * 60_000, c);
  assert.ok(f && f.reason === 'stalled');
  assert.equal(p.status, 'closed');

  // too small to bother with, and large enough that the floor already protects it
  const small = mk();
  small.peakR = 0.2;
  small.peakAt = 0;
  assert.equal(earlyStallExit(small, 102, 60 * 60_000, c), null);
  const big = mk();
  big.peakR = 1.4;
  big.peakAt = 0;
  assert.equal(earlyStallExit(big, 112, 60 * 60_000, c), null, 'above maxR the trail has it');

  // off unless configured
  const off = mk();
  off.peakR = 0.5;
  off.peakAt = 0;
  assert.equal(earlyStallExit(off, 104, 60 * 60_000, { ...cfg }), null);
});

test('a bar that reaches both the stop and a target is resolved pessimistically by default', () => {
  const mk = (order?: 'stop-first' | 'target-first') =>
    openPosition({
      id: 1,
      scannerId: 's',
      scannerName: 's',
      symbol: 'BTCUSD',
      tf: '15m',
      side: 'long',
      qty: 10,
      contractValue: 1,
      entryPrice: 100,
      at: 0,
      sl: 95,
      tp: [110, 120, 130],
      riskAmount: 50,
      levelsSource: 'script',
      signalId: null,
      cfg: {
        ...cfg,
        tpSplit: [0.5, 0.3, 0.2] as [number, number, number],
        breakEvenAfterTp1: false,
        barOrder: order,
      },
      bt: true,
    });
  const bar = { time: 1, high: 112, low: 94, close: 96 }; // reaches TP1 and the stop in one minute

  const pessimistic = mk();
  const a = applyBar(pessimistic, bar, {
    ...cfg,
    tpSplit: [0.5, 0.3, 0.2] as [number, number, number],
    breakEvenAfterTp1: false,
  });
  assert.equal(a[0].reason, 'sl', 'the default books the stop and nothing else');
  assert.equal(a.length, 1);

  const optimistic = mk('target-first');
  const b = applyBar(optimistic, bar, {
    ...cfg,
    tpSplit: [0.5, 0.3, 0.2] as [number, number, number],
    breakEvenAfterTp1: false,
    barOrder: 'target-first',
  });
  assert.equal(b[0].reason, 'tp1', 'the optimistic reading takes the target first');
  assert.equal(b[1].reason, 'sl', 'and the stop takes what is left');
});

test('a fallback stop too tight for fees is widened rather than refused', () => {
  const c = {
    ...cfg,
    fallbackAtrSl: 1,
    minRiskFeeRatio: 4,
    feeRatePct: 0.05,
    feeTaxPct: 18,
    widenStopToFee: true,
  };
  const req = { side: 'long' as const, price: 100, sl: undefined, tp: [], atr: 0.05 }; // 1xATR = 0.05%, far too tight

  const refused = resolveLevels(req, { ...c, widenStopToFee: false }, 0.01);
  assert.ok(!('error' in refused));
  assert.ok(
    checkRiskVsFees(100, (refused as any).sl, { ...c, widenStopToFee: false }),
    'the narrow stop is refused by the fee filter',
  );

  const widened = resolveLevels(req, c, 0.01) as any;
  assert.equal(checkRiskVsFees(100, widened.sl, c), null, 'the widened stop passes');
  assert.ok(widened.sl < 100 && widened.sl > 99.5, `stop ${widened.sl} sits just past the fee minimum`);
  assert.equal(widened.source, 'atr-fallback');

  // a stop the script published is never moved, however tight
  const scripted = resolveLevels({ ...req, sl: 99.99 }, c, 0.01) as any;
  assert.equal(scripted.sl, 99.99);
  assert.equal(scripted.source, 'mixed');
});

test('a market brings its own maintenance margin and leverage ceiling: an alt at 2.5% and 20× is sized and liquidated on those, not on the flat config', () => {
  const c = { ...cfg, liquidation: true, maintenanceMarginPct: 0.5, maxLeverage: 50 };
  // STRKUSD short, 11 Oct: entry 0.09315, stop 0.10138 (8.8% away). Flat 0.5% allowed 8.66×; at Delta's 2.5% the same
  // leverage puts liquidation 0.2% past the stop, so the ceiling must fall to keep the 25% buffer.
  const flat = sizeContracts(0.09315, 0.10138, {
    equity: 1000,
    contractValue: 100,
    tickSize: 0.00001,
    cfg: c,
  });
  const alt = sizeContracts(0.09315, 0.10138, {
    equity: 1000,
    contractValue: 100,
    tickSize: 0.00001,
    cfg: c,
    maintenanceMarginPct: 2.5,
    maxLeverage: 20,
  });
  assert.ok(Math.abs(flat.marginLeverage - 8.66) < 0.05, `flat ${flat.marginLeverage}`);
  assert.ok(
    alt.marginLeverage < flat.marginLeverage,
    'a higher maintenance lowers the leverage the stop allows',
  );
  const liq = liquidationPrice('short', 0.09315, alt.marginLeverage, c, 2.5)!;
  const stopPct = (0.10138 - 0.09315) / 0.09315,
    liqPct = (liq - 0.09315) / 0.09315;
  assert.ok(liqPct > stopPct * 1.2, `liquidation ${liqPct} keeps its buffer beyond the stop ${stopPct}`);
  assert.equal(alt.qty, flat.qty, 'the contract count is set by risk, not by margin, while margin is ample');
  // a tight stop on an alt: the config would allow 50×, the exchange allows 20×
  const tight = sizeContracts(100, 99.5, {
    equity: 1000,
    contractValue: 1,
    tickSize: 0.1,
    cfg: c,
    maintenanceMarginPct: 2.5,
    maxLeverage: 20,
  });
  assert.ok(tight.marginLeverage <= 20, `ceiling ${tight.marginLeverage}`);
  // the position carries the maintenance it was opened under, so a restart recomputes the same liquidation
  const p = openPosition({
    ...pos('short'),
    entryPrice: 0.09315,
    at: 0,
    sl: 0.10138,
    cfg: c,
    leverage: 0.1,
    marginLeverage: alt.marginLeverage,
    maintenanceMarginPct: 2.5,
  });
  assert.equal(p.maintenanceMarginPct, 2.5);
  assert.ok(Math.abs(p.liqPrice! - liq) < 1e-9);
});

test('the stop-versus-cost check counts the book when it is known: a stop that clears the fees alone fails once the spread is in', () => {
  const c = { ...cfg, feeRatePct: 0.05, feeTaxPct: 18, minRiskFeeRatio: 6 };
  // round-trip fees 0.118%; a 0.8% stop clears 6× fees (0.71%) with nothing else to pay
  assert.equal(checkRiskVsFees(100, 99.2, c, 'X'), null);
  // the same stop against a 0.3% book: 6 × (0.118% + 0.3%) = 2.5% is needed
  assert.match(checkRiskVsFees(100, 99.2, c, 'X', 0.3) ?? '', /stop too tight/);
  assert.equal(checkRiskVsFees(100, 97, c, 'X', 0.3), null);
});

test('decision 144: recordLeverage picks the tier from the cell record, and the base when the record is short', () => {
  const m = {
    base: 5,
    strong: 20,
    weak: 5,
    strongAboveR: 0.05,
    weakBelowR: -0.05,
    minTrades: 5,
    lookback: 30,
  };
  assert.deepEqual(recordLeverage([1, 1, 1, 1], m), { leverage: 5, avgR: null, n: 4 });
  assert.equal(recordLeverage([0.2, 0.1, 0, -0.1, 0.3], m).leverage, 20);
  assert.equal(recordLeverage([-0.2, -0.1, 0, 0.1, -0.3], { ...m, weak: 3 }).leverage, 3);
  assert.equal(
    recordLeverage([0.05, 0.05, 0.05, 0.05, 0.05], m).leverage,
    5,
    'exactly at the threshold stays at base',
  );
  // only the newest `lookback` trades count
  assert.equal(recordLeverage([...Array(30).fill(-1), ...Array(100).fill(5)], m).leverage, 5);
});

test('margin sizing respects the equity risk cap as well as margin, market leverage and liquidation clearance', () => {
  const c = {
    ...cfg,
    sizingMode: 'margin' as const,
    marginPerTrade: 150,
    maxLeverage: 50,
    maxStopLossPct: 2,
    minSizeShare: 0,
  };
  const base = sizeContracts(100, 98.5, {
    equity: 1000,
    availableMargin: 1000,
    contractValue: 1,
    tickSize: 0.01,
    cfg: c,
  });
  assert.equal(base.qty, 7, '$150 at the base 5x is $750, 7 contracts at 100');
  assert.equal(base.marginLeverage, 5);
  const strong = sizeContracts(100, 98.5, {
    equity: 1000,
    availableMargin: 1000,
    contractValue: 1,
    tickSize: 0.01,
    cfg: c,
    wantedLeverage: 20,
  });
  assert.equal(strong.qty, 13, 'the 2% equity risk cap limits the requested 30 contracts');
  assert.ok(strong.riskAmount <= 1000 * 0.02);
  const capped = sizeContracts(100, 98.5, {
    equity: 1000,
    availableMargin: 1000,
    contractValue: 1,
    tickSize: 0.01,
    cfg: c,
    wantedLeverage: 20,
    maxLeverage: 10,
  });
  assert.equal(capped.marginLeverage, 10, "Delta's ceiling caps the record's ask");
  const guarded = sizeContracts(100, 90, {
    equity: 1000,
    availableMargin: 1000,
    contractValue: 1,
    tickSize: 0.01,
    cfg: { ...c, liquidation: true },
    wantedLeverage: 20,
    maintenanceMarginPct: 2.5,
  });
  assert.ok(
    guarded.marginLeverage < 20 && guarded.marginLeverage > 1,
    'a 10% stop lowers the leverage so liquidation stays beyond it',
  );
  const liqMove = 1 / guarded.marginLeverage - 0.025;
  assert.ok(liqMove > 0.1, 'liquidation sits beyond the stop');
  assert.ok(guarded.riskAmount < 150, 'a stop-out costs less than the margin');
  const noRoom = sizeContracts(100, 98.5, {
    equity: 1000,
    availableMargin: 60,
    contractValue: 1,
    tickSize: 0.01,
    cfg: { ...c, minSizeShare: 0.5 },
  });
  assert.equal(noRoom.qty, 0, 'less free margin than half the intended position is refused');
});

test('decision 159: a script-exit trade trails only when the account layers the bot protection over the script mode', () => {
  const c = {
    ...DEFAULT_CONFIG.paper,
    trailAfterR: 0.5,
    trailGiveBackPct: 10,
    floorAtR: 0.5,
    floorKeepR: 0.25,
    trailSteps: [
      [2, 8],
      [4, 6],
    ] as Array<[number, number]>,
    trailStall: { minutes: 45, factor: 0.6 },
  };
  const open = (cfg: PaperConfig) =>
    openPosition({
      id: 1,
      scannerId: 's',
      scannerName: 's',
      symbol: 'ARIAUSD',
      tf: '15m',
      side: 'long',
      qty: 10,
      contractValue: 1,
      entryPrice: 100,
      at: 0,
      sl: 90,
      tp: [],
      riskAmount: 100,
      levelsSource: 'atr-fallback',
      signalId: null,
      cfg,
      bt: false,
    });
  const own = exitConfigFor(c, 'ARIAUSD', scriptModeExit(c));
  const guarded = exitConfigFor(c, 'ARIAUSD', { ...scriptModeExit(c), ...scriptModeProtection(c) });
  const a = open(own);
  trailStop(a, 113.3, own, undefined, 60_000); // +1.33R
  assert.equal(a.sl, 90, "the strategy's own exits: the stop stays where it opened");
  const b = open(guarded);
  trailStop(b, 113.3, guarded, undefined, 60_000);
  assert.ok(
    Math.abs((b.sl ?? 0) - 111.97) < 0.01,
    `protected: 10% give-back of 1.33R keeps 1.197R, stop ${b.sl}`,
  );
  assert.deepEqual(
    [guarded.fallbackRR, guarded.fallbackAtrSl, guarded.staleBars],
    [[0, 0, 0], c.scriptDisasterStopAtr ?? 3, 0],
    "targets, stop width and time stop stay the script mode's",
  );
});

test('decision 160: a trail switched on mid-trade measures from that moment, not from the earlier peak', () => {
  const c = {
    ...DEFAULT_CONFIG.paper,
    trailAfterR: 0.5,
    trailGiveBackPct: 10,
    floorAtR: 0.5,
    floorKeepR: 0.25,
    trailSteps: [
      [2, 8],
      [4, 6],
    ] as Array<[number, number]>,
    trailStall: { minutes: 45, factor: 0.6 },
  };
  const own = exitConfigFor(c, 'ARIAUSD', scriptModeExit(c));
  const guarded = exitConfigFor(c, 'ARIAUSD', { ...scriptModeExit(c), ...scriptModeProtection(c) });
  const p = openPosition({
    id: 1,
    scannerId: 's',
    scannerName: 's',
    symbol: 'ARIAUSD',
    tf: '15m',
    side: 'long',
    qty: 10,
    contractValue: 1,
    entryPrice: 100,
    at: 0,
    sl: 90,
    tp: [],
    riskAmount: 100,
    levelsSource: 'atr-fallback',
    signalId: null,
    cfg: own,
    bt: false,
  });
  trailStop(p, 113.3, own, undefined, 60_000); // +1.33R under the strategy's own exits
  assert.equal(p.sl, 90);
  assert.equal(p.trailOff, true);
  const risk = p.entryPrice - 90,
    rAt = (px: number) => (px - p.entryPrice) / risk;
  trailStop(p, 106, guarded, undefined, 120 * 60_000); // switched on with price back near +0.6R
  assert.ok((p.sl ?? 0) < 106, `the stop starts below the price at the switch, not near +1.2R: ${p.sl}`);
  assert.ok(
    Math.abs((p.sl ?? 0) - (p.entryPrice + rAt(106) * 0.9 * risk)) < 1e-9,
    `the R at the switch less 10%: ${p.sl}`,
  );
  assert.equal(p.trailArmedAt, 120 * 60_000);
  trailStop(p, 130, guarded, undefined, 121 * 60_000); // the run to about +3R ratchets it
  assert.ok(Math.abs((p.sl ?? 0) - (p.entryPrice + rAt(130) * 0.92 * risk)) < 1e-9, `3R less 8%: ${p.sl}`);
  assert.ok(
    Math.abs((p.peakR ?? 0) - rAt(130)) < 1e-12,
    "the trade's own peak is still recorded for the forensics",
  );
  const fresh = openPosition({
    id: 2,
    scannerId: 's',
    scannerName: 's',
    symbol: 'ARIAUSD',
    tf: '15m',
    side: 'long',
    qty: 10,
    contractValue: 1,
    entryPrice: 100,
    at: 0,
    sl: 90,
    tp: [],
    riskAmount: 100,
    levelsSource: 'atr-fallback',
    signalId: null,
    cfg: guarded,
    bt: false,
  });
  trailStop(fresh, 113.3, guarded, undefined, 60_000);
  assert.equal(fresh.trailArmedAt, undefined, 'a trade that trailed from entry is untouched');
});

test('margin sizing enforces the equity stop-risk ceiling on a wide AIN-style short', () => {
  const c = {
    ...DEFAULT_CONFIG.paper,
    sizingMode: 'margin' as const,
    marginPerTrade: 150,
    maxStopLossPct: 3,
    maxLeverage: 50,
    liquidation: true,
    slippageBps: 2,
    feeRatePct: 0.05,
    makerFeeRatePct: 0.02,
    feeTaxPct: 18,
    minSizeShare: 0,
    depthUsdPerBp: 0,
  };
  const input = {
    equity: 1356.99,
    availableMargin: 1356.99,
    contractValue: 100,
    tickSize: 0.00001,
    maintenanceMarginPct: 2.5,
    maxLeverage: 20,
    wantedLeverage: 10,
    entryExecution: { quoted: true },
    cfg: c,
  };
  const capped = sizeContracts(0.07495, 0.08137, input);
  const uncapped = sizeContracts(0.07495, 0.08137, { ...input, cfg: { ...c, maxStopLossPct: 0 } });
  assert.equal(uncapped.qty, 151);
  assert.ok(capped.qty > 0 && capped.qty < uncapped.qty);
  assert.ok(capped.riskAmount <= input.equity * 0.03);
  assert.equal(capped.marginLeverage, uncapped.marginLeverage, 'stop/liquidation clearance is unchanged');
  const perContract = uncapped.riskAmount / uncapped.qty;
  assert.ok(
    capped.riskAmount + perContract > input.equity * 0.03,
    'round down to the largest allowed integer quantity',
  );
});

test('margin risk ceiling refuses an unaffordable contract and includes depth impact', () => {
  const c = {
    ...cfg,
    sizingMode: 'margin' as const,
    marginPerTrade: 150,
    maxLeverage: 10,
    maxStopLossPct: 1,
    minSizeShare: 0,
  };
  assert.equal(sizeContracts(100, 90, { equity: 100, contractValue: 1, tickSize: 0.01, cfg: c }).qty, 0);
  const sized = sizeContracts(100, 95, {
    equity: 1000,
    contractValue: 0.01,
    tickSize: 0.01,
    cfg: { ...c, depthUsdPerBp: 100 },
  });
  assert.ok(sized.qty > 0);
  assert.ok(sized.riskAmount <= 10);
});
