import type { DbOperationTiming } from '../dbTiming.ts';
import type { ScannerRunTiming } from '../scanners/runTiming.ts';
import type { Db } from '../db.ts';
import type { ExitPumpEvent } from './paperExitPump.ts';

/** Buffered diagnostics only. Writes never run inside a fill transaction. */
export class ExecutionTiming {
  private queue: Array<
    | { kind: 'exit'; value: ExitPumpEvent }
    | { kind: 'scan'; value: ScannerRunTiming }
    | { kind: 'operation'; value: DbOperationTiming }
  > = [];
  private dropped = 0;
  private failures = 0;
  private lastPrune = 0;
  constructor(privateDb: Db) {
    this.db = privateDb;
    privateDb.db.exec(`CREATE TABLE IF NOT EXISTS execution_timing(
  id INTEGER PRIMARY KEY,at INTEGER NOT NULL,kind TEXT NOT NULL,symbol TEXT,book INTEGER,ready_at INTEGER,started_at INTEGER,received_at INTEGER,exchange_at INTEGER,delay_ms REAL,error TEXT);
  CREATE INDEX IF NOT EXISTS execution_timing_at ON execution_timing(at);
  CREATE TABLE IF NOT EXISTS scanner_run_timing(id INTEGER PRIMARY KEY,scanner_id TEXT NOT NULL,symbol TEXT NOT NULL,tf TEXT NOT NULL,bar_closed_at INTEGER NOT NULL,requested_at INTEGER NOT NULL,completed_at INTEGER NOT NULL,elapsed_ms REAL NOT NULL,worker_ms REAL NOT NULL,ok INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS scanner_run_timing_at ON scanner_run_timing(completed_at);
  CREATE TABLE IF NOT EXISTS engine_operation_timing(id INTEGER PRIMARY KEY,at INTEGER NOT NULL,operation TEXT NOT NULL,origin TEXT NOT NULL,sql_hash TEXT NOT NULL,elapsed_ms REAL NOT NULL,cpu_ms REAL NOT NULL);
  CREATE INDEX IF NOT EXISTS engine_operation_timing_at ON engine_operation_timing(at);`);
    const columns = new Set(
      this.db.all<{ name: string }>('PRAGMA table_info(scanner_run_timing)').map((r) => r.name),
    );
    for (const name of ['queue_ms', 'queued_at', 'started_at', 'delivered_at'])
      if (!columns.has(name))
        this.db.db.exec('ALTER TABLE scanner_run_timing ADD COLUMN ' + name + ' INTEGER');
  }
  private db: Db;
  record(event: ExitPumpEvent) {
    if (this.queue.length >= 2000) {
      this.dropped++;
      return;
    }
    this.queue.push({ kind: 'exit', value: { ...event } });
  }
  recordScan(run: ScannerRunTiming) {
    if (this.queue.length >= 2000) {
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
    this.queue.push({ kind: 'scan', value: { ...run } });
  }
  recordOperation(run: DbOperationTiming) {
    if (this.queue.length >= 2000) {
      this.dropped++;
      return;
    }
    if (![run.at, run.elapsedMs, run.cpuMs].every(Number.isFinite) || run.elapsedMs < 50 || run.cpuMs < 0)
      return;
    this.queue.push({ kind: 'operation', value: { ...run } });
  }
  flush(now = Date.now()) {
    // Keep each synchronous diagnostic transaction short even after a scanner burst.
    const batch = this.queue.splice(0, 100);
    const rows = batch.flatMap((e) => (e.kind === 'exit' ? [e.value] : []));
    const scans = batch.flatMap((e) => (e.kind === 'scan' ? [e.value] : []));
    const operations = batch.flatMap((e) => (e.kind === 'operation' ? [e.value] : []));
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
            'INSERT INTO scanner_run_timing(scanner_id,symbol,tf,bar_closed_at,requested_at,completed_at,elapsed_ms,worker_ms,ok,queue_ms,queued_at,started_at,delivered_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
            r.scannerId,
            r.symbol,
            r.tf,
            r.barClosedAt,
            r.requestedAt,
            r.completedAt,
            r.elapsedMs,
            r.workerMs,
            r.ok ? 1 : 0,
            r.queueMs ?? null,
            r.queuedAt ?? null,
            r.startedAt ?? null,
            r.deliveredAt ?? null,
          );
        for (const e of operations)
          this.db.run(
            'INSERT INTO engine_operation_timing(at,operation,origin,sql_hash,elapsed_ms,cpu_ms) VALUES(?,?,?,?,?,?)',
            e.at,
            e.operation,
            e.origin,
            e.sqlHash,
            e.elapsedMs,
            e.cpuMs,
          );
        if (now - this.lastPrune >= 60000) {
          this.db.run(
            'DELETE FROM engine_operation_timing WHERE at<? OR id IN (SELECT id FROM engine_operation_timing ORDER BY id DESC LIMIT -1 OFFSET 5000)',
            now - 7 * 86400000,
          );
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
      this.dropped += batch.length;
    }
  }
  view(now = Date.now()) {
    return {
      at: now,
      queued: this.queue.length,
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
        round(avg(worker_ms)) averageWorkerMs,max(worker_ms) maxWorkerMs,max(queue_ms) maxQueueMs,max(delivered_at-bar_closed_at) maxDeliveryMs,
        max(max(0,elapsed_ms-worker_ms)) maxDispatchAndWaitMs
        FROM scanner_run_timing WHERE completed_at>=? GROUP BY scanner_id,tf ORDER BY maxCompletionMs DESC LIMIT 50`,
        now - 86400000,
      ),
      operations: this.db.all(
        `SELECT operation,origin,sql_hash sqlHash,count(*) observations,max(elapsed_ms) maxMs,max(cpu_ms) maxCpuMs,max(at) lastAt FROM engine_operation_timing WHERE at>=? GROUP BY operation,origin,sql_hash ORDER BY maxMs DESC LIMIT 30`,
        now - 86400000,
      ),
      recentOperations: this.db.all('SELECT * FROM engine_operation_timing ORDER BY id DESC LIMIT 30'),
      recentScans: this.db.all('SELECT * FROM scanner_run_timing ORDER BY id DESC LIMIT 30'),
      levelRejections: this.db.all(
        `SELECT id,at,scanner_id scannerId,symbol,tf,side,price,sl,tp,action
        FROM signals WHERE at>=? AND action IN ('rejected:target invalid after tick rounding','rejected:stop invalid after tick rounding') ORDER BY at DESC LIMIT 30`,
        now - 86400000,
      ),
    };
  }
}
