/**
 * Nightly SQLite snapshots (`VACUUM INTO data/backups/vnedge-YYYYMMDD-HHMMSS.db`) with
 * retention, plus on-demand runs for `POST /api/ops/backup`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { Db, type BackupResult } from '../db.ts';
import { logger } from '../log.ts';

const log = logger.scoped('backup');

/** A run is abandoned after this long. The database is several GB and `VACUUM INTO` slows down under load. */
export const SNAPSHOT_LIMIT_MS = 30 * 60_000;
/** A failed scheduled run is retried after this long, at most `ATTEMPTS_PER_SLOT` times for one scheduled hour. */
export const RETRY_AFTER_MS = 60 * 60_000;
export const ATTEMPTS_PER_SLOT = 3;

export interface SnapshotJob {
  file: string;
  dir: string;
  keepDays: number;
  now: number;
}
export type SnapshotWorker = Pick<Worker, 'once' | 'terminate'>;
export interface BackupOptions {
  limitMs?: number;
  clock?: () => number;
  spawn?: (job: SnapshotJob) => SnapshotWorker;
}

const spawnWorker = (job: SnapshotJob): SnapshotWorker =>
  new Worker(new URL('./backupWorker.ts', import.meta.url), {
    workerData: job,
    env: { PATH: process.env.PATH },
    resourceLimits: { maxOldGenerationSizeMb: 128 },
  });

export interface BackupStatus {
  dir: string;
  lastAt: number | null;
  lastFile: string | null;
  lastBytes: number | null;
  lastMs: number | null;
  lastError: string | null;
  count: number;
  failures: number;
  nextAt: number | null;
  running: boolean;
}

export class BackupService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<BackupResult> | null = null;
  private state = {
    lastAt: null as number | null,
    lastFile: null as string | null,
    lastBytes: null as number | null,
    lastMs: null as number | null,
    lastError: null as string | null,
    count: 0,
    failures: 0,
  };

  private db: Db;
  readonly dir: string;
  private cfg: () => { hourUtc: number; keepDays: number };

  private opts: Required<BackupOptions>;
  private slot = { due: 0, tries: 0, failedAt: 0 };

  constructor(
    db: Db,
    dir: string,
    cfg: () => { hourUtc: number; keepDays: number },
    opts: BackupOptions = {},
  ) {
    this.opts = { limitMs: SNAPSHOT_LIMIT_MS, clock: Date.now, spawn: spawnWorker, ...opts };
    this.db = db;
    this.dir = dir;
    this.cfg = cfg;
    const persisted = db.kvGet<{ at: number; file: string; bytes: number }>('ops.backup.last');
    if (persisted) {
      this.state.lastAt = persisted.at;
      this.state.lastFile = persisted.file;
      this.state.lastBytes = persisted.bytes;
    }
  }

  /** Run a snapshot now. Concurrent calls share the in-flight run. */
  run(reason = 'manual'): Promise<BackupResult> {
    if (this.running) return this.running;
    const p = (async () => {
      try {
        const r =
          this.db.file === ':memory:' ? this.db.backup(this.dir, this.cfg().keepDays) : await this.snapshot();
        this.state.lastAt = r.at;
        this.state.lastFile = r.file;
        this.state.lastBytes = r.bytes;
        this.state.lastMs = r.ms;
        this.state.lastError = null;
        this.state.count++;
        try {
          this.db.kvSet('ops.backup.last', { at: r.at, file: r.file, bytes: r.bytes });
        } catch {
          /* non-fatal */
        }
        log.info(
          `snapshot (${reason}): ${path.basename(r.file)} ${(r.bytes / 1024 / 1024).toFixed(1)} MB in ${r.ms} ms${r.pruned.length ? `, pruned ${r.pruned.length}` : ''}`,
        );
        return r;
      } catch (e: any) {
        this.state.failures++;
        this.state.lastError = String(e?.message ?? e).slice(0, 300);
        log.error(`snapshot (${reason}) failed: ${this.state.lastError}`);
        throw e;
      }
    })();
    this.running = p;
    void p
      .catch(() => {
        /* reported above */
      })
      .finally(() => {
        if (this.running === p) this.running = null;
      });
    return p;
  }

  /**
   * One snapshot in a worker thread. `terminate()` cannot interrupt a native `VACUUM INTO`, so a run past its limit
   * settles only when the worker has really gone: until then `run` hands out this same promise, and no second copy
   * starts beside the first. A worker that goes without answering leaves nothing recorded, so its files are removed.
   */
  private snapshot(): Promise<BackupResult> {
    const now = this.opts.clock();
    const job = { file: this.db.file, dir: this.dir, keepDays: this.cfg().keepDays, now };
    return new Promise<BackupResult>((resolve, reject) => {
      const worker = this.opts.spawn(job);
      let timedOut = false,
        answered = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        log.warn(
          `snapshot passed its ${Math.round(this.opts.limitMs / 60_000)} min limit; stopping its worker`,
        );
        void worker.terminate();
      }, this.opts.limitMs);
      worker.once('message', (m) => {
        answered = true;
        clearTimeout(timeout);
        if (m.result) resolve(m.result);
        else reject(Error(m.error));
      });
      worker.once('error', (e) => {
        if (!timedOut) reject(e);
      });
      worker.once('exit', (code) => {
        clearTimeout(timeout);
        if (answered) return;
        const file = Db.backupFile(this.dir, now);
        for (const suffix of ['.db', '.auth.db', '.auth-migration.json'])
          fs.rmSync(file.replace(/\.db$/, suffix), { force: true });
        reject(
          Error(
            timedOut ? 'snapshot worker timed out' : `snapshot worker exited before completion (${code})`,
          ),
        );
      });
    });
  }

  /** Next scheduled run: today at `hourUtc` if still ahead, else tomorrow. */
  nextAt(now = Date.now()): number {
    const d = new Date(now);
    d.setUTCHours(this.cfg().hourUtc, 0, 0, 0);
    if (d.getTime() <= now) d.setUTCDate(d.getUTCDate() + 1);
    return d.getTime();
  }

  /** Check once a minute whether the scheduled time has passed since the last run. */
  start() {
    this.stop();
    this.timer = setInterval(() => this.tick(), 60_000);
    this.timer.unref();
  }

  /** Start the scheduled snapshot when one is owed. Failures are spaced out and capped: each try can cost GBs. */
  tick(): void {
    const now = this.opts.clock();
    const due = this.nextAt(now - 86_400_000); // the most recent scheduled instant at or before now
    if (this.running || due > now || (this.state.lastAt !== null && this.state.lastAt >= due)) return;
    if (this.slot.due !== due) this.slot = { due, tries: 0, failedAt: 0 };
    const slot = this.slot;
    if (slot.tries >= ATTEMPTS_PER_SLOT || now - slot.failedAt < RETRY_AFTER_MS) return;
    slot.tries++;
    void this.run('scheduled').catch(() => {
      slot.failedAt = this.opts.clock(); // run() has logged it
    });
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  status(): BackupStatus {
    return { dir: this.dir, ...this.state, nextAt: this.nextAt(), running: this.running !== null };
  }
}
