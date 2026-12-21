import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { crc32, DepthRecorder } from './depthRecorder.ts';
import { refreshDiagnosticDepth } from './wiring.ts';

const t = 1797872100000,
  symbol = 'ETHUSD';
function frame(seq: number, action = 'update', at = t + seq * 100) {
  return {
    action,
    sy: symbol,
    ts: at * 1000 + 123,
    seq,
    a: action === 'snapshot' ? [['101', '4']] : [],
    b: [['99', String(seq)]],
    cs: crc32('101:4|99:' + seq),
  };
}
function setup() {
  const db = new Db(':memory:');
  const calls: string[] = [],
    captured: string[] = [];
  const depth = new DepthRecorder(db, [symbol], (s) => calls.push('retry ' + s));
  depth.setCapture((_, k) => captured.push(k));
  const config = {
    runtimeProfile: 'eth-scalping',
    symbols: [symbol],
    execution: { mode: 'paper', allowProduction: false },
  };
  const app = {
    ethScalpingOnly: true,
    config: { get: () => config },
    paper: { book: 0 },
    depthRecorder: depth,
    feed: {
      subscribe: (ch: string, sy: string[]) => calls.push('add ' + ch + ' ' + sy),
      unsubscribe: (ch: string, sy: string[]) => calls.push('drop ' + ch + ' ' + sy),
    },
  };
  const refresh = (now = t + 150) => refreshDiagnosticDepth(app as any, now);
  const rows = () => {
    depth.flush(t + 500);
    return db.all<{ received_at: number; kind: string; payload: string }>(
      'SELECT received_at,kind,payload FROM depth_tape ORDER BY id',
    );
  };
  return { db, depth, refresh, rows, calls, captured, config, app };
}

test('ETH diagnostic maintenance takes a replayable checkpoint without refreshing either live clock or redelivering the book', (t0) => {
  const { db, depth, refresh, rows, calls, captured } = setup();
  t0.after(() => db.db.close());
  depth.onDepth(frame(1, 'snapshot'), t + 100);
  const before = depth.bookAt(symbol, t + 100);
  refresh();
  refresh();
  assert.deepEqual(depth.bookAt(symbol, t + 150), before);
  assert.deepEqual(calls, []);
  assert.equal(rows().length, 1);
  depth.onDepth(frame(2), t + 200);
  depth.onDepth(frame(3), t + 300);
  assert.deepEqual(captured, ['snapshot', 'checkpoint', 'update', 'update']);
  const tape = rows();
  assert.deepEqual(
    tape.map((x) => x.kind),
    ['snapshot', 'update', 'snapshot', 'update'],
  );
  const v = JSON.parse(tape[2].payload);
  assert(v.diagnosticCheckpoint);
  assert.equal(v.ts, frame(2).ts);
  const restored = new DepthRecorder(db, [symbol], () => assert.fail('not replayable'), false);
  for (const row of tape.slice(2)) restored.onDepth(JSON.parse(row.payload), row.received_at);
  assert.deepEqual(restored.bookAt(symbol, t + 300), depth.bookAt(symbol, t + 300));
  assert.equal(depth.bookAt(symbol, t + 1301), null);
});

test('sequence errors and invalid checksums still invalidate ETH depth during maintenance', (t0) => {
  for (const bad of [frame(3), { ...frame(2), cs: 0 }]) {
    const { db, depth, refresh, calls, rows } = setup();
    t0.after(() => db.db.close());
    depth.onDepth(frame(1, 'snapshot'), t + 100);
    refresh();
    depth.onDepth(bad, t + 300);
    assert.deepEqual(calls, ['retry ETHUSD']);
    assert.equal(depth.bookAt(symbol, t + 300), null);
    depth.onDepth(frame(4, 'snapshot'), t + 400);
    depth.onDepth(frame(5), t + 500);
    assert.deepEqual(
      rows().map((x) => x.kind),
      ['snapshot', 'gap', 'snapshot', 'update'],
    );
  }
});

test('missing or stale depth and other desks retain subscription recovery', (t0) => {
  for (const key of ['missing', 'receipt', 'exchange', 'other', 'production', 'shadow', 'live', 'multi']) {
    const { depth, db, refresh, calls, config, app } = setup();
    t0.after(() => db.db.close());
    if (key !== 'missing')
      depth.onDepth(
        frame(1, 'snapshot', key === 'exchange' ? t - 950 : t + 100),
        key === 'receipt' ? t - 950 : t + 100,
      );
    if (key === 'other') app.ethScalpingOnly = false;
    if (key === 'production') config.execution.allowProduction = true;
    if (key === 'shadow') app.paper.book = 1;
    if (key === 'live') config.execution.mode = 'live';
    if (key === 'multi') config.symbols.push('SOLUSD');
    refresh();
    assert.deepEqual(calls, ['drop ob_updates ETHUSD', 'add ob_updates ETHUSD'], key);
  }
});
test('only healthy ETH can stay subscribed when other positions still need refresh', (t0) => {
  const { db, depth, refresh, calls } = setup();
  t0.after(() => db.db.close());
  depth.setSymbols([symbol, 'OTHERUSD']);
  depth.onDepth(frame(1, 'snapshot'), t + 100);
  refresh();
  assert.deepEqual(calls, ['drop ob_updates OTHERUSD', 'add ob_updates OTHERUSD']);
});
