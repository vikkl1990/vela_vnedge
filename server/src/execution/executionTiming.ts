import type { ScannerRunTiming } from '../scanners/runTiming.ts';
import type { Db } from '../db.ts';
import type { ExitPumpEvent } from './paperExitPump.ts';

/** Buffered diagnostics only. Writes never run inside a fill transaction. */
export class ExecutionTiming {
  private queue: ExitPumpEvent[] = [];
  private scans: ScannerRunTiming[] = [];
  private dropped = 0;
  private failures = 0;
  private lastPrune = 0;
  constructor(privateDb: Db) {
    this.db = privateDb;
    privateDb.db.exec(`CREATE TABLE IF NOT EXISTS execution_timing(
  id INTEGER PRIMARY KEY,at INTEGER NOT NULL,kind TEXT NOT NULL,symbol TEXT,book INTEGER,ready_at INTEGER,started_at INTEGER,received_at INTEGER,exchange_at INTEGER,delay_ms REAL,error TEXT);
  CREATE INDEX IF NOT EXISTS execution_timing_at ON execution_timing(at);
  CREATE TABLE IF NOT EXISTS scanner_run_timing(id INTEGER PRIMARY KEY,scanner_id TEXT NOT NULL,symbol TEXT NOT NULL,tf TEXT NOT NULL,bar_closed_at INTEGER NOT NULL,requested_at INTEGER NOT NULL,completed_at INTEGER NOT NULL,elapsed_ms REAL NOT NULL,worker_ms REAL NOT NULL,ok INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS scanner_run_timing_at ON scanner_run_timing(completed_at);`);
  }
  private db: Db;
  record(event: ExitPumpEvent) {
    if (this.queue.length + this.scans.length >= 2000) {
      this.dropped++;
      return;
    }
    this.queue.push({ ...event });
  }
  recordScan(run: ScannerRunTiming) {
    if (this.queue.length + this.scans.length >= 2000) {
      this.dropped++;
      return;
    }
    if (
      ![run.barClosedAt, run.requestedAt, run.completedAt, run.elapsedMs, run.workerMs].every(
        Number.isFinite,
      ) ||
      run.elapsedMs < 0 ||
      run.workerMs < 0
    )
      return;
    this.scans.push({ ...run });
  }
  flush(now = Date.now()) {
    // Keep each synchronous diagnostic transaction short even after a scanner burst.
    const rows = this.queue.splice(0, 100);
    const scans = this.scans.splice(0, 100 - rows.length);
    try {
      this.db.transaction(() => {
        for (const e of rows)
          this.db.run(
            'INSERT INTO execution_timing(at,kind,symbol,book,ready_at,started_at,received_at,exchange_at,delay_ms,error) VALUES(?,?,?,?,?,?,?,?,?,?)',
            e.at,
            e.kind,
            e.symbol ?? null,
            e.book ?? null,
            e.readyAt ?? null,
            e.startedAt ?? null,
            e.receivedAt ?? null,
            e.exchangeAt ?? null,
            e.delayMs ?? null,
            e.error ?? null,
          );
        for (const r of scans)
          this.db.run(
            'INSERT INTO scanner_run_timing(scanner_id,symbol,tf,bar_closed_at,requested_at,completed_at,elapsed_ms,worker_ms,ok) VALUES(?,?,?,?,?,?,?,?,?)',
            r.scannerId,
            r.symbol,
            r.tf,
            r.barClosedAt,
            r.requestedAt,
            r.completedAt,
            r.elapsedMs,
            r.workerMs,
            r.ok ? 1 : 0,
          );
        if (now - this.lastPrune >= 60000) {
          this.db.run(
            'DELETE FROM scanner_run_timing WHERE completed_at<? OR id IN (SELECT id FROM scanner_run_timing ORDER BY id DESC LIMIT -1 OFFSET 50000)',
            now - 14 * 86400000,
          );
          this.db.run(
            'DELETE FROM execution_timing WHERE at<? OR id IN (SELECT id FROM execution_timing ORDER BY id DESC LIMIT -1 OFFSET 50000)',
            now - 14 * 86400000,
          );
        }
      });
      if (now - this.lastPrune >= 60000) this.lastPrune = now;
    } catch {
      this.failures++;
      this.dropped += rows.length + scans.length;
    }
  }
  view(now = Date.now()) {
    return {
      at: now,
      queued: this.queue.length + this.scans.length,
      batchLimit: 100,
      dropped: this.dropped,
      failures: this.failures,
      retention: '14 days / 50,000 observations; timing only, not promotion evidence',
      summary: this.db.all(
        'SELECT kind,book,count(*) observations,sum(error IS NOT NULL) errors,max(delay_ms) maxLoopDelayMs,max(at-started_at) maxFetchMs,max(started_at-ready_at) maxQueueMs FROM execution_timing WHERE at>=? GROUP BY kind,book',
        now - 86400000,
      ),
      recent: this.db.all('SELECT * FROM execution_timing ORDER BY id DESC LIMIT 30'),
      scanners: this.db.all(
        `SELECT scanner_id scannerId,tf,count(*) observations,sum(ok=0) failures,
        max(requested_at-bar_closed_at) maxDispatchMs,max(completed_at-bar_closed_at) maxCompletionMs,
        round(avg(worker_ms)) averageWorkerMs,max(worker_ms) maxWorkerMs,
        max(max(0,elapsed_ms-worker_ms)) maxDispatchAndWaitMs
        FROM scanner_run_timing WHERE completed_at>=? GROUP BY scanner_id,tf ORDER BY maxCompletionMs DESC LIMIT 50`,
        now - 86400000,
      ),
      recentScans: this.db.all('SELECT * FROM scanner_run_timing ORDER BY id DESC LIMIT 30'),
      levelRejections: this.db.all(
        `SELECT id,at,scanner_id scannerId,symbol,tf,side,price,sl,tp,action
        FROM signals WHERE at>=? AND action IN ('rejected:target invalid after tick rounding','rejected:stop invalid after tick rounding') ORDER BY at DESC LIMIT 30`,
        now - 86400000,
      ),
    };
  }
}
