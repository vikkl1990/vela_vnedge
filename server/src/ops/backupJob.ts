import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { BackupResult } from '../db.ts';
import {
  buildSnapshot,
  bundleIdentity,
  removeUnpublishedSidecars,
  resultFor,
  snapshotPaths,
  syncPath,
} from './backupSnapshot.ts';

export const JOB_LIMIT = 20 * 60_000;
const DAY = 86_400_000;
export interface SnapshotRequest {
  file: string;
  dir: string;
  // Absent on workers launched by an engine that predates the scheduler upgrade.
  reason?: string;
  due?: number;
}
interface Journal {
  file: string;
  due: number;
  attempts: number;
  at: number;
  next: number;
  stage?: string;
  error?: string;
  identity?: string;
  result?: BackupResult;
}

export function isPublished(req: SnapshotRequest, state: Journal) {
  return (
    !!state.result &&
    state.file === req.file &&
    state.at === state.result.at &&
    state.result.file === snapshotPaths(req.dir, state.at).main &&
    !!state.identity &&
    state.identity === bundleIdentity(req.dir, state.at, state.file)
  );
}

export const receipt = (dir: string) => path.join(dir, '.snapshot-state.json');
export function readJournal(dir: string): Journal | undefined {
  const dest = receipt(dir);
  if (!fs.existsSync(dest)) return;
  const state: Journal = JSON.parse(fs.readFileSync(dest, 'utf8'));
  if (
    !Number.isSafeInteger(state.at) ||
    !Number.isSafeInteger(state.next) ||
    !Number.isSafeInteger(state.attempts) ||
    !Number.isSafeInteger(state.due)
  )
    throw Error('Invalid snapshot state');
  return state;
}
function save(dir: string, state: Journal) {
  const tmp = receipt(dir) + '.tmp-' + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
  syncPath(tmp);
  fs.renameSync(tmp, receipt(dir));
  syncPath(dir);
}

export function latestDue(now: number, hourUtc: number) {
  const due = new Date(now);
  due.setUTCHours(hourUtc, 0, 0, 0);
  return due.getTime() > now ? due.getTime() - DAY : due.getTime();
}
export function retryTime(due: number, attempts: number, now: number) {
  return attempts >= 3 ? due + DAY : Math.min(due + DAY, now + (attempts === 1 ? 15 : 60) * 60000);
}
function lastRecorded(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare("SELECT v FROM kv WHERE k='ops.backup.last'").get();
    return row ? Number(JSON.parse(String(row.v)).at) : 0;
  } finally {
    db.close();
  }
}

function cleanStage(dir: string, state: Journal) {
  if (!state.stage) return;
  if (!/^\.building-[a-f0-9-]{36}$/.test(state.stage)) throw Error('Invalid snapshot staging path');
  const stage = path.join(dir, state.stage);
  if (!fs.existsSync(stage)) return;
  if (!fs.lstatSync(stage).isDirectory()) throw Error('Invalid snapshot staging directory');
  const published = snapshotPaths(dir, state.at).main,
    source = snapshotPaths(stage, state.at).main;
  const a = fs.lstatSync(published, { throwIfNoEntry: false }),
    b = fs.lstatSync(source, { throwIfNoEntry: false });
  if (a?.isFile() && b?.isFile() && a.dev === b.dev && a.ino === b.ino) {
    // Journal linking was last, after all verification. A crash may have lost just the acknowledgement.
    state.result = resultFor(published, state.at);
    state.identity = bundleIdentity(dir, state.at, state.file);
    state.next = 0;
    delete state.error;
    save(dir, state);
  } else if (!a) removeUnpublishedSidecars(dir, stage, state.at);
  fs.rmSync(stage, { recursive: true, force: true });
}

export async function runJob(req: SnapshotRequest) {
  const { dir, file } = req;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw Error('Invalid snapshot destination');
  // This empty, private SQLite file provides an OS-released process lock, separate from the trading database.
  const lockfile = path.join(dir, '.snapshot.lock');
  fs.closeSync(
    fs.openSync(lockfile, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600),
  );
  const lock = new DatabaseSync(lockfile);
  try {
    lock.exec('PRAGMA busy_timeout=500; BEGIN IMMEDIATE');
    const now = Date.now();
    const due = req.due ?? latestDue(now, 2);
    const state = readJournal(dir);
    if (state && state.file !== file) throw Error('Snapshot source changed');
    if (state?.stage) {
      cleanStage(dir, state);
      delete state.stage;
      if (!state.result && !state.error) {
        state.error = 'Snapshot interrupted before publication';
        state.next = retryTime(state.due, state.attempts, now);
      }
      save(dir, state);
    }
    const scheduled = req.reason === undefined || req.reason === 'scheduled';
    if (
      scheduled &&
      state?.result &&
      state.result.at >= due &&
      isPublished(req, state) &&
      (req.reason === 'scheduled' || lastRecorded(file) < state.result.at)
    )
      return state.result;
    if (scheduled && state && state.due === due && state.next > now) throw Error('Backoff in effect');
    const attempts = state && state.due === due && !state.result ? state.attempts + 1 : 1;
    const stage = '.building-' + randomUUID(),
      folder = path.join(dir, stage);
    const pending: Journal = { file, due, at: now, attempts, stage, next: retryTime(due, attempts, now) };
    save(dir, pending);
    try {
      fs.mkdirSync(folder, { mode: 0o700 });
      const result = await buildSnapshot(file, dir, now, folder);
      pending.identity = bundleIdentity(dir, now, file);
      if (!pending.identity) throw Error('Incomplete published snapshot');
      pending.result = result;
      pending.next = 0;
      save(dir, pending);
      return result;
    } catch (err) {
      pending.error =
        'Snapshot failed: ' + (err instanceof Error ? err.message : 'unknown error').slice(0, 160);
      pending.next = retryTime(due, attempts, Date.now());
      save(dir, pending);
      throw err;
    } finally {
      cleanStage(dir, pending);
      delete pending.stage;
      save(dir, pending);
    }
  } finally {
    lock.close();
  }
}

// The engine may stop waiting before the copy completes. The job and its lock must survive that timeout.
if (import.meta.main) {
  const timeout = setTimeout(() => process.exit(124), JOB_LIMIT);
  try {
    await runJob(JSON.parse(process.argv[2]));
  } catch (err) {
    process.exitCode = err instanceof Error && 'errcode' in err && err.errcode === 5 ? 75 : 1;
  } finally {
    clearTimeout(timeout);
  }
}
