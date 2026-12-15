import { constants as flags } from 'node:fs';
import fs from 'node:fs';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import type { BackupResult } from '../db.ts';

const MiB = 1024 * 1024;
export const RESERVE_BYTES = 2048 * MiB;

export function syncPath(file: string) {
  const fd = fs.openSync(file, flags.O_RDONLY | flags.O_NOFOLLOW);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function exclusive(file: string) {
  fs.closeSync(fs.openSync(file, 'wx', 0o600));
}

function scalar(db: DatabaseSync, pragma: 'page_count' | 'page_size') {
  return Number(db.prepare('PRAGMA ' + pragma).get()![pragma]);
}

function free(dir: string) {
  const s = fs.statfsSync(dir);
  return s.bavail * s.bsize;
}

function regular(file: string) {
  if (!fs.lstatSync(file).isFile()) throw Error('Snapshot source must be a regular file');
}

// Evidence tables are created when their respective execution modules start.
// Compare every protected table present in the pinned view, even on installations mid-migration.
function protectedRows(db: DatabaseSync) {
  const tables = [
    'orders',
    'positions',
    'signals',
    'entry_fill_evidence',
    'paper_exit_reports',
    'users',
    'sessions',
    'share_links',
  ];
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
  return JSON.stringify(
    tables.map((t) => (exists.get(t) ? db.prepare('SELECT count(*) AS n FROM ' + t).get()!.n : null)),
  );
}

function validateDatabase(file: string, rows: string, auth = false) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const check = db.prepare('PRAGMA quick_check(1)').all();
    if (check.length !== 1 || check[0].quick_check !== 'ok') throw Error('Snapshot integrity check failed');
    const tables = auth ? ['users', 'sessions', 'share_links'] : ['kv', 'orders', 'positions', 'signals'];
    const stmt = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
    for (const t of tables) if (!stmt.get(t)) throw Error('Snapshot schema incomplete');
    if (protectedRows(db) !== rows) throw Error('Protected snapshot counts changed');
  } finally {
    db.close();
  }
}

export async function copyDatabase(from: string, to: string, reserve = RESERVE_BYTES, rate = 512) {
  regular(from);
  let rows: string;
  const db = new DatabaseSync(from, { readOnly: true });
  try {
    // Pin one WAL read view. Otherwise concurrent inserts can restart the online copy on every batch.
    db.exec('PRAGMA busy_timeout=1500; PRAGMA query_only=ON; BEGIN; SELECT count(*) FROM sqlite_master;');
    const pageSize = scalar(db, 'page_size');
    const bytes = scalar(db, 'page_count') * pageSize;
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || free(path.dirname(to)) < bytes + reserve)
      throw Error('Insufficient space for snapshot and journal headroom');
    rows = protectedRows(db);
    exclusive(to);
    let batches = 0;
    await backup(db, to, {
      rate,
      progress({ remainingPages }) {
        if (++batches % 32 === 0 && free(path.dirname(to)) < remainingPages * pageSize + reserve)
          throw Error('Disk headroom exhausted during snapshot');
      },
    });
    if (fs.statSync(to).size !== bytes) throw Error('Incomplete online copy');
  } finally {
    db.close();
  }
  syncPath(to);
  return rows;
}

export function snapshotPaths(dir: string, at: number) {
  const stamp = new Date(at).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const base = path.join(dir, 'vnedge-' + stamp);
  return { main: base + '.db', auth: base + '.auth.db', marker: base + '.auth-migration.json' };
}

export function resultFor(file: string, at: number): BackupResult {
  return { file, at, bytes: fs.statSync(file).size, ms: Date.now() - at, pruned: [] };
}

// A retry can reuse a receipt only if the entire published generation is still in place.
export function bundleIdentity(dir: string, at: number, file: string) {
  const paths = snapshotPaths(dir, at);
  const origin = path.dirname(file);
  const migrated = fs.existsSync(path.join(origin, 'auth-migration.json'));
  if (migrated !== fs.existsSync(path.join(origin, 'auth.db'))) return;
  const identity = [];
  for (const name of [paths.main, paths.auth, paths.marker]) {
    const st = fs.lstatSync(name, { throwIfNoEntry: false, bigint: true });
    if (name !== paths.main && !migrated) {
      if (st) return;
      continue;
    }
    if (!st?.isFile() || !st.size) return;
    identity.push([st.dev, st.ino, st.size, st.mtimeNs].join('/'));
  }
  return identity.join(',');
}

/** Only a private staging directory is disposable. Publish the journal last, with no replacement. */
export async function buildSnapshot(file: string, dir: string, at: number, stage: string) {
  const origin = path.dirname(file),
    auth = path.join(origin, 'auth.db'),
    marker = path.join(origin, 'auth-migration.json');
  const migrated = fs.existsSync(marker);
  if (migrated !== fs.existsSync(auth)) throw Error('Incomplete authentication source');
  const to = snapshotPaths(dir, at),
    work = snapshotPaths(stage, at);
  for (const dest of [
    to.marker,
    ...[to.main, to.auth].flatMap((name) => ['', '-wal', '-shm', '-journal'].map((suffix) => name + suffix)),
  ])
    if (fs.lstatSync(dest, { throwIfNoEntry: false })) throw Error('Snapshot name already exists');
  if (migrated) {
    regular(marker);
    const receipt = fs.readFileSync(marker);
    if (JSON.parse(receipt.toString()).version !== 1) throw Error('Invalid migration receipt');
    validateDatabase(work.auth, await copyDatabase(auth, work.auth), true);
    fs.writeFileSync(work.marker, receipt, { flag: 'wx', mode: 0o600 });
    syncPath(work.marker);
  }
  validateDatabase(work.main, await copyDatabase(file, work.main));
  if (
    migrated !== fs.existsSync(marker) ||
    migrated !== fs.existsSync(auth) ||
    (migrated && !fs.readFileSync(marker).equals(fs.readFileSync(work.marker)))
  )
    throw Error('Authentication migration changed during snapshot');
  try {
    if (migrated) {
      fs.linkSync(work.auth, to.auth);
      fs.linkSync(work.marker, to.marker);
      syncPath(dir);
    }
    fs.linkSync(work.main, to.main);
    syncPath(dir);
    // Age alone is not an archive receipt. Only a verified off-host transfer may remove a bundle.
    return resultFor(to.main, at);
  } catch (err) {
    if (!fs.existsSync(to.main)) removeUnpublishedSidecars(dir, stage, at);
    throw err;
  }
}

export function removeUnpublishedSidecars(dir: string, stage: string, at: number) {
  const dest = snapshotPaths(dir, at),
    temp = snapshotPaths(stage, at);
  for (const key of ['auth', 'marker'] as const) {
    const a = fs.lstatSync(dest[key], { throwIfNoEntry: false }),
      b = fs.lstatSync(temp[key], { throwIfNoEntry: false });
    if (a?.isFile() && b?.isFile() && a.dev === b.dev && a.ino === b.ino) fs.unlinkSync(dest[key]);
  }
}
