import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Db } from '../db.ts';
import { DEFAULT_CONFIG, validateConfig } from '../config.ts';
import { PaperEngine } from './engine.ts';
import { ScannerEngine } from '../scanners/engine.ts';
function setup(t: any) {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const c = structuredClone(DEFAULT_CONFIG);
  Object.assign(c.paper, {
    slippageBps: 0,
    feeRatePct: 0,
    makerFeeRatePct: 0,
    liquidation: false,
    latencyMs: 0,
    maxStopLossPct: 0,
    maxSignalAgeSec: 0,
    useSpread: false,
    requireQuote: false,
    skipScriptStops: false,
    minRiskFeeRatio: 0,
    sizingMode: 'margin',
    marginPerTrade: 150,
  });
  c.incubator.mirror = {
    enabled: true,
    minTrades: 5,
    minNetR: 0,
    pilot: { sizeScale: 1 / 3, maxDailyEntries: 2, maxOpenPositions: 1 },
  };
  const paper = new PaperEngine(db, () => c);
  const bars = Array.from({ length: 60 }, (_, i) => ({
    time: Date.now() - 60000 * (60 - i),
    open: 100,
    high: 101,
    low: 99,
    close: 100,
    volume: 10,
  }));
  const scanner = { id: 's', name: 'S', status: 'ok', patched: '' } as any;
  const makeEngine = () =>
    new ScannerEngine({
      db,
      cfgRef: () => c,
      paper,
      candles: Object.assign(new EventEmitter(), { get: () => bars }) as any,
      pool: {} as any,
      registry: { all: () => [scanner] } as any,
      rest: {} as any,
    });
  const engine = makeEngine();
  const ev = {
    kind: 'entry',
    side: 'long',
    price: 100,
    sl: 95,
    tp: [110, 120, 130],
    label: 'e',
    message: '',
    source: 'alert',
    barTime: 0,
    barIndex: 0,
  } as any;
  const ctx = {
    scannerId: 's',
    scannerName: 'S',
    symbol: 'BTCUSD',
    tf: '1m',
    market: { tickSize: 0.01, contractValue: 1 },
    refPrice: 100,
    at: 1000,
    signalId: null,
    exitMode: 'both' as const,
    features: { copy_pilot: 1 },
    sizeScale: 1 / 3,
  };
  const ingest = (symbol: string, label = symbol, tf = '1m') =>
    engine.ingestEvent(scanner, symbol, tf, { ...ev, label }, bars, ctx.market, 'both', bars.at(-1)!);
  return { db, c, paper, engine, ev, ctx, ingest, makeEngine, scanner, bars };
}
test('copy pilot uses smaller size, respects pending/open quota and persists daily reservations', async (t) => {
  const { db, c, paper, ingest, makeEngine, scanner, bars, ev, ctx } = setup(t);
  await ingest('BTCUSD');
  assert.equal(paper.openPositions()[0].qty, 2);
  assert.equal(paper.openPositions()[0].features?.copy_pilot, 1);
  await ingest('ETHUSD');
  assert.equal(paper.openPositions().length, 1);
  assert.match(db.all<any>('select action from signals order by id').at(-1).action, /copy pilot open/);
  c.incubator.mirror!.pilot!.maxOpenPositions = 4;
  await ingest('ETHUSD', 'second');
  assert.equal(paper.openPositions().length, 2);
  await ingest('SOLUSD');
  assert.equal(paper.openPositions().length, 2);
  assert.match(db.all<any>('select action from signals order by id').at(-1).action, /copy pilot daily/);
  assert.equal(db.kvGet<any>('incubator.copyPilot').entries, 2);
  const restarted = makeEngine();
  await restarted.ingestEvent(
    scanner,
    'AVAXUSD',
    '1m',
    { ...ev, label: 'after restart' },
    bars,
    ctx.market,
    'both',
    bars.at(-1)!,
  );
  assert.equal(paper.openPositions().length, 2);
  assert.match(db.all<any>('select action from signals order by id').at(-1).action, /copy pilot daily/);
});
test('native allocated cells retain normal sizing and consume no pilot allowance', async (t) => {
  const { db, c, paper, ingest } = setup(t);
  c.scanners.s = {
    enabled: true,
    hidden: false,
    pairs: [{ symbol: 'BTCUSD', tf: '1m' }],
    symbols: null,
    timeframes: null,
    exitMode: 'both',
  };
  await ingest('BTCUSD');
  assert.equal(paper.openPositions()[0].qty, 7);
  assert.equal(paper.openPositions()[0].features?.copy_pilot, undefined);
  assert.equal(db.kvGet('incubator.copyPilot'), undefined);
});
for (const limit of [false, true])
  test(`pilot fraction survives deferred ${limit ? 'limit' : 'market'} sizing recheck`, (t) => {
    const { c, paper, ev, ctx } = setup(t);
    c.paper.fillSource = 'tape';
    if (limit) c.paper.limitEntry = { enabled: true, atr: 0.1, bars: 2, tfs: ['1m'], books: ['account'] };
    paper.risk = { gate: () => ({ leverageMult: 1 }), exposureCheck: () => null };
    assert.equal(paper.onEntry(ev, { ...ctx, atr: 10 }).action, 'pending');
    paper.onTrade('BTCUSD', limit ? 98 : 100, 1, 2000, 2000);
    assert.equal(paper.openPositions()[0].qty, 2);
  });
test('disabled pilot cancels a pending fill and cannot fall back to normal size after a depth wait', async (t) => {
  const { c, paper, ev, ctx, ingest } = setup(t);
  c.paper.fillSource = 'tape';
  paper.onEntry(ev, ctx);
  c.incubator.mirror!.enabled = false;
  paper.onTrade('BTCUSD', 100, 1, 2000, 2000);
  assert.equal(paper.openPositions().length, 0);
  assert.equal(paper.pendingEntries().length, 0);
  c.incubator.mirror!.enabled = true;
  paper.prepareEntryDepth = async () => {
    c.incubator.mirror!.enabled = false;
  };
  await ingest('ETHUSD');
  assert.equal(paper.openPositions().length, 0);
  assert.equal(paper.pendingEntries().length, 0);
});
test('pilot validation refuses live execution, larger-than-normal scale and missing quotas', (t) => {
  const { c } = setup(t);
  assert.equal(
    validateConfig(c).some((e) => e.includes('copy pilot') || e.includes('requires paper')),
    false,
  );
  c.execution.mode = 'live' as any;
  assert.ok(validateConfig(c).some((e) => e.includes('requires paper')));
  c.execution.mode = 'paper';
  c.incubator.mirror!.pilot!.sizeScale = 2;
  assert.ok(validateConfig(c).some((e) => e.includes('sizeScale')));
  c.incubator.mirror!.pilot!.sizeScale = 1 / 3;
  delete (c.incubator.mirror!.pilot! as { maxDailyEntries?: number }).maxDailyEntries;
  assert.ok(validateConfig(c).some((e) => e.includes('limits')));
});

test('concurrent depth waits cannot oversubscribe the pilot slot and cancelled pending orders retain their daily reservation', async (t) => {
  const { db, c, paper, ingest } = setup(t);
  c.paper.fillSource = 'tape';
  let release!: () => void;
  const ready = new Promise<void>((r) => (release = r));
  paper.prepareEntryDepth = () => ready;
  const a = ingest('BTCUSD'),
    b = ingest('ETHUSD');
  release();
  await Promise.all([a, b]);
  assert.equal(paper.pendingEntries().length, 1);
  assert.equal(db.kvGet<any>('incubator.copyPilot').entries, 1);
  paper.cancelPending(paper.pendingEntries()[0].id, 'test');
  assert.equal(db.kvGet<any>('incubator.copyPilot').entries, 1);
  db.kvSet('incubator.copyPilot', { day: Math.floor(Date.now() / 86400000) - 1, entries: 999 });
  await ingest('SOLUSD');
  assert.equal(db.kvGet<any>('incubator.copyPilot').entries, 1, 'UTC rollover resets the allowance');
});
test('pilot entry still asks the portfolio risk layer and does not reserve allowance on rejection', async (t) => {
  const { db, paper, ingest } = setup(t);
  paper.risk = { gate: () => ({ reject: 'manual halt', leverageMult: 1 }), exposureCheck: () => null };
  await ingest('BTCUSD');
  assert.equal(paper.openPositions().length, 0);
  assert.equal(db.kvGet('incubator.copyPilot'), undefined);
  assert.match(db.all<any>('select action from signals')[0].action, /manual halt/);
});

test('scalp and swing reserve independent slots through concurrent admission, cancellation and restart', async (t) => {
  const { db, c, paper, ingest, makeEngine, scanner, bars, ev, ctx } = setup(t);
  c.incubator.mirror!.pilot = {
    sizeScale: 1 / 3,
    maxDailyEntries: 10,
    maxOpenPositions: 2,
    byHorizon: {
      scalp: { maxDailyEntries: 8, maxOpenPositions: 1 },
      swing: { maxDailyEntries: 2, maxOpenPositions: 1 },
    },
  };
  c.paper.fillSource = 'tape';
  await ingest('BTCUSD', 'swing', '1h');
  let release!: () => void;
  const ready = new Promise<void>((r) => (release = r));
  paper.prepareEntryDepth = () => ready;
  const waiting = [ingest('ETHUSD', 'another swing', '4h'), ingest('SOLUSD', 'scalp', '15m')];
  release();
  await Promise.all(waiting);
  assert.equal(paper.pendingEntries().length, 2);
  assert.deepEqual(
    paper
      .pendingEntries()
      .map((p) => p.symbol)
      .sort(),
    ['BTCUSD', 'SOLUSD'],
  );
  assert.match(db.all<any>("SELECT action FROM signals WHERE symbol='ETHUSD'")[0].action, /swing open/);
  assert.deepEqual(db.kvGet<any>('incubator.copyPilot').byHorizon, { scalp: 1, swing: 1 });
  const scalp = paper.pendingEntries().find((p) => p.symbol === 'SOLUSD')!;
  paper.cancelPending(scalp.id, 'test');
  const restarted = makeEngine();
  await restarted.ingestEvent(
    scanner,
    'AVAXUSD',
    '15m',
    { ...ev, label: 'after restart' },
    bars,
    ctx.market,
    'both',
    bars.at(-1)!,
  );
  assert.equal(paper.pendingEntries().length, 2);
  assert.deepEqual(
    db.kvGet<any>('incubator.copyPilot').byHorizon,
    { scalp: 2, swing: 1 },
    'cancellation retained the reservation and restart did not reset it',
  );
});

test('horizon quotas validate as reservations within the unchanged global budget', (t) => {
  const { c } = setup(t);
  const p = c.incubator.mirror!.pilot!;
  p.maxOpenPositions = 2;
  p.maxDailyEntries = 10;
  p.byHorizon = {
    scalp: { maxOpenPositions: 1, maxDailyEntries: 8 },
    swing: { maxOpenPositions: 1, maxDailyEntries: 2 },
  };
  assert.equal(
    validateConfig(c).some((e) => e.includes('pilot')),
    false,
  );
  p.byHorizon.swing.maxOpenPositions = 2;
  assert.ok(validateConfig(c).some((e) => e.includes('horizon maxOpenPositions')));
  p.byHorizon.swing.maxOpenPositions = 1;
  p.byHorizon.swing.maxDailyEntries = 3;
  assert.ok(validateConfig(c).some((e) => e.includes('horizon maxDailyEntries')));
  p.byHorizon.swing.maxDailyEntries = -1;
  assert.ok(validateConfig(c).some((e) => e.includes('non-negative')));
});

test('removing a horizon split admits another swing without resetting pilot daily reservations', async (t) => {
  const { db, c, paper, ingest } = setup(t);
  c.incubator.mirror!.pilot = {
    sizeScale: 1 / 3,
    maxDailyEntries: 10,
    maxOpenPositions: 2,
    byHorizon: {
      scalp: { maxDailyEntries: 8, maxOpenPositions: 1 },
      swing: { maxDailyEntries: 2, maxOpenPositions: 1 },
    },
  };
  c.paper.fillSource = 'tape';
  await ingest('BTCUSD', 'first swing', '1h');
  await ingest('ETHUSD', 'blocked swing', '1h');
  assert.equal(paper.pendingEntries().length, 1);
  assert.equal(db.kvGet<any>('incubator.copyPilot').entries, 1);
  delete c.incubator.mirror!.pilot!.byHorizon;
  await ingest('ETHUSD', 'shared slot', '1h');
  assert.equal(paper.pendingEntries().length, 2);
  assert.equal(db.kvGet<any>('incubator.copyPilot').entries, 2);
  paper.cancelPending(paper.pendingEntries().find((p) => p.symbol === 'BTCUSD')!.id, 'test');
  await ingest('SOLUSD', 'third swing today', '4h');
  assert.equal(paper.pendingEntries().length, 2);
  assert.equal(
    db.kvGet<any>('incubator.copyPilot').entries,
    3,
    'no 2-swing daily ceiling and no daily counter reset',
  );
});

test('scanner admission freezes copy origin and requested scale in the trace without changing sizing', async (t) => {
  const { db, c, paper, ingest } = setup(t);
  await ingest('BTCUSD');
  const copied = paper.openPositions()[0];
  c.scanners.s = {
    enabled: true,
    hidden: false,
    pairs: [{ symbol: 'ETHUSD', tf: '1m' }],
    symbols: null,
    timeframes: null,
    exitMode: 'both',
  };
  await ingest('ETHUSD');
  const own = paper.openPositions().find((p) => p.symbol === 'ETHUSD')!;
  const receipt = (id: number) =>
    JSON.parse(
      db.get<any>("SELECT snapshot FROM decision_trace WHERE position_id=? AND stage='opened'", id)!.snapshot,
    ).entryOrigin;
  assert.deepEqual(receipt(copied.id), { version: 1, source: 'copy', sizeScale: 1 / 3 });
  assert.deepEqual(receipt(own.id), { version: 1, source: 'own', sizeScale: 1 });
  c.incubator.mirror!.pilot!.sizeScale = 0.5;
  assert.equal(receipt(copied.id).sizeScale, 1 / 3);
  assert.equal(copied.qty, 2);
  assert.equal(own.qty, 7);
});
