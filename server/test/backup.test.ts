/** SQLite snapshots (`VACUUM INTO`), retention pruning, integrity check and the backup scheduler. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Db } from '../src/db.ts';
import { BackupService, RETRY_AFTER_MS, SNAPSHOT_LIMIT_MS, type SnapshotJob } from '../src/ops/backup.ts';
import { logger } from '../src/log.ts';

logger.minLevel = 'error';

test('backup writes a consistent snapshot and prunes old ones', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vnedge-bk-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new Db(path.join(dir, 'vnedge.db'));
  t.after(() => db.db.close());
  db.kvSet('hello', { world: 1 });
  assert.equal(db.integrityCheck(), 'ok');
  assert.ok(db.sizeBytes() > 0);
  // an old snapshot that should be pruned and a recent one that should survive
  const old = path.join(dir, 'backups', 'vnedge-20200101-000000.db');
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, '');
  fs.utimesSync(old, new Date(0), new Date(0));
  const recent = path.join(dir, 'backups', 'vnedge-20990101-000000.db');
  fs.writeFileSync(recent, '');
  const unrelated = path.join(dir, 'backups', 'notes.txt');
  fs.writeFileSync(unrelated, '');
  fs.utimesSync(unrelated, new Date(0), new Date(0));
  const r = db.backup(path.join(dir, 'backups'), 7, Date.UTC(2026, 8, 21, 2, 0, 0));
  assert.equal(path.basename(r.file), 'vnedge-20260921-020000.db');
  assert.ok(r.bytes > 0);
  assert.deepEqual(r.pruned, [old]);
  assert.ok(
    fs.existsSync(recent) && fs.existsSync(unrelated),
    'only vnedge-*.db older than keepDays is removed',
  );
  const copy = new DatabaseSync(r.file);
  assert.deepEqual(JSON.parse((copy.prepare('SELECT v FROM kv WHERE k = ?').get('hello') as any).v), {
    world: 1,
  });
  copy.close();
  const list = Db.listBackups(path.join(dir, 'backups'));
  assert.deepEqual(list.map((b) => path.basename(b.file)).sort(), [
    'vnedge-20260921-020000.db',
    'vnedge-20990101-000000.db',
  ]);
});

test('BackupService: on-demand runs share in-flight work, persist lastAt and compute the next schedule', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vnedge-bk2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new Db(path.join(dir, 'vnedge.db'));
  t.after(() => db.db.close());
  const svc = new BackupService(db, path.join(dir, 'backups'), () => ({ hourUtc: 2, keepDays: 3 }));
  assert.equal(svc.status().lastAt, null);
  const [a, b] = await Promise.all([svc.run('a'), svc.run('b')]);
  assert.equal(a.file, b.file, 'concurrent calls share one snapshot');
  const st = svc.status();
  assert.equal(st.count, 1);
  assert.equal(st.lastFile, a.file);
  assert.equal(st.running, false);
  assert.deepEqual(db.kvGet('ops.backup.last'), { at: a.at, file: a.file, bytes: a.bytes });
  const again = new BackupService(db, path.join(dir, 'backups'), () => ({ hourUtc: 2, keepDays: 3 }));
  assert.equal(again.status().lastAt, a.at, 'lastAt survives a restart');
  assert.equal(svc.nextAt(Date.UTC(2026, 0, 1, 1, 0)), Date.UTC(2026, 0, 1, 2, 0));
  assert.equal(svc.nextAt(Date.UTC(2026, 0, 1, 2, 0)), Date.UTC(2026, 0, 2, 2, 0));
  const broken = new BackupService(db, path.join(dir, 'vnedge.db', 'impossible'), () => ({
    hourUtc: 2,
    keepDays: 3,
  }));
  await assert.rejects(broken.run());
  assert.equal(broken.status().failures, 1);
  assert.ok(broken.status().lastError);
});

test('isolated authentication and original session restore beside the financial snapshot', async (t) => {
  const { AuthStore } = await import('../src/auth/store.ts');
  const { authDatabase } = await import('../src/isolation/authDatabase.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vnedge-auth-backup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new Db(path.join(dir, 'vnedge.db'));
  t.after(() => db.db.close());
  const original = new AuthStore(db),
    u = original.createUser({ username: 'owner', password: 'owned-backup-fixture-123', role: 'admin' }),
    session = original.startSession(u.id);
  authDatabase(db, dir);
  db.kvSet('protected-paper-state', { mode: 'paper', riskPct: 1 });
  const svc = new BackupService(db, path.join(dir, 'backups'), () => ({ hourUtc: 2, keepDays: 3 }));
  const r = await svc.run();
  const authFile = r.file.replace(/\.db$/, '.auth.db'),
    marker = r.file.replace(/\.db$/, '.auth-migration.json');
  const restored = new Db(authFile, { readOnly: true });
  t.after(() => restored.db.close());
  assert.equal(new AuthStore(restored).resolve(session.token)?.id, u.id);
  assert.equal(JSON.parse(fs.readFileSync(marker, 'utf8')).version, 1);
  assert.equal(fs.statSync(authFile).mode & 0o777, 0o600);
  const financial = new Db(r.file, { readOnly: true });
  t.after(() => financial.db.close());
  assert.deepEqual(financial.kvGet('protected-paper-state'), { mode: 'paper', riskPct: 1 });
});

class FakeWorker extends EventEmitter {
  terminated = 0;
  readonly job: SnapshotJob;
  constructor(job: SnapshotJob) {
    super();
    this.job = job;
  }
  /** Like a worker inside a native call: asking it to stop does not stop it. */
  terminate() {
    this.terminated++;
    return Promise.resolve(0);
  }
}

function fixture(
  t: TestContext,
  opts: { limitMs?: number; clock?: () => number } = {},
  started?: (w: FakeWorker) => void,
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vnedge-bk-slow-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new Db(path.join(dir, 'vnedge.db'));
  t.after(() => db.db.close());
  const backups = path.join(dir, 'backups'),
    workers: FakeWorker[] = [];
  fs.mkdirSync(backups);
  const svc = new BackupService(db, backups, () => ({ hourUtc: 2, keepDays: 3 }), {
    ...opts,
    spawn: (job) => {
      const w = new FakeWorker(job);
      workers.push(w);
      started?.(w);
      return w as any;
    },
  });
  return { db, svc, backups, workers };
}
const settle = () => new Promise((r) => setTimeout(r, 25));

test('a snapshot past its limit is not replaced while its worker is still writing', async (t) => {
  assert.equal(SNAPSHOT_LIMIT_MS, 30 * 60_000);
  const { svc, backups, workers } = fixture(t, { limitMs: 5 });
  const first = svc.run('scheduled');
  const outcome = assert.rejects(first, /timed out/);
  await settle();
  assert.equal(workers[0]!.terminated, 1);
  assert.equal(svc.status().running, true, 'still running until the worker has gone');
  assert.equal(svc.run('again'), first);
  svc.tick();
  assert.equal(workers.length, 1, 'no second copy beside the first');
  fs.writeFileSync(Db.backupFile(backups, workers[0]!.job.now), 'written after the limit');
  workers[0]!.emit('exit', 1);
  await outcome;
  assert.deepEqual(fs.readdirSync(backups), [], 'an unrecorded copy is not left on disk');
  assert.equal(svc.status().running, false);
});

test('a result that arrives after the limit is still recorded and its file kept', async (t) => {
  const { svc, backups, workers } = fixture(t, { limitMs: 5 });
  const run = svc.run();
  await settle();
  const { now } = workers[0]!.job,
    file = Db.backupFile(backups, now);
  fs.writeFileSync(file, 'complete');
  workers[0]!.emit('message', { result: { file, bytes: 8, at: now, ms: 9, pruned: [] } });
  workers[0]!.emit('exit', 0);
  assert.equal((await run).file, file);
  assert.equal(svc.status().lastFile, file);
  assert.ok(fs.existsSync(file));
});

test('a failed scheduled snapshot waits an hour and stops after three tries a night', async (t) => {
  const due = Date.UTC(2026, 11, 8, 2, 0);
  let now = due;
  const { svc, workers } = fixture(t, { clock: () => now }, (w) =>
    queueMicrotask(() => w.emit('message', { error: 'no space' })),
  );
  const tickAt = async (at: number) => {
    now = at;
    svc.tick();
    await settle();
    return workers.length;
  };
  assert.equal(await tickAt(due + 60_000), 1);
  assert.equal(await tickAt(due + 120_000), 1, 'not again a minute later');
  assert.equal(await tickAt(due + 60_000 + RETRY_AFTER_MS), 2);
  assert.equal(await tickAt(due + 60_000 + 2 * RETRY_AFTER_MS), 3);
  assert.equal(await tickAt(due + 60_000 + 5 * RETRY_AFTER_MS), 3, 'three tries, then wait for tomorrow');
  assert.equal(await tickAt(due + 86_400_000 + 60_000), 4);
});

test('a failed VACUUM leaves no partial snapshot behind', (t) => {
  const { db, backups } = fixture(t);
  const exec = db.db.exec;
  db.db.exec = () => {
    throw Error('database or disk is full');
  };
  t.after(() => {
    db.db.exec = exec;
  });
  assert.throws(() => db.backup(backups, 3, Date.UTC(2026, 11, 8, 2, 0)), /disk is full/);
  assert.deepEqual(fs.readdirSync(backups), []);
});
