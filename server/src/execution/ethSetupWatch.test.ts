import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ETH_SCANNER_PAPER_FRAMES } from '../config.ts';
import { ETH_STRAT } from '../scanners/ethStrat.ts';
import type { RunInfo } from '../scanners/engine.ts';
import type { App } from '../app.ts';
import { EthSetupWatch } from './ethSetupWatch.ts';
import { startEthSetupWatch } from './ethSetupWiring.ts';

const close = 1800000000000,
  symbol = 'ETHUSD';
const run = (tf = '1m', at = close): RunInfo => ({
  tf,
  symbol,
  barTime: at - parseInt(tf) * 60000,
  at: at + 100,
  ms: 20,
  error: null,
  funnel: {
    ethClose: { at: at + 100, completedAt: at + 400, source: 'live' },
    raw: { alerts: 1, conditions: 0, labels: 0, shapes: 0, plots: 0 },
    events: { info: 1, entries: 0, exits: 0 },
    drops: {},
    actions: {},
  },
});
function row(r: RunInfo, action = 'setup_bull', attributes: Record<string, unknown> = {}, id = 1) {
  return {
    symbol,
    scannerId: ETH_STRAT,
    id,
    tf: r.tf,
    barTime: r.barTime!,
    at: r.at + 100,
    kind: 'info',
    side: null,
    action: 'info',
    message: JSON.stringify({
      ind: 'STRAT',
      v: '1.9.0',
      sym: symbol,
      tf: r.tf.slice(0, -1),
      action,
      trig: 101,
      stop: action.endsWith('bear') ? 103 : 99,
      expiryBars: 3,
      setupTime: r.barTime,
      ...attributes,
    }),
  };
}
function tick(price: number, offset: number) {
  return { symbol, price, qty: 1, aggressor: null, timeMs: close + offset, receivedAt: close + offset + 10 };
}
function setup() {
  const events: string[] = [];
  const mon = new EthSetupWatch((e) => events.push(e), close);
  mon.connection(true, close);
  const trade = (price: number, offset: number) => mon.trade(tick(price, offset), close + offset + 10);
  const w = () => mon.snapshot(close + 2000).frames[0].watch!;
  return { mon, events, trade, w };
}

test('all five independent frames remember a brief excursion and freeze higher context at the print', () => {
  const { mon, trade, w, events } = setup();
  for (const tf of ETH_SCANNER_PAPER_FRAMES) {
    const r = run(tf);
    mon.scan(r, [row(r, tf === '15m' ? 'setup_bear' : 'setup_bull')], close + 400);
  }
  trade(101, 500);
  assert.equal(events.includes('crossed'), false);
  assert.equal(w().touched?.price, 101);
  trade(102, 510);
  trade(103, 520);
  trade(100, 530);
  trade(102, 540);
  assert.equal(w().first?.exchangeAt, close + 510);
  assert.equal(w().first?.receivedAt, close + 520);
  assert.equal(w().returned?.price, 100);
  assert.equal(w().extreme, 103);
  assert.deepEqual(w().first?.aligned, ['3m', '5m', '30m']);
  assert.deepEqual(w().first?.opposing, ['15m']);
  assert.equal(events.filter((e) => e === 'crossed').length, 5);
  assert.equal(mon.snapshot(close + 60000).frames[0].status, 'closing');
  const r = run('1m', close + 60000);
  mon.scan(
    r,
    [
      row(r, 'setup_bear', {}, 3),
      row(r, 'trigger_bull', { setupTime: close - 60000, ethReason: 'paper_open' }, 2),
    ],
    close + 60400,
  );
  const view = mon.snapshot(close + 60500);
  assert.equal(view.results[0].reason, 'paper_open');
  assert.equal(view.results[0].outcome, 'confirmed');
  assert.equal(view.results[0].decisionId, 2);
  assert.equal(view.frames[0].watch?.signalId, 3);
  assert.equal(view.frames[1].watch?.signalId, 1);
  assert.equal(view.results[0].fill, undefined);
});

test('no warm, recovered, misaligned, malformed, ambiguous or wrong-frame watch', () => {
  for (const source of ['warm', 'recovered', 'expired', 'superseded', 'overload'] as const) {
    const { mon, w } = setup(),
      r = run();
    r.funnel!.ethClose!.source = source;
    mon.scan(r, [row(r)], close + 400);
    assert.equal(w(), undefined);
  }
  for (const attr of [
    { sym: 'BTCUSD' },
    { tf: '5' },
    { trig: 98 },
    { expiryBars: 0 },
    { setupTime: close - 5000 },
    { v: 'unknown' },
  ]) {
    const { mon, w } = setup();
    mon.scan(run(), [row(run(), 'setup_bull', attr)], close + 400);
    assert.equal(w(), undefined);
  }
  const { mon, w } = setup();
  mon.scan(run(), [row(run()), row(run(), 'setup_bear')], close + 400);
  assert.equal(w(), undefined);
});

test('out-of-order, duplicate, stale, unknown and disconnected trades cannot manufacture a cross', () => {
  const { mon, trade, w } = setup();
  mon.scan(run(), [row(run())], close + 400);
  trade(100, 700);
  trade(102, 600);
  mon.trade({ ...tick(102, 800), timeKnown: false }, close + 810);
  mon.trade({ ...tick(102, 800), symbol: 'BTCUSD' }, close + 810);
  mon.trade(tick(102, 800), close + 6000);
  mon.trade({ ...tick(100, 810), id: '1' }, close + 820);
  mon.trade({ ...tick(102, 810), id: '1' }, close + 820);
  mon.connection(false, close + 1000);
  trade(102, 1010);
  mon.connection(true, close + 1200);
  trade(102, 1100);
  assert.equal(w().first, undefined);
  assert.equal(w().partial, true);
  trade(102, 1300);
  assert.equal(w().first?.price, 102);
});

test('prepublication is separate, a fresh recross after return is live and a wick cannot invalidate', () => {
  const { mon, trade, w, events } = setup();
  trade(102, 100);
  mon.scan(run(), [row(run())], close + 400);
  trade(102, 500);
  assert.equal(w().beforeArm?.price, 102);
  assert.equal(w().first, undefined);
  trade(98, 600);
  assert.equal(events.includes('invalidated'), false);
  trade(102, 700);
  assert.equal(w().first?.exchangeAt, close + 700);
  const r = run('1m', close + 60000);
  mon.scan(r, [row(r, 'setup_end', { setupTime: close - 60000, ethReason: 'invalidated' })], close + 60400);
  assert.equal(mon.snapshot(close + 60400).results[0].outcome, 'invalidated');
});

test('watch renewal preserves identity and the next missing close stops it', () => {
  const { mon, trade, events } = setup();
  mon.scan(run(), [row(run())], close + 400);
  trade(100, 800);
  const r = run('1m', close + 60000);
  mon.scan(r, [row(r, 'watch_bull', { setupTime: close - 60000 }, 77)], close + 60400);
  trade(102, 60500);
  const w = mon.snapshot(close + 60600).frames[0].watch!;
  assert.equal(w.signalId, 1);
  assert.equal(w.first?.closeAt, close + 120000);
  assert.equal(events.filter((e) => e === 'armed').length, 1);
  mon.scan(run('1m', close + 120000), [], close + 120400);
  assert.equal(mon.snapshot(close + 120500).results[0].outcome, 'unconfirmed');
  assert.equal(mon.snapshot(close + 120500).frames[0].watch, undefined);
});

test('engine observes accepted trade events without a browser and detaches without writing to the book', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: close });
  const feed = new EventEmitter(),
    scanners = Object.assign(new EventEmitter(), { isActive: () => true, runsOn: () => true });
  const cfg = {
    symbols: [symbol],
    scanners: { [ETH_STRAT]: { enabled: true } },
    runtimeProfile: 'eth-scalping',
    execution: { mode: 'paper', allowProduction: false },
  };
  const app = {
    ethScalpingOnly: true,
    feed,
    scanners,
    config: { get: () => cfg },
    db: { get: () => undefined },
    registry: { get: () => ({ patched: 'test' }) },
    paper: { book: 0, openPositions: () => [], pendingEntries: () => [] },
    risk: { ethScannerEntriesPaused: () => false },
  } as unknown as App;
  const stop = startEthSetupWatch(app)!;
  feed.emit('status', { connected: true });
  t.mock.timers.tick(400);
  scanners.emit('signal', row(run()));
  scanners.emit('scanner', { id: ETH_STRAT, lastRun: run() });
  t.mock.timers.tick(300);
  feed.emit('ticker', tick(102, 500));
  assert.equal(app.ethSetupSnapshot!()!.frames[0].watch?.first, undefined);
  feed.emit('trade', tick(102, 550));
  assert.equal(app.ethSetupSnapshot!()!.frames[0].watch?.first?.price, 102);
  stop();
  assert.equal(feed.listenerCount('trade'), 0);
  assert.equal(scanners.listenerCount('signal'), 0);
  cfg.execution.allowProduction = true;
  assert.equal(startEthSetupWatch(app), undefined);
});

test('a print during renewal latency is marked before publication instead of a new live crossing', () => {
  const { mon, trade, events } = setup();
  mon.scan(run(), [row(run())], close + 400);
  trade(100, 59990);
  trade(102, 60100);
  const r = run('1m', close + 60000);
  mon.scan(r, [row(r, 'watch_bull', { setupTime: close - 60000 }, 77)], close + 60400);
  trade(103, 60500);
  const w = mon.snapshot(close + 60600).frames[0].watch!;
  assert.equal(w.beforeArm?.price, 102);
  assert.equal(w.first, undefined);
  assert.equal(events.includes('crossed'), false);
  trade(100, 61000);
  trade(102, 61100);
  assert.equal(events.filter((e) => e === 'crossed').length, 1);
});
