import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { DepthRecorder } from './depthRecorder.ts';
import { DepthWriter } from './depthWriter.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const T = 100 * 86400000;
function fixture(t: any) {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  return { db, recorder: new DepthRecorder(db) };
}
function seed(db: Db, count: number, bytes: number, time: (i: number) => number = () => T) {
  const payload = 'x'.repeat(bytes);
  db.transaction(() => {
    for (let i = 0; i < count; i++)
      db.run(
        'INSERT INTO depth_tape(received_at,symbol,kind,payload,bytes) VALUES(?,?,?,?,?)',
        time(i),
        'BTCUSD',
        'trade',
        payload,
        bytes,
      );
  });
}
const rows = (db: Db) => db.all('SELECT * FROM depth_tape ORDER BY id');
test('cooperative expiry matches synchronous union, frozen count cutoff and strict age boundary', async (t) => {
  const a = fixture(t),
    b = fixture(t);
  const at = (i: number) =>
    i === 55002 ? T - 86400001 : i % 4 === 0 ? T - 86400000 : i % 4 === 1 ? T - 86400001 : T;
  for (const f of [a, b]) seed(f.db, 55003, 8, at);
  a.recorder.flush(T);
  await b.recorder.flushCooperative(T);
  assert.deepEqual(rows(b.db), rows(a.db));
  assert.ok(b.db.get('SELECT 1 FROM depth_tape WHERE received_at=?', T - 86400000));
});
test('byte-cap trimming preserves identical payloads and 32-to-24MiB hysteresis while yielding with no writer lock', async (t) => {
  const a = fixture(t),
    b = fixture(t);
  for (const f of [a, b]) seed(f.db, 34 * 256, 4096);
  let turns = 0,
    chunks = 0;
  const run = b.db.run.bind(b.db);
  b.db.run = ((sql: string, ...args: any[]) => {
    if (sql.startsWith('DELETE FROM depth_tape WHERE id IN')) {
      chunks++;
      assert.ok(args.length <= 64);
      const bytes = b.db.get<{ n: number }>(
        'SELECT sum(bytes) n FROM depth_tape WHERE id IN (' + args.map(() => '?').join(',') + ')',
        ...args,
      )!.n;
      assert.ok(bytes <= 256 * 1024);
    }
    return run(sql, ...args);
  }) as typeof b.db.run;
  let active = true;
  const heartbeat = () => {
    if (!active) return;
    // A raw BEGIN would fail if even a nested Db transaction spanned the yield.
    b.db.db.exec('BEGIN IMMEDIATE; ROLLBACK');
    b.db.transaction(() => b.db.run("INSERT OR REPLACE INTO kv(k,v) VALUES('retention-heartbeat','1')"));
    turns++;
    setImmediate(heartbeat);
  };
  setImmediate(heartbeat);
  a.recorder.flush(T);
  await b.recorder.flushCooperative(T);
  active = false;
  assert.ok(turns >= 2 && chunks >= 32);
  assert.deepEqual(rows(b.db), rows(a.db));
  assert.equal(b.db.get<{ n: number }>('SELECT sum(bytes) n FROM depth_tape')!.n, 24 * 1024 * 1024);
});
test('coalesced flushes preserve arriving observations for the next pass and drain before close', async (t) => {
  const f = fixture(t);
  const a = f.recorder.flushCooperative(T);
  assert.equal(f.recorder.flushCooperative(T), a);
  f.recorder.onTrade({ symbol: 'BTCUSD', price: 1, size: 1, timestamp: T } as any, T);
  assert.throws(() => f.recorder.flush(T), /await depth drain/);
  await f.recorder.drained();
  assert.equal(rows(f.db).length, 0);
  f.recorder.flush(T);
  assert.equal(rows(f.db).length, 1);
});
test('failed insert rolls back the complete observation batch and retains the dropped-gap marker', async (t) => {
  const f = fixture(t);
  f.recorder.onTrade({ symbol: 'BTCUSD', price: 1, size: 1 } as any, T);
  f.db.db.exec(
    "CREATE TRIGGER fail_depth BEFORE INSERT ON depth_tape BEGIN SELECT RAISE(ABORT,'test write failure'); END",
  );
  await assert.rejects(f.recorder.flushCooperative(T), /test write failure/);
  assert.equal(rows(f.db).length, 0);
  f.db.db.exec('DROP TRIGGER fail_depth');
  await f.recorder.flushCooperative(T);
  assert.equal(f.db.get<{ kind: string }>('SELECT kind FROM depth_tape')!.kind, 'gap');
});

test('a failed retention chunk keeps committed observations and retries without inventing a dropped gap', async (t) => {
  const f = fixture(t);
  seed(f.db, 100, 8, () => T - 86400001);
  f.recorder.onTrade({ symbol: 'BTCUSD', price: 1, size: 1 } as any, T);
  const run = f.db.run.bind(f.db);
  let fail = true;
  f.db.run = ((sql: string, ...args: any[]) => {
    if (fail && sql.startsWith('DELETE FROM depth_tape WHERE id IN')) {
      fail = false;
      throw new Error('retention write failure');
    }
    return run(sql, ...args);
  }) as typeof f.db.run;
  await assert.rejects(f.recorder.flushCooperative(T), /retention write failure/);
  assert.equal(f.db.get<{ n: number }>('SELECT count(*) n FROM depth_tape WHERE received_at=?', T)!.n, 1);
  await f.recorder.flushCooperative(T);
  assert.equal(rows(f.db).length, 1);
  assert.equal(f.db.get<{ kind: string }>('SELECT kind FROM depth_tape')!.kind, 'trade');
});

test('exactly 32MiB is retained; exceeding it trims the same prefix as the synchronous reference', async (t) => {
  const a = fixture(t),
    b = fixture(t);
  for (const f of [a, b]) seed(f.db, 8192, 4096);
  await b.recorder.flushCooperative(T);
  assert.equal(b.db.get<{ n: number }>('SELECT sum(bytes) n FROM depth_tape')!.n, 32 * 1024 * 1024);
  for (const f of [a, b])
    f.db.run(
      "INSERT INTO depth_tape(received_at,symbol,kind,payload,bytes) VALUES(?,'BTCUSD','trade','x',1)",
      T,
    );
  a.recorder.flush(T);
  await b.recorder.flushCooperative(T);
  assert.deepEqual(rows(b.db), rows(a.db));
});

test('the actual expiry-selection path uses covering indexes on both union branches', async (t) => {
  const f = fixture(t);
  seed(f.db, 2, 8);
  const all = f.db.all.bind(f.db);
  let checked = false;
  f.db.all = ((sql: string, ...args: any[]) => {
    if (sql.includes('UNION SELECT id,bytes FROM depth_tape')) {
      const plan = all<{ detail: string }>('EXPLAIN QUERY PLAN ' + sql, ...args);
      assert.ok(plan.some((r) => r.detail.includes('COVERING INDEX depth_tape_expiry_metadata')));
      assert.ok(plan.some((r) => r.detail.includes('COVERING INDEX depth_tape_metadata')));
      assert.ok(!plan.some((r) => r.detail === 'SCAN depth_tape'));
      checked = true;
    }
    return all(sql, ...args);
  }) as typeof f.db.all;
  await f.recorder.flushCooperative(T);
  assert.equal(checked, true);
});

test('displayed depth is bounded, detached and cannot span an invalid book', async (t) => {
  const { crc32 } = await import('./depthRecorder.ts');
  const { recorder } = fixture(t);
  const at = 1_800_000_000_000;
  const bids = Array.from({ length: 25 }, (_, i) => [String(90 - i), String(1 + i)]);
  const asks = Array.from({ length: 25 }, (_, i) => [String(91 + i), String(2 + i)]);
  const encode = (levels: string[][]) =>
    levels
      .slice(0, 10)
      .map((row) => row.join(':'))
      .join(',');
  const cs = crc32(encode(asks) + '|' + encode(bids));
  recorder.onDepth({ sy: 'ETHUSD', action: 'snapshot', seq: 1, ts: at * 1000, a: asks, b: bids, cs }, at);
  const display = recorder.displayedLevels('ETHUSD', at)!;
  assert.equal(display.bids.length, 20);
  assert.equal(display.asks.length, 20);
  assert.deepEqual(display.bids[0], { price: 90, size: 1 });
  display.bids[0].size = 99;
  const observed = recorder.bookAt('ETHUSD', at, 1000, 10)!;
  assert.equal(observed.bids.length, 10);
  observed.bids[0].size = 999;
  assert.equal(recorder.bookAt('ETHUSD', at, 1000, 0), null);
  assert.equal(recorder.bookAt('ETHUSD', at)?.bids.length, 25);
  assert.equal(recorder.bookAt('ETHUSD', at)?.bids[0].size, 1);
  assert.equal(recorder.bookAt('ETHUSD', at + 1001), null);
  assert.equal(recorder.displayedLevels('ETHUSD', at + 5001), null);
  recorder.invalidateSymbols(['ETHUSD'], at + 100);
  assert.equal(recorder.displayedLevels('ETHUSD', at + 100), null);
});

test('file-backed depth commits and checkpoint wait off-thread, restore on failure and drain on shutdown', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'depth-writer-'));
  const db = new Db(join(root, 'test.db'));
  const recorder = new DepthRecorder(db, ['ETHUSD']);
  const writer = new DepthWriter(db);
  t.after(async () => {
    await writer.close();
    db.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const checkpoint = () =>
    db.get<{ wal_autocheckpoint: number }>('PRAGMA wal_autocheckpoint')!.wal_autocheckpoint;
  db.db.exec('PRAGMA wal_autocheckpoint=877');
  const tick = () => recorder.onTrade({ symbol: 'ETHUSD', price: 1381, qty: 1 } as any, T);
  tick();
  await recorder.flushCooperative(T, writer);
  assert.equal(checkpoint(), 0);
  const operations: string[] = [];
  db.observeOperation = (r) => operations.push(r.operation);
  db.db.exec('BEGIN IMMEDIATE');
  tick();
  const release = setTimeout(() => db.db.exec('ROLLBACK'), 125);
  const flush = recorder.flushCooperative(T, writer);
  assert.equal(recorder.flushCooperative(T, writer), flush);
  tick();
  await flush;
  clearTimeout(release);
  assert.ok(operations.includes('DEPTH_WORKER BEGIN'));
  assert.equal(rows(db).length, 2);
  assert.equal(recorder.summary().queued, 1);
  db.db.exec(
    "CREATE TRIGGER fail_batch BEFORE INSERT ON depth_tape BEGIN SELECT RAISE(ABORT,'failed batch'); END",
  );
  await assert.rejects(recorder.flushCooperative(T, writer), /failed batch/);
  assert.equal(checkpoint(), 877);
  assert.equal(recorder.summary().droppedPending, 1);
  db.db.exec('DROP TRIGGER fail_batch');
  seed(db, 2, 8, () => T - 86400001);
  db.db.exec(
    "CREATE TRIGGER fail_purge BEFORE DELETE ON depth_tape BEGIN SELECT RAISE(ABORT,'failed purge'); END",
  );
  tick();
  await assert.rejects(recorder.flushCooperative(T, writer), /failed purge/);
  assert.equal(recorder.summary().droppedPending, 0);
  db.db.exec('DROP TRIGGER fail_purge');
  recorder.disconnect(T);
  await recorder.flushCooperative(T, writer);
  await recorder.drained();
  assert.equal(checkpoint(), 0);
  await writer.close();
  assert.equal(checkpoint(), 877);
  assert.deepEqual(
    db.all<any>('SELECT kind FROM depth_tape ORDER BY id').map((r) => r.kind),
    ['trade', 'trade', 'gap', 'trade', 'gap'],
  );
  assert.equal(db.get<any>('PRAGMA integrity_check')!.integrity_check, 'ok');
});

test('a separate account writer can commit between every diagnostic deletion without changing retained evidence', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'depth-contention-'));
  const db = new Db(join(dir, 'book.db'));
  const recorder = new DepthRecorder(db);
  const account = new Db(db.file, { schema: false });
  t.after(() => {
    account.db.close();
    db.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  account.db.exec('PRAGMA busy_timeout=0');
  seed(db, 150, 8, (i) => (i < 147 ? T - 86400001 : T));
  let turns = 0,
    committed = false;
  await recorder.writeBatch(
    [],
    T,
    () => {
      committed = true;
    },
    async () => {
      assert.equal(committed, true);
      assert.equal(db.inTransaction, false);
      account.transaction(() => account.kvSet('sample.account', ++turns));
    },
  );
  assert.equal(turns, 3);
  assert.equal(db.kvGet('sample.account'), 3);
  assert.deepEqual(
    rows(db).map((r) => r.id),
    [148, 149, 150],
  );
});
