import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { ETH_SCANNER_PAPER_FRAMES, TF_SECONDS } from '../config.ts';
import { WILLY_CONTRACTS } from '../../../shared/willyContracts.ts';
import { references, pricePlots, observedReaders } from './willyLevels.ts';
import { WillyWatch } from './willyWatch.ts';
import { startEthSetupWatch } from './ethSetupWiring.ts';
import { packSetups, unpackSetups } from '../isolation/willyMirror.ts';
import type { RunInfo } from '../scanners/engine.ts';
import type { App } from '../app.ts';

const start = 1800000000000,
  id = 'phantom-trend-cloud',
  symbol = 'ETHUSD';
const readers = [
  { id, assigned: true },
  { id: 'precision-sniper', assigned: false },
];
function bars(tf = '1m', at = start) {
  return Array.from({ length: 1000 }, (_, i) => ({
    time: at - (1000 - i) * TF_SECONDS[tf] * 1000,
    open: 100,
    high: 101 + (i % 29) / 100,
    low: 99 - (i % 19) / 100,
    close: 100,
    volume: 10,
  }));
}
const tick = (price: number, t: number) => ({ price, exchangeAt: start + t, receivedAt: start + t + 1 });
function run(at = start, tf = '1m'): RunInfo {
  return {
    tf,
    symbol,
    error: null,
    barTime: at - TF_SECONDS[tf] * 1000,
    at: at + 200,
    ms: 50,
    funnel: {
      ethClose: { at: at + 200, completedAt: at + 500, source: 'live' },
      events: { info: 0, entries: 0, exits: 0 },
      actions: {},
      drops: {},
      raw: { alerts: 0, conditions: 0, plots: 1, shapes: 0, labels: 0 },
    },
  };
}
const entry = {
  id: 724,
  scannerId: id,
  symbol,
  tf: '1m',
  barTime: start,
  at: start + 60300,
  kind: 'entry',
  side: 'long',
  action: 'pending:latency',
};
test('Willy catalogue has explicit observation scope on every ETH frame, retaining both trail variants', () => {
  const ids = observedReaders(['liquidity-trail-matrix-author-native', 'liquidity-trail-matrix-atr-maker']);
  assert.equal(ids.length, WILLY_CONTRACTS.length + 1);
  assert.equal(new Set(ids).size, ids.length);
  for (const tf of ETH_SCANNER_PAPER_FRAMES) {
    const rows = bars(tf);
    for (const name of ids) {
      const r = references(name, rows, start);
      assert.notEqual(r.unavailable, 'No price adapter', name);
      assert.ok(r.levels.every((l) => Number.isFinite(l.price) && l.price > 0 && l.source === 'structure'));
    }
  }
  assert.equal(references('bitcoin-almanac', bars(), start).levels.length, 0);
  assert.equal(references('manual-wedge-setup', bars(), start).levels.length, 0);
  assert.deepEqual(
    pricePlots(
      id,
      new Map([
        ['Score', 99],
        ['TP1', 104],
        ['Upper Cloud', 102],
        ['Lower Cloud', NaN],
      ]),
      0,
    ).map((l) => l.price),
    [102],
  );
  assert.deepEqual(pricePlots('adaptive-squeeze-momentum-pro', new Map([['Momentum', 2]]), 0), []);
});
test('all frames observe a short crossing between snapshots, preserve first and return, never convert a previous print', () => {
  const events: string[] = [];
  const w = new WillyWatch((name, c, l) => {
    if (l?.source === 'plot') events.push(name + c.tf);
  });
  w.trade(tick(100, -100));
  for (const tf of ETH_SCANNER_PAPER_FRAMES) {
    w.frame(tf, bars(tf), readers, start);
    w.scan(id, run(start, tf), [], new Map([['Upper Cloud', 101]]), start + 600);
  }
  w.trade(tick(101, 710));
  assert.deepEqual(events, []);
  w.trade(tick(101.01, 720));
  w.trade(tick(100, 750));
  w.trade(tick(101.03, 760));
  assert.equal(events.length, 2 * ETH_SCANNER_PAPER_FRAMES.length);
  const observed = w.snapshot(start + 1000).cells.filter((c) => c.assigned);
  assert.equal(observed.length, ETH_SCANNER_PAPER_FRAMES.length);
  for (const c of observed) {
    const l = c.levels.find((l) => l.source === 'plot')!;
    assert.equal(l.touch?.price, 101);
    assert.equal(l.cross?.price, 101.01);
    assert.equal(l.returned?.price, 100);
    assert.equal(l.cross?.up, true);
  }
  assert.equal(
    w.snapshot(start + 60000).cells.some((c) => c.tf === '1m'),
    false,
  );
});
test('publication, loss of coverage and candle boundary cannot manufacture an alert', () => {
  const w = new WillyWatch();
  w.frame('1m', bars(), readers, start);
  w.trade(tick(102, 300));
  w.scan(id, run(), [], new Map([['Upper Cloud', 101]]), start + 500);
  w.trade(tick(102, 600));
  const level = () => w.snapshot(start + 1200).cells[0].levels.find((l) => l.source === 'plot')!;
  assert.equal(level().before?.price, 102);
  assert.equal(level().cross, undefined);
  w.disconnect();
  w.trade(tick(100, 1000));
  assert.equal(level().cross, undefined);
  w.trade(tick(102, 15000));
  assert.equal(level().cross, undefined);
  w.trade(tick(100, 60000));
  assert.equal(level().cross, undefined);
  assert.equal(w.snapshot(start + 15001).cells[0].partial, true);
});
test('only an exact live run links decisions, neither replay nor another reader or frame', () => {
  const w = new WillyWatch();
  const malformed = bars();
  malformed[0].time++;
  assert.equal(w.frame('1m', malformed, readers, start), false);
  w.frame('1m', bars(), readers, start);
  w.trade(tick(100, 30));
  w.trade(tick(102, 55));
  w.frame('1m', bars('1m', start + 60000), readers, start + 60050);
  const r = run(start + 60000);
  const restored = structuredClone(r);
  restored.funnel!.ethClose!.source = 'recovered';
  w.scan(id, restored, [entry], new Map(), start + 61000);
  w.scan('precision-sniper', r, [entry], new Map(), start + 61000);
  assert.deepEqual(w.snapshot(start + 61000).recent, []);
  const others = [
    { tf: '3m' },
    { scannerId: 'precision-sniper' },
    { barTime: start - 60000 },
    { symbol: 'BTCUSD' },
    { at: start + 60501 },
    { at: start + 60199 },
    { kind: 'exit' },
  ];
  w.scan(id, r, [...others.map((o, i) => ({ ...entry, id: i, ...o })), entry], new Map(), start + 61000);
  w.scan(id, r, [entry], new Map(), start + 62000);
  const result = w.snapshot(start + 62000).recent;
  assert.equal(result.length, 1);
  assert.equal(result[0].decisionId, 724);
  assert.equal(result[0].fill, undefined);
  assert.equal(result[0].levels[0].cross?.price, 102);
});
test('Willy monitor shares the executable trade gate, accepts only current plots, full mirror stays bounded', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const cfg = {
    symbols: [symbol],
    scanners: { [id]: { enabled: true } },
    runtimeProfile: 'eth-scalping',
    execution: { mode: 'paper', allowProduction: false },
  };
  const feed = Object.assign(new EventEmitter(), { connected: true });
  const candles = Object.assign(new EventEmitter(), {
    tracked: () => [],
    scanReadiness: () => null,
    get: (_: string, tf: string) => bars(tf),
  });
  const scanners = Object.assign(new EventEmitter(), {
    isActive: () => true,
    runsOn: () => true,
    getOverlay: () => ({
      at: start + 200,
      plots: [
        { title: 'Upper Cloud', data: [{ time: start - 60000, value: 101 }] },
        { title: 'Lower Cloud', data: [{ time: start - 120000, value: 98 }] },
      ],
    }),
  });
  const app = {
    ethScalpingOnly: true,
    config: { get: () => cfg },
    paper: { book: 0, openPositions: () => [], pendingEntries: () => [] },
    risk: { ethScannerEntriesPaused: () => false },
    candles,
    feed,
    registry: { get: () => undefined },
    scanners,
  } as unknown as App;
  const stop = startEthSetupWatch(app)!;
  app.registry.get = (() => ({ patched: 'reviewed' })) as unknown as typeof app.registry.get;
  for (const tf of ETH_SCANNER_PAPER_FRAMES) candles.emit('closed', { symbol, tf });
  t.mock.timers.tick(600);
  scanners.emit('scanner', { id, lastRun: run() });
  const emit = (price: number, timeMs: number, s = symbol) =>
    feed.emit('trade', { symbol: s, price, timeMs, qty: 1, receivedAt: Date.now() });
  emit(100, start + 550);
  emit(102, start + 500);
  emit(102, start + 590, 'BTCUSD');
  const latest = () =>
    app.ethSetupSnapshot!()!.willy!.cells.find((c) => c.scannerId === id && c.tf === '1m')!;
  assert.equal(latest().levels.filter((l) => l.source === 'plot').length, 1);
  assert.equal(latest().levels.find((l) => l.source === 'plot')?.cross, undefined);
  t.mock.timers.tick(200);
  emit(102, start + 700);
  assert.equal(latest().levels.find((l) => l.source === 'plot')?.cross?.price, 102);
  const snapshot = app.ethSetupSnapshot!()!;
  assert.equal(snapshot.willy!.cells.length, WILLY_CONTRACTS.length * ETH_SCANNER_PAPER_FRAMES.length);
  const packed = packSetups(snapshot)!;
  assert.ok(packed.priceWatches);
  assert.ok(JSON.stringify(packed).length < 72000);
  assert.deepEqual(unpackSetups(packed)!.willy, JSON.parse(JSON.stringify(snapshot.willy)));
  assert.equal(unpackSetups({ ...packed, priceWatches: 'x' })!.willy, undefined);
  cfg.execution.allowProduction = true;
  assert.equal(app.ethSetupSnapshot!(), undefined);
  stop();
  assert.equal(candles.listenerCount('closed'), 0);
});

test('feed recovery retains an interrupted crossing once without confirming it on a later close', () => {
  for (const closing of [false, true]) {
    const w = new WillyWatch();
    w.frame('1m', bars(), readers, start);
    w.trade(tick(100, 30));
    w.trade(tick(102, 55));
    if (closing) w.frame('1m', bars('1m', start + 60000), readers, start + 60050);
    w.invalidate('1m');
    w.invalidate('1m');
    w.frame('1m', bars('1m', start + 60000), readers, start + 60100, true);
    w.scan(id, run(start + 60000), [entry], new Map(), start + 61000);
    const { recent } = w.snapshot(start + 61000);
    assert.equal(recent.length, 1);
    assert.equal(recent[0].status, 'unverified');
    assert.equal(recent[0].partial, true);
    assert.equal(recent[0].decisionId, undefined);
    assert.ok(recent[0].levels.some((l) => l.cross?.price === 102));
  }
});
