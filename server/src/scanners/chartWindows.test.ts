import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Db } from '../db.ts';
import { chartReceipt, chartWindow, chartWindowIssue, recordChartReceipt } from './chartReceipts.ts';
import {
  CHART_WINDOW_LIMITS,
  saveChartWindow,
  saveChartSource,
  loadChartSource,
  CHART_SOURCE_LIMITS,
  pruneChartWindows,
} from './chartWindows.ts';
const T = 1800000000000;
const bars = [{ time: T, open: 99, high: 101, low: 98, close: 100, volume: 10 }];
const result = {
  id: 1,
  ok: true,
  ms: 1,
  bars: 1,
  lastBarTime: T,
  warnings: 0,
  alerts: [],
  labels: [],
  plots: [],
  shapes: [],
};
const record = (db: Db, id = 's', rows = bars) =>
  recordChartReceipt(db, id, 'SOLUSD', '15m', 'source', {}, rows, result, []);
const fixture = (t: any) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chart-windows-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'test.db');
};

test('exact captured bars survive reopening the journal and return independent copies', (t) => {
  const file = fixture(t),
    db = new Db(file);
  record(db);
  const receipt = chartReceipt(db, 's', 'SOLUSD', '15m');
  db.db.close();
  const cold = new Db(file);
  t.after(() => cold.db.close());
  assert.deepEqual(chartReceipt(cold, 's', 'SOLUSD', '15m'), receipt);
  const window = chartWindow(cold, 's', 'SOLUSD', '15m', T)!;
  assert.deepEqual(window.bars, bars);
  window.bars[0].close = 777;
  assert.deepEqual(chartWindow(cold, 's', 'SOLUSD', '15m', T)!.bars, bars);
  for (const table of [
    'positions',
    'orders',
    'signals',
    'execution_outbox',
    'trade_policies',
    'scanner_source_versions',
  ]) {
    if (cold.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table))
      assert.equal(cold.get<any>(`SELECT count(*) n FROM ${table}`)!.n, 0);
  }
});
test('a committed input window survives SIGKILL without graceful shutdown or a fresh market fetch', async (t) => {
  const file = fixture(t),
    dbModule = new URL('../db.ts', import.meta.url).href,
    receiptModule = new URL('./chartReceipts.ts', import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      '--no-warnings',
      '--input-type=module',
      '-e',
      `
  import {Db} from ${JSON.stringify(dbModule)};
  import {recordChartReceipt} from ${JSON.stringify(receiptModule)};
  const db=new Db(${JSON.stringify(file)});
  recordChartReceipt(db,'s','SOLUSD','15m','source',{},${JSON.stringify(bars)},${JSON.stringify(result)},[]);
  console.log('committed');setInterval(()=>{},1000);
 `,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  t.after(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
  });
  let out = '';
  child.stdout.on('data', (d) => {
    out += d;
  });
  let err = '';
  child.stderr.on('data', (d) => {
    err += d;
  });
  const end = Date.now() + 10000;
  while (!out.includes('committed')) {
    assert.equal(child.exitCode, null, err);
    assert.ok(Date.now() < end, 'child did not commit');
    await new Promise((r) => setTimeout(r, 10));
  }
  const exit = once(child, 'exit');
  child.kill('SIGKILL');
  await exit;
  const cold = new Db(file);
  t.after(() => cold.db.close());
  assert.deepEqual(chartWindow(cold, 's', 'SOLUSD', '15m', T)!.bars, bars);
});
test('receipt and input writes roll back together and diagnostics cannot fail an execution transaction', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  assert.throws(() =>
    db.transaction(() => {
      record(db);
      throw Error('rollback');
    }),
  );
  assert.equal(chartReceipt(db, 's', 'SOLUSD', '15m'), null);
  assert.equal(db.get<any>('SELECT count(*) n FROM chart_input_windows')!.n, 0);
  const run = db.run.bind(db);
  t.mock.method(db, 'run', (sql: string, ...args: any[]) => {
    if (sql.startsWith('INSERT INTO chart_signal_receipts')) throw Error('diagnostic failure');
    return run(sql, ...args);
  });
  assert.doesNotThrow(() => record(db));
  assert.equal(db.get<any>('SELECT count(*) n FROM chart_input_windows')!.n, 0);
  t.mock.restoreAll();
  record(db);
  assert.ok(chartWindow(db, 's', 'SOLUSD', '15m', T));
});
test('missing, corrupt, expired or over-limit windows remain unavailable without replacement', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  record(db);
  const r = chartReceipt(db, 's', 'SOLUSD', '15m')!;
  db.run("UPDATE chart_input_windows SET payload='[]'");
  assert.equal(chartWindow(db, 's', 'SOLUSD', '15m', T), null);
  db.run('DELETE FROM chart_input_windows');
  assert.equal(chartWindow(db, 's', 'SOLUSD', '15m', T), null);
  record(db);
  db.run('UPDATE chart_input_windows SET at=?', Date.now() - CHART_WINDOW_LIMITS.ageMs - 1);
  assert.equal(chartWindow(db, 's', 'SOLUSD', '15m', T), null);
  assert.equal(chartWindow(db, 's', 'SOLUSD', '15m', T + 1), null);
  assert.equal(chartReceipt(db, 's', 'SOLUSD', '15m')!.historyHash, r.historyHash);
  const many = Array.from({ length: 4001 }, (_, i) => ({ ...bars[0], time: T + i * 900000 }));
  record(db, 'oversize', many);
  assert.equal(chartReceipt(db, 'oversize', 'SOLUSD', '15m'), null);
});
test('durable retention is bounded; evicted inputs never turn a retained receipt into a fabricated check', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  let at = T;
  t.mock.method(Date, 'now', () => at++);
  for (let i = 0; i <= CHART_WINDOW_LIMITS.windows; i++)
    record(db, `s${i}`, [{ ...bars[0], time: T + i * 900000 }]);
  assert.equal(db.get<any>('SELECT count(*) n FROM chart_input_windows')!.n, CHART_WINDOW_LIMITS.windows);
  assert.ok(chartReceipt(db, 's0', 'SOLUSD', '15m'));
  assert.equal(chartWindow(db, 's0', 'SOLUSD', '15m', T), null);
  assert.ok(
    chartWindow(
      db,
      `s${CHART_WINDOW_LIMITS.windows}`,
      'SOLUSD',
      '15m',
      T + CHART_WINDOW_LIMITS.windows * 900000,
    ),
  );
});

test('diagnostic byte retention and per-window size remain bounded independently of the row limit', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  record(db);
  const payload = 'x'.repeat(CHART_WINDOW_LIMITS.perWindow);
  for (let i = 0; i < 70; i++) {
    saveChartWindow(db, `hash-${i}`, payload, Date.now() + i);
    pruneChartWindows(db, Date.now());
  }
  assert.ok(db.get<any>('SELECT sum(bytes) n FROM chart_input_windows')!.n <= CHART_WINDOW_LIMITS.bytes);
  saveChartWindow(db, 'too-big', payload + 'x', Date.now());
  assert.equal(db.get('SELECT 1 FROM chart_input_windows WHERE history_hash=?', 'too-big'), undefined);
});

test('diagnostic sources are immutable, bounded and independent from the execution source ledger', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  let at = Date.now();
  record(db);
  for (let i = 0; i < CHART_SOURCE_LIMITS.sources + 1; i++) {
    saveChartSource(db, `s${i}`, 'diagnostic text', at + i);
    pruneChartWindows(db, at + i);
  }
  assert.ok(db.get<any>('SELECT count(*) n FROM chart_input_sources')!.n <= CHART_SOURCE_LIMITS.sources);
  assert.equal(db.get<any>('SELECT count(*) n FROM scanner_source_versions')!.n, 0);
  assert.equal(loadChartSource(db, 's1'), undefined, 'an invalid source checksum is never executable');
});

test('full retention uses indexed receipt references instead of repeatedly decoding the entire receipt fleet', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  record(db);
  for (const [table, key, field] of [
    ['chart_input_windows', 'history_hash', 'historyHash'],
    ['chart_input_sources', 'source_hash', 'sourceHash'],
  ]) {
    const plan = db.all<any>(
      `EXPLAIN QUERY PLAN SELECT ${key},bytes FROM ${table} w ORDER BY coalesce(${key} IN (SELECT json_extract(payload,'$.${field}') FROM chart_signal_receipts),0),at,${key}`,
    );
    assert.ok(
      plan.some((p) => /USING.*INDEX idx_chart_receipts_/.test(p.detail)),
      JSON.stringify(plan),
    );
    assert.ok(!plan.some((p) => /CORRELATED/.test(p.detail)), JSON.stringify(plan));
    assert.ok(
      !plan.some((p) => p.detail === 'SCAN r'),
      'retention must not rescan all payloads for each cache row',
    );
  }
});

test('unavailable diagnostic inputs explain retention and integrity gaps without inventing replacements', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  record(db);
  assert.match(chartWindowIssue(db, 's', 'SOLUSD', '15m', T + 1), /Matching scanner bar not retained/);
  db.run("UPDATE chart_input_windows SET payload='[]'");
  assert.match(chartWindowIssue(db, 's', 'SOLUSD', '15m', T), /integrity/);
  assert.equal(chartWindow(db, 's', 'SOLUSD', '15m', T), null);
  db.run('UPDATE chart_input_windows SET at=?', Date.now() - CHART_WINDOW_LIMITS.ageMs - 1);
  assert.match(chartWindowIssue(db, 's', 'SOLUSD', '15m', T), /expired/);
  db.run('DELETE FROM chart_input_windows');
  assert.match(chartWindowIssue(db, 's', 'SOLUSD', '15m', T), /evicted or unavailable/);
  assert.equal(chartWindow(db, 's', 'SOLUSD', '15m', T), null);
});

test('retention expiry and size checks use covering metadata rather than source and candle payload pages', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  record(db);
  for (const [table, index] of [
    ['chart_input_windows', 'chart_window_metadata'],
    ['chart_input_sources', 'chart_source_metadata'],
  ]) {
    const size = db.all<any>(`EXPLAIN QUERY PLAN SELECT count(*) n,sum(bytes) bytes FROM ${table}`);
    assert.ok(
      size.some((r) => r.detail.includes('COVERING INDEX ' + index)),
      JSON.stringify(size),
    );
    const expiry = db.all<any>(`EXPLAIN QUERY PLAN DELETE FROM ${table} WHERE at<?`, T);
    assert.ok(
      expiry.some((r) => r.detail.includes(index) && r.detail.includes('at<')),
      JSON.stringify(expiry),
    );
  }
});
