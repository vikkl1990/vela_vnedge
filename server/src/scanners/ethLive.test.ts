import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { Db } from '../db.ts';
import { DEFAULT_CONFIG } from '../config.ts';
import { PaperEngine } from '../paper/engine.ts';
import { ScannerEngine } from './engine.ts';
import { ethPaperReportRoutes } from '../api/ethPaperReports.ts';
import type { App } from '../app.ts';

const closeAt = Date.UTC(2026, 11, 14, 18, 30);
const scanner = { id: 'adaptive-ichimoku-nexus', name: 'ETH test', status: 'ok', patched: '' };
const symbol = 'ETHUSD',
  tf = '1m';

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: closeAt + 1000 });
  const db = new Db(':memory:');
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtimeProfile = 'eth-scalping';
  cfg.symbols = [symbol];
  cfg.timeframes = [tf];
  cfg.scanners = {
    [scanner.id]: {
      enabled: true,
      symbols: null,
      timeframes: null,
      exitMode: 'both',
      pairs: [{ symbol, tf }],
    },
  };
  cfg.paper.latencyMs = 0;
  cfg.paper.entryBatchMs = 0;
  const bars = Array.from({ length: 60 }, (_, i) => ({
    time: closeAt - (60 - i) * 60000,
    open: 100,
    high: 101,
    low: 99,
    close: 100,
    volume: 100,
  }));
  const candles = Object.assign(new EventEmitter(), { get: () => bars });
  const pool = {
    stats: { queuedLive: 0 },
    run: async () => ({
      id: 1,
      ok: true,
      ms: 1,
      bars: 60,
      lastBarTime: bars.at(-1)!.time,
      warnings: 0,
      plots: [],
      shapes: [],
      labels: [],
      alerts: ['STRATEGY exit long @ 104', 'LONG | Entry: 100 | SL: 95 | TP1: 105 | TP2: 110 | TP3: 115'].map(
        (message) => ({
          type: 'alert',
          title: 'strategy',
          barIndex: 59,
          time: bars.at(-1)!.time,
          message,
        }),
      ),
    }),
  };
  const paper = new PaperEngine(db, () => cfg);
  const engine = new ScannerEngine({
    db,
    cfgRef: () => cfg,
    paper,
    candles: candles as any,
    pool: pool as any,
    registry: { all: () => [scanner], get: () => scanner } as any,
    rest: { product: async () => ({ tick_size: '0.25', contract_value: '1' }) } as any,
  });
  t.after(() => {
    engine.stop();
    db.db.close();
  });
  const app = { db, ethScalpingOnly: true, config: { get: () => cfg } } as App;
  let board!: (frame?: string) => any;
  ethPaperReportRoutes((_, path, handler) => {
    if (path.endsWith('/live'))
      board = (frame = tf) => handler({}, new URL('http://localhost/?tf=' + frame), undefined);
  }, app);
  const fire = async (historical: boolean | undefined, bar = bars.at(-1)!) => {
    const done = once(engine, 'scanner');
    candles.emit('closed', { symbol, tf, bar, historical });
    await done;
  };
  return { db, paper, engine, cfg, bars, pool, fire, board };
}

test('ETH only admits a real current close once and shows its decisions separately from Paper fills', async (t) => {
  const x = fixture(t);
  assert.throws(() => x.board('1h'), /scalping timeframe/);
  assert.deepEqual(x.board('3m').rows, []);
  assert.equal(x.board().rows[0].source, null);
  await x.fire(false);
  const row = x.board().rows[0];
  assert.equal(row.source, 'live');
  assert.deepEqual(
    row.decisions.map((d: any) => d.kind),
    ['entry', 'exit'],
  );
  assert.equal(row.decisions[0].action, 'opened');
  assert.equal(row.lastFill.positionId, row.decisions[0].positionId);
  assert.equal(row.lastFill.reason, 'entry');
  assert.equal(x.paper.openPositions().length, 1);
  await x.fire(false);
  assert.equal(x.db.all('SELECT * FROM orders').length, 1);
  x.db.run('UPDATE scanner_runs SET at=at-1');
  assert.equal(x.board().rows[0].source, null);
  assert.deepEqual(x.board().rows[0].decisions, []);
  t.mock.timers.tick(60000);
  assert.equal(x.board().closeAt, closeAt + 60000);
  assert.deepEqual(x.board().rows[0].decisions, []);
  assert.equal(x.board().rows[0].lastFill.id, row.lastFill.id);
});

for (const reason of ['recovered', 'unknown', 'warm', 'superseded', 'overload'] as const) {
  test('ETH keeps exits but refuses entries on ' + reason + ' scans', async (t) => {
    const x = fixture(t);
    if (reason === 'warm') await (x.engine as any).warm(scanner, symbol, tf);
    else {
      if (reason === 'overload') x.pool.stats.queuedLive = 501;
      await x.fire(
        reason === 'unknown' ? undefined : reason === 'recovered',
        reason === 'superseded' ? x.bars.at(-2) : undefined,
      );
    }
    assert.equal(x.db.signals({ kind: 'entry' }).length, 0);
    assert.equal(x.db.signals({ kind: 'exit' }).length, 1);
    assert.equal(x.paper.openPositions().length, 0);
    const row = x.board().rows[0];
    assert.equal(row.source, reason === 'unknown' ? 'recovered' : reason);
    assert.deepEqual(row.decisions, []);
    assert.equal(row.lastFill, null);
  });
}

test('ETH rechecks the close after asynchronous depth preparation', async (t) => {
  const x = fixture(t);
  x.paper.prepareEntryDepth = async () => {
    t.mock.timers.tick(60000);
  };
  await x.fire(false);
  assert.match(x.db.signals({ kind: 'entry' })[0].action, /current live candle/);
  assert.equal(x.paper.openPositions().length, 0);
});

test('ETH cannot open a pending entry receipt after a restart', async (t) => {
  const x = fixture(t);
  const real = (x.engine as any).processReceipt.bind(x.engine);
  (x.engine as any).processReceipt = async () => {};
  await x.fire(false);
  assert.equal(x.engine.inbox.status().pending, 2);
  (x.engine as any).processReceipt = real;
  await x.engine.recoverSignals();
  assert.equal(x.engine.inbox.status().pending, 0);
  assert.match(x.db.signals({ kind: 'entry' })[0].action, /current live candle/);
  assert.equal(x.paper.openPositions().length, 0);
});

test('a recovered ETH close can exit a real position without re-entering on that candle', async (t) => {
  const x = fixture(t);
  await x.fire(false);
  assert.equal(x.paper.openPositions().length, 1);
  t.mock.timers.tick(60000);
  x.bars.push({ ...x.bars.at(-1)!, time: closeAt });
  await x.fire(true);
  assert.equal(x.paper.openPositions().length, 0);
  assert.equal(x.db.signals({ kind: 'entry' }).length, 1);
  assert.equal(x.db.signals({ kind: 'exit' })[0].action, 'closed');
  assert.equal(x.board().rows[0].source, 'recovered');
  assert.equal(x.board().rows[0].lastFill.reason, 'script_exit');
  assert.deepEqual(x.board().rows[0].decisions, []);
});

test('ETH startup preserves a completed live scan and launches no historical job', async (t) => {
  const x = fixture(t);
  await x.fire(false);
  const last = x.board().rows[0];
  let calls = 0;
  x.pool.run = async () => {
    calls++;
    throw Error('unwanted replay');
  };
  await (x.engine as any).warm(scanner, symbol, tf);
  assert.equal(calls, 0);
  assert.deepEqual(x.board().rows[0], last);
  assert.equal(x.db.all('SELECT * FROM backtests').length, 0);
});
