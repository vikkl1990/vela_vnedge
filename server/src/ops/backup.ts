/**
 * Nightly and on-demand SQLite snapshots. File-backed bundles are retained until verified off-host.
 */
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { Db, BackupResult } from '../db.ts';
import { JOB_LIMIT, latestDue, retryTime } from './backupJob.ts';
import { logger } from '../log.ts';

const log = logger.scoped('backup');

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
  private retryAt = 0;
  private scheduleFailures = 0;
  private lastDue = 0;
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

  constructor(db: Db, dir: string, cfg: () => { hourUtc: number; keepDays: number }) {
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
    const scheduled = reason === 'scheduled';
    const due = latestDue(Date.now(), this.cfg().hourUtc);
    let retryAt = 0;
    const p = (async () => {
      try {
        const r =
          this.db.file === ':memory:'
            ? this.db.backup(this.dir, this.cfg().keepDays)
            : await new Promise<BackupResult>((resolve, reject) => {
                const worker = new Worker(new URL('./backupWorker.ts', import.meta.url), {
                  workerData: {
                    file: this.db.file,
                    dir: this.dir,
                    keepDays: this.cfg().keepDays,
                    reason,
                    due,
                  },
                  env: { PATH: process.env.PATH },
                  resourceLimits: { maxOldGenerationSizeMb: 128 },
                });
                const timeout = setTimeout(() => {
                  void worker.terminate();
                  reject(Error('snapshot worker timed out'));
                }, JOB_LIMIT + 30_000);
                worker.once('message', (m) => {
                  clearTimeout(timeout);
                  if (m.result) resolve(m.result);
                  else {
                    retryAt = Number(m.retryAt) || 0;
                    reject(Error(m.error));
                  }
                });
                worker.once('error', (e) => {
                  clearTimeout(timeout);
                  reject(e);
                });
                worker.once('exit', (code) => {
                  clearTimeout(timeout);
                  reject(Error(`snapshot worker exited before completion (${code})`));
                });
              });
        this.retryAt = 0;
        this.scheduleFailures = 0;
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
        if (scheduled) {
          if (this.lastDue !== due) this.scheduleFailures = 0;
          this.lastDue = due;
          this.scheduleFailures++;
          this.retryAt = retryAt > Date.now() ? retryAt : retryTime(due, this.scheduleFailures, Date.now());
        }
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
    this.timer = setInterval(() => {
      const now = Date.now();
      const due = latestDue(now, this.cfg().hourUtc);
      if (this.lastDue === due && now < this.retryAt) return;
      if (due <= now && (this.state.lastAt === null || this.state.lastAt < due))
        void this.run('scheduled').catch(() => {
          /* logged */
        });
    }, 60_000);
    this.timer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  status(): BackupStatus {
    return {
      dir: this.dir,
      ...this.state,
      nextAt: this.retryAt > Date.now() ? this.retryAt : this.nextAt(),
      running: this.running !== null,
    };
  }
}
