import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { Db } from '../src/db.ts';
import { BackupService } from '../src/ops/backup.ts';
import { isPublished, latestDue, readJournal, receipt, retryTime, runJob } from '../src/ops/backupJob.ts';
import { buildSnapshot, copyDatabase, snapshotPaths } from '../src/ops/backupSnapshot.ts';

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vnedge-nightly-'));
  const file = path.join(root, 'vnedge.db'),
    dir = path.join(root, 'backups');
  const db = new Db(file);
  fs.mkdirSync(dir, { mode: 0o700 });
  t.after(() => {
    db.db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, db, file, dir };
}
function legacy(file: string, dir: string) {
  return new Worker(new URL('../src/ops/backupWorker.ts', import.meta.url), {
    workerData: { file, dir, keepDays: 14 },
    env: { PATH: process.env.PATH },
  });
}
async function waitFor(check: () => boolean) {
  const deadline = Date.now() + 15000;
  while (!check()) {
    if (Date.now() > deadline) throw Error('Snapshot deadline exceeded');
    await sleep(5);
  }
}

test('WAL copy holds one source view through concurrent transactions and does not stop the writer', async (t) => {
  const { db, file, dir } = fixture(t);
  db.db.exec(
    'CREATE TABLE proof(id INTEGER PRIMARY KEY,payload BLOB); INSERT INTO proof VALUES (1,zeroblob(4194304))',
  );
  db.kvSet('before', true);
  const to = path.join(dir, 'copy.db');
  const copying = copyDatabase(file, to, 0, 2);
  for (let i = 2; i <= 12; i++) {
    db.db.exec('INSERT INTO proof VALUES (' + i + ',zeroblob(4096))');
    await sleep(1);
  }
  await copying;
  const snapshot = new DatabaseSync(to, { readOnly: true });
  try {
    assert.equal(snapshot.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    assert.equal(snapshot.prepare('SELECT count(*) n FROM proof').get()?.n, 1);
    assert.equal(db.get<{ n: number }>('SELECT count(*) n FROM proof')?.n, 12);
    assert.equal(fs.statSync(to).mode & 0o777, 0o600);
  } finally {
    snapshot.close();
  }
});

test('missing or damaged authentication never publishes a journal, consumes old backups or retries once a minute', async (t) => {
  const { root, db, dir } = fixture(t);
  const old = path.join(dir, 'vnedge-20210101-000001.db');
  fs.writeFileSync(old, 'preserve');
  fs.utimesSync(old, new Date(0), new Date(0));
  fs.writeFileSync(path.join(root, 'auth-migration.json'), '{"version":1}');
  const svc = () => new BackupService(db, dir, () => ({ hourUtc: 2, keepDays: 1 }));
  const first = svc();
  await assert.rejects(first.run('scheduled'), /authentication source/);
  const pending = readJournal(dir)!;
  assert.equal(pending.attempts, 1);
  assert.equal(first.status().nextAt, pending.next);
  assert.ok(pending.next > Date.now());
  await assert.rejects(svc().run('scheduled'), /deferred/);
  assert.deepEqual(readJournal(dir), pending);
  fs.writeFileSync(path.join(root, 'auth.db'), 'bad database');
  await assert.rejects(svc().run('api'));
  assert.equal(db.kvGet('ops.backup.last'), undefined);
  assert.deepEqual(
    Db.listBackups(dir).map((r) => r.file),
    [old],
  );
  assert.equal(fs.readFileSync(old, 'utf8'), 'preserve');
  assert.ok(!fs.readdirSync(dir).some((n) => n.startsWith('.building-')));
});

test('same-second snapshots and space shortages cannot clobber an existing generation', async (t) => {
  const { dir, file } = fixture(t);
  const at = Date.now(),
    dest = snapshotPaths(dir, at),
    stage = fs.mkdtempSync(path.join(dir, 'stage-'));
  fs.writeFileSync(dest.main, 'already archived');
  await assert.rejects(buildSnapshot(file, dir, at, stage), /already exists/);
  assert.equal(fs.readFileSync(dest.main, 'utf8'), 'already archived');
  const other = path.join(stage, 'space.db');
  await assert.rejects(copyDatabase(file, other, Number.MAX_SAFE_INTEGER), /Insufficient space/);
  assert.equal(fs.existsSync(other), false);
});

test('retry backoff is persisted, bounded per due day and resets for the next snapshot', async (t) => {
  const { dir, file, root } = fixture(t);
  const now = Date.now(),
    due = latestDue(now, 2),
    day = 86400000;
  assert.equal(latestDue(due - 1, 2), due - day);
  assert.equal(latestDue(due, 2), due);
  assert.equal(retryTime(due, 1, due + 1), due + 900001);
  assert.equal(retryTime(due, 2, due + 1), due + 3600001);
  assert.equal(retryTime(due, 3, due + 1), due + day);
  fs.writeFileSync(path.join(root, 'auth-migration.json'), '{"version":1}');
  for (let i = 1; i <= 3; i++) {
    await assert.rejects(runJob({ dir, file, due, reason: 'scheduled' }), /authentication source/);
    const r = readJournal(dir)!;
    assert.equal(r.attempts, i);
    await assert.rejects(runJob({ dir, file, due, reason: 'scheduled' }), /Backoff/);
    if (i < 3) fs.writeFileSync(receipt(dir), JSON.stringify({ ...r, next: 0 }));
    else assert.equal(r.next, due + day);
  }
  fs.unlinkSync(path.join(root, 'auth-migration.json'));
  const r = await runJob({ dir, file, due: due + day, reason: 'scheduled' });
  assert.equal(readJournal(dir)?.attempts, 1);
  assert.ok(fs.existsSync(r.file));
});

test('legacy waiter termination leaves an independent job. A retry accepts its receipt once, retaining old bundles', async (t) => {
  const { db, dir, file } = fixture(t);
  db.db.exec('CREATE TABLE payload(v BLOB);INSERT INTO payload VALUES(zeroblob(33554432))');
  db.kvSet('proof', { ok: true });
  const old = path.join(dir, 'vnedge-20210101-000001.db');
  fs.writeFileSync(old, 'retain');
  fs.utimesSync(old, new Date(0), new Date(0));
  const w = legacy(file, dir);
  await waitFor(() => !!readJournal(dir));
  await w.terminate();
  db.kvSet('still-writing', true);
  const again = legacy(file, dir);
  const reply = await new Promise<{ result?: { file: string; at: number; bytes: number }; error?: string }>(
    (resolve, reject) => {
      again.once('message', resolve);
      again.once('error', reject);
    },
  );
  assert.ok(reply.result, reply.error);
  const snap = readJournal(dir)!;
  assert.equal(snap.result?.file, reply.result.file);
  assert.equal(snap.attempts, 1);
  assert.equal(snap.stage, undefined);
  assert.equal(fs.readFileSync(old, 'utf8'), 'retain');
  const copy = new Db(reply.result.file, { readOnly: true });
  try {
    assert.deepEqual(copy.kvGet('proof'), { ok: true });
  } finally {
    copy.db.close();
  }
  const svc = new BackupService(db, dir, () => ({ hourUtc: 2, keepDays: 1 }));
  assert.equal((await svc.run('scheduled')).file, reply.result.file);
  assert.equal(Db.listBackups(dir).length, 2);
  assert.equal(db.kvGet<{ file: string }>('ops.backup.last')?.file, reply.result.file);
});

test('recovery only unlinks unpublished sidecars from the owned stage', async (t) => {
  const { dir, file } = fixture(t),
    at = Date.now() - 10000;
  const stage = '.building-12345678-0000-0000-0000-000000000000',
    folder = path.join(dir, stage);
  fs.mkdirSync(folder);
  const src = snapshotPaths(folder, at),
    dest = snapshotPaths(dir, at);
  fs.writeFileSync(src.auth, 'partial');
  fs.linkSync(src.auth, dest.auth);
  fs.writeFileSync(dest.marker, 'external');
  fs.writeFileSync(
    receipt(dir),
    JSON.stringify({ stage, file, at, due: latestDue(at, 2), attempts: 1, next: 0 }),
  );
  await assert.rejects(runJob({ dir, file, reason: 'scheduled' }), /Backoff/);
  const cleaned = readJournal(dir)!;
  assert.equal(cleaned.stage, undefined);
  assert.match(cleaned.error!, /interrupted/);
  assert.ok(cleaned.next > Date.now());
  assert.ok(!fs.existsSync(dest.auth) && !fs.existsSync(folder));
  assert.equal(fs.readFileSync(dest.marker, 'utf8'), 'external');
  assert.equal(Db.listBackups(dir).length, 0);
});

test('a completed receipt cannot be replayed after the auth database is replaced', async (t) => {
  const { dir, file, root } = fixture(t);
  const db = new DatabaseSync(path.join(root, 'auth.db'));
  db.exec('CREATE TABLE users(id); CREATE TABLE sessions(id); CREATE TABLE share_links(id)');
  db.close();
  fs.writeFileSync(path.join(root, 'auth-migration.json'), '{"version":1}');
  const req = { dir, file, reason: 'scheduled' };
  const snapshot = await runJob(req);
  const state = readJournal(dir)!;
  assert.ok(isPublished(req, state));
  const auth = snapshotPaths(dir, snapshot.at).auth;
  fs.renameSync(auth, auth + '.original');
  fs.copyFileSync(auth + '.original', auth);
  assert.equal(isPublished(req, state), false);
});

test('an unrelated lock holder cannot cause a stale snapshot to be reported as a new backup', async (t) => {
  const { dir, file, db } = fixture(t);
  const saved = await runJob({ file, dir, reason: 'manual' });
  db.kvSet('ops.backup.last', saved);
  const lock = new DatabaseSync(path.join(dir, '.snapshot.lock'));
  try {
    lock.exec('BEGIN IMMEDIATE');
    const w = legacy(file, dir);
    const response = await new Promise<{ result?: unknown; error?: string }>((resolve, reject) => {
      w.once('message', resolve);
      w.once('error', reject);
    });
    assert.ok(response.error);
    assert.equal(response.result, undefined);
    assert.equal(Db.listBackups(dir).length, 1);
  } finally {
    lock.close();
  }
});
