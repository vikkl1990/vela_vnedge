import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { ExecutionTiming } from './executionTiming.ts';
const T = 1800000000000;
test('timing separates queue, request and event-loop delays without writing orders or policies', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const m = new ExecutionTiming(db);
  m.record({
    kind: 'fetch',
    at: T + 5000,
    book: 0,
    symbol: 'BTCUSD',
    readyAt: T,
    startedAt: T + 1000,
    receivedAt: T + 4900,
    exchangeAt: T + 4800,
  });
  m.record({ kind: 'loop-delay', at: T + 5000, delayMs: 3000 });
  assert.equal(db.get<any>('select count(*) n from execution_timing')!.n, 0);
  m.flush(T + 5000);
  const v = m.view(T + 5000),
    f = v.summary.find((x: any) => x.kind === 'fetch') as any;
  assert.equal(f.maxFetchMs, 4000);
  assert.equal(f.maxQueueMs, 1000);
  assert.equal(db.get<any>('select count(*) n from orders')!.n, 0);
  assert.equal(db.get<any>('select count(*) n from trade_policies')!.n, 0);
  const restarted = new ExecutionTiming(db);
  assert.equal(restarted.view(T + 5000).recent.length, 2);
  m.flush(T + 15 * 86400000);
  assert.equal(m.view(T + 15 * 86400000).recent.length, 0);
});
test('timing queue overflow and failed flush are bounded and explicitly reported', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const m = new ExecutionTiming(db);
  for (let i = 0; i < 2005; i++) m.record({ kind: 'loop-delay', at: T, delayMs: 1000 });
  assert.equal(m.view(T).queued, 2000);
  assert.equal(m.view(T).dropped, 5);
  db.db.exec(
    "CREATE TRIGGER fail_timing BEFORE INSERT ON execution_timing BEGIN SELECT RAISE(ABORT,'disk'); END",
  );
  assert.doesNotThrow(() => m.flush(T));
  assert.equal(m.view(T).failures, 1);
  assert.equal(m.view(T).dropped, 105);
  assert.equal(m.view(T).queued, 1900);
  for (let i = 0; i < 19; i++) m.flush(T);
  assert.equal(m.view(T).dropped, 2005);
  assert.equal(m.view(T).queued, 0);
});

test('scanner clocks remain scoped by source and timeframe and diagnostic bursts flush in bounded batches', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const m = new ExecutionTiming(db);
  for (let i = 0; i < 125; i++)
    m.recordScan({
      scannerId: 's',
      symbol: 'BTCUSD',
      tf: i % 2 ? '1h' : '15m',
      barClosedAt: T,
      requestedAt: T + 1000,
      completedAt: T + 4500,
      elapsedMs: 3500,
      workerMs: 1500,
      queueMs: 1840,
      queuedAt: T + 1020,
      startedAt: T + 2860,
      deliveredAt: T + 4512,
      ok: true,
    });
  m.flush(T + 4500);
  assert.equal(m.view(T + 4500).queued, 25);
  assert.equal(db.get<any>('SELECT count(*) n FROM scanner_run_timing')!.n, 100);
  m.flush(T + 4500);
  const v = m.view(T + 4500);
  assert.equal(v.scanners.length, 2);
  for (const r of v.scanners as any[]) {
    assert.equal(r.maxDispatchMs, 1000);
    assert.equal(r.maxCompletionMs, 4500);
    assert.equal(r.averageWorkerMs, 1500);
    assert.equal(r.maxDispatchAndWaitMs, 2000);
    assert.equal(r.maxQueueMs, 1840);
    assert.equal(r.maxDeliveryMs, 4512);
  }
  assert.equal(v.queued, 0);
  for (const table of ['positions', 'orders', 'trade_policies', 'signals'])
    assert.equal(db.get<any>(`SELECT count(*) n FROM ${table}`)!.n, 0);
  assert.equal(new ExecutionTiming(db).view(T + 4500).scanners.length, 2);
  m.flush(T + 15 * 86400000);
  assert.equal(db.get<any>('SELECT count(*) n FROM scanner_run_timing')!.n, 0);
});

test('mixed timing observations retain FIFO order and a shared bounded batch without recording SQL values', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const m = new ExecutionTiming(db);
  for (let i = 0; i < 120; i++) {
    m.recordOperation({
      at: T + i,
      operation: 'SELECT positions',
      origin: 'server/src/test.ts:1',
      sqlHash: '1234',
      elapsedMs: 65,
      cpuMs: 2,
    });
  }
  m.flush(T + 1000);
  assert.equal(m.view(T + 1000).queued, 20);
  assert.equal(db.get<any>('SELECT count(*) n FROM engine_operation_timing')!.n, 100);
  m.flush(T + 1000);
  const v = m.view(T + 1000);
  assert.equal(v.operations[0].maxMs, 65);
  assert.equal(v.operations[0].maxCpuMs, 2);
  assert.equal(v.operations[0].observations, 120);
  assert.equal(db.get<any>('SELECT count(*) n FROM orders')!.n, 0);
  m.flush(T + 8 * 86400000);
  assert.equal(db.get<any>('SELECT count(*) n FROM engine_operation_timing')!.n, 0);
});
