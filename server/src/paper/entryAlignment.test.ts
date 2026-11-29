import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, validateConfig } from '../config.ts';
import { alignmentRefusal, alignmentRule, aggregateContext } from './entryAlignment.ts';
import { PaperEngine } from './engine.ts';
import { Db } from '../db.ts';
import { runBacktest } from './backtest.ts';
const H = 3600000,
  T = Date.UTC(2026, 0, 1),
  rule = { scannerId: 's', symbol: 'AINUSD', tf: '15m', contextTf: '1h', emaLen: 21 };
const bars = (up = true) =>
  Array.from({ length: 30 }, (_, i) => ({
    time: T + i * H,
    open: 100 + (up ? i : -i),
    high: 101 + (up ? i : -i),
    low: 99 + (up ? i : -i),
    close: 100 + (up ? i : -i),
    volume: 1,
  }));
test('alignment uses confirmed price and EMA slope; forming/future bars cannot change the decision', () => {
  const b = bars(),
    at = T + 30 * H;
  assert.equal(alignmentRefusal(rule, 'long', b, at), null);
  assert.match(alignmentRefusal(rule, 'short', b, at)!, /bearish/);
  assert.equal(alignmentRefusal(rule, 'short', bars(false), at), null);
  assert.equal(alignmentRefusal(rule, 'long', [...b, { ...b.at(-1)!, time: at, close: 1 }], at), null);
  assert.match(alignmentRefusal(rule, 'short', b.slice(0, -1), at)!, /stale/);
  assert.match(alignmentRefusal(rule, 'long', [], at)!, /insufficient/);
  assert.match(
    alignmentRefusal(
      rule,
      'long',
      b.filter((_, i) => i !== 25),
      at,
    )!,
    /gapped/,
  );
  assert.match(
    alignmentRefusal(
      rule,
      'long',
      b.map((z) => ({ ...z, close: 100 })),
      at,
    )!,
    /bullish/,
  );
});
test('alignment scope and validation do not affect ETH/DOGE or other scanners/timeframes', () => {
  const c = structuredClone(DEFAULT_CONFIG);
  c.paper.entryAlignments = [rule];
  assert.equal(alignmentRule(c.paper, 's', 'AINUSD', '15m'), rule);
  for (const [id, sym, tf] of [
    ['s', 'ETHUSD', '15m'],
    ['s', 'DOGEUSD', '15m'],
    ['x', 'AINUSD', '15m'],
    ['s', 'AINUSD', '1h'],
  ])
    assert.equal(alignmentRule(c.paper, id, sym, tf), undefined);
  assert.ok(!validateConfig(c).some((e) => e.includes('entryAlignments')));
  c.paper.entryAlignments = [rule, rule];
  assert.ok(validateConfig(c).some((e) => e.includes('duplicate')));
  c.paper.entryAlignments = [{ ...rule, contextTf: '1m' }];
  assert.ok(validateConfig(c).some((e) => e.includes('invalid paper.entryAlignments')));
});
function setup(t: any, limit = false, book = 0) {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const c = structuredClone(DEFAULT_CONFIG);
  Object.assign(c.paper, {
    entryAlignments: [rule],
    feeRatePct: 0,
    makerFeeRatePct: 0,
    slippageBps: 0,
    liquidation: false,
    maxStopLossPct: 0,
    minRiskFeeRatio: 0,
    maxSignalAgeSec: 0,
    requireQuote: false,
    useSpread: false,
    skipScriptStops: false,
    latencyMs: 0,
    sizingMode: 'risk',
    minSizeShare: 0,
    fillSource: limit ? 'tape' : 'candles',
  });
  if (limit)
    c.paper.limitEntry = { enabled: true, atr: 0.1, bars: 2, tfs: ['15m'], books: ['account', 'shadow'] };
  const e = new PaperEngine(db, () => c, { book });
  let context = bars();
  e.alignmentBars = () => context;
  const ctx = {
    scannerId: 's',
    scannerName: 's',
    symbol: 'AINUSD',
    tf: '15m',
    market: { contractValue: 1, tickSize: 0.01 },
    refPrice: 130,
    at: T + 30 * H,
    signalId: null,
    exitMode: 'both' as const,
    atr: 5,
  };
  const ev = {
    kind: 'entry' as const,
    side: 'long' as const,
    sl: 120,
    tp: [150],
    label: 'entry',
    message: '',
    source: 'alert' as const,
    barTime: ctx.at - 900000,
    barIndex: 0,
  };
  return { e, c, ctx, ev, set: (b: ReturnType<typeof bars>) => (context = b) };
}
for (const book of [0, 2])
  test(`book ${book}: entry guard fails closed, preserves a held position on refused reversal, and leaves exits available`, (t) => {
    const { e, ctx, ev, set } = setup(t, false, book);
    set([]);
    assert.match(e.onEntry(ev, ctx).reason!, /alignment/);
    set(bars());
    assert.equal(e.onEntry(ev, ctx).action, 'opened');
    const pos = e.openPositions()[0];
    assert.equal(e.onEntry({ ...ev, side: 'short', sl: 140, tp: [110] }, ctx).action, 'rejected');
    assert.equal(e.openPositions()[0].id, pos.id);
    e.onScriptExit('s', 'AINUSD', '15m', 'close', 130, ctx.at + 1000, 'both', 'long');
    assert.equal(e.openPositions().length, 0);
  });
for (const limit of [false, true])
  test(`${limit ? 'limit' : 'deferred market'} fill rechecks changed context`, (t) => {
    const { e, c, ctx, ev, set } = setup(t, limit);
    c.paper.fillSource = 'tape';
    assert.equal(e.onEntry(ev, ctx).action, 'pending');
    set(bars(false));
    e.onTrade('AINUSD', limit ? 129 : 130, 1, ctx.at + 1000, ctx.at + 1000);
    assert.equal(e.openPositions().length, 0);
    assert.equal(e.pendingEntries().length, 0);
  });
test('backtest aggregates full context buckets and refuses the same opposite entries', () => {
  const high = bars(),
    low = high.flatMap((b) => Array.from({ length: 4 }, (_, i) => ({ ...b, time: b.time + i * 900000 })));
  assert.equal(aggregateContext(low.slice(1), '15m', '1h').length, 29);
  const cfg = {
    ...structuredClone(DEFAULT_CONFIG.paper),
    entryAlignments: [rule],
    minRiskFeeRatio: 0,
    feeRatePct: 0,
    makerFeeRatePct: 0,
    slippageBps: 0,
    liquidation: false,
    maxStopLossPct: 0,
    trendGate: { enabled: false, mode: 'follow' as const, emaLen: 21, tf: '15m' },
    limitEntry: { enabled: false, atr: 0, bars: 1, tfs: [], books: [] },
  };
  const b = low.at(-1)!;
  const event = {
    kind: 'entry' as const,
    side: 'short' as const,
    sl: 150,
    tp: [100],
    label: 'short',
    message: '',
    source: 'alert' as const,
    barTime: b.time,
    barIndex: low.length - 1,
  };
  const r = runBacktest({
    scannerId: 's',
    scannerName: 's',
    symbol: 'AINUSD',
    tf: '15m',
    bars: low,
    events: [event],
    cfg,
    exitMode: 'both',
    contractValue: 1,
    tickSize: 0.01,
  });
  assert.equal(r.entries, 0);
  assert.ok(Object.keys(r.rejected).some((k) => k.includes('entry alignment')));
});
