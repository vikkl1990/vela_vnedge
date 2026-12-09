/**
 * Which scripts are worth running again.
 *
 * The library holds 2,588 TradingView scripts and a large minority cannot execute here at all: they
 * ask for series Delta does not list (SPY, VIX, NDX), they will not transpile, or they loop until
 * the worker times out. Nothing learns from that today, so the nightly screen pays for them again
 * every night — 1,516 worker crashes in one 24h window, each one a worker spawned and torn down.
 *
 * A failure that can never succeed quarantines the script after it has happened on two markets (one
 * market could be bad data). Quarantine is not a verdict on the strategy: `reason` records what
 * broke, so a PineTS upgrade can clear the runtime failures and screen them again.
 */
import type { Db } from '../db.ts';

export interface HealthRow {
  scannerId: string;
  fails: number;
  lastAt: number;
  lastError: string;
  reason: string | null;
  quarantined: boolean;
}

/** Failures that will repeat on every run, with the reason to record. */
const PERMANENT: Array<[RegExp, string]> = [
  [/is not a Delta market|external series are not supported/i, 'needs a market Delta does not list'],
  [/Unsupported Pine Script version/i, 'Pine version the runtime does not support'],
  [/Failed to transpile/i, 'does not transpile'],
  [/hung: no result within|timed out after/i, 'never finishes under PineTS'],
  [/source not published|Invite-only|Protected script/i, 'source not published'],
  [/is not a function|is not defined/i, 'PineTS runtime gap — re-screen after a runtime upgrade'],
];

/** The reason this failure is permanent, or null when it might be transient (data, memory, a race). */
export function permanentReason(error: string | null | undefined): string | null {
  if (!error) return null;
  for (const [re, reason] of PERMANENT) if (re.test(error)) return reason;
  return null;
}

export class ScriptHealth {
  private db: Db;
  private threshold: number;
  private cache: Set<string> | null = null;
  constructor(db: Db, threshold = 2) {
    this.db = db;
    this.threshold = threshold;
  }

  /** Timeouts per script in the trailing day; three quarantine it (decision 78). */
  private timeouts = new Map<string, number[]>();
  static readonly TIMEOUT_STRIKES = 3;
  static readonly TIMEOUT_WINDOW_MS = 86_400_000;

  /**
   * A timeout is not a permanent error, but a script that times out three times in a day costs a
   * worker for 90 s each time and never produces a signal in time. Quarantined like a permanent failure.
   */
  recordTimeout(scannerId: string, error: string, at = Date.now()): boolean {
    const l = (this.timeouts.get(scannerId) ?? []).filter((t) => at - t < ScriptHealth.TIMEOUT_WINDOW_MS);
    l.push(at);
    this.timeouts.set(scannerId, l);
    if (l.length < ScriptHealth.TIMEOUT_STRIKES) return false;
    const cur = this.db.get<any>('SELECT quarantined FROM script_health WHERE scanner_id=?', scannerId);
    this.db.run(
      `INSERT INTO script_health(scanner_id, fails, last_at, last_error, reason, quarantined) VALUES (?,?,?,?,?,1)
       ON CONFLICT(scanner_id) DO UPDATE SET fails=excluded.fails, last_at=excluded.last_at, last_error=excluded.last_error, reason=excluded.reason, quarantined=1`,
      scannerId,
      l.length,
      at,
      String(error).slice(0, 300),
      `timed out ${l.length}× in 24 h`,
    );
    this.cache = null;
    return !cur?.quarantined;
  }

  /** Record one failed run. Returns true when this call quarantined the script. */
  record(scannerId: string, error: string | null | undefined, at = Date.now()): boolean {
    if (error && /timeout after \d+ms/i.test(error)) return this.recordTimeout(scannerId, error, at);
    // a run that took the process to its memory guard is a verdict on the first strike: it endangers the machine
    if (error && /^memory:/.test(error)) return this.quarantine(scannerId, error, at);
    const reason = permanentReason(error);
    if (!reason) return false;
    const cur = this.db.get<any>(
      'SELECT fails, quarantined FROM script_health WHERE scanner_id=?',
      scannerId,
    );
    const fails = (cur?.fails ?? 0) + 1;
    const quarantined = fails >= this.threshold ? 1 : 0;
    this.db.run(
      `INSERT INTO script_health(scanner_id, fails, last_at, last_error, reason, quarantined) VALUES (?,?,?,?,?,?)
       ON CONFLICT(scanner_id) DO UPDATE SET fails=excluded.fails, last_at=excluded.last_at, last_error=excluded.last_error, reason=excluded.reason, quarantined=excluded.quarantined`,
      scannerId,
      fails,
      at,
      String(error).slice(0, 300),
      reason,
      quarantined,
    );
    this.cache = null;
    return !cur?.quarantined && quarantined === 1;
  }

  /** Quarantine a script outright for a reason the runtime established (e.g. it repaints), independent of the failure count. */
  quarantine(scannerId: string, reason: string, at = Date.now()): boolean {
    const cur = this.db.get<any>('SELECT quarantined FROM script_health WHERE scanner_id=?', scannerId);
    this.db.run(
      `INSERT INTO script_health(scanner_id, fails, last_at, last_error, reason, quarantined) VALUES (?,?,?,?,?,1)
       ON CONFLICT(scanner_id) DO UPDATE SET last_at=excluded.last_at, last_error=excluded.last_error, reason=excluded.reason, quarantined=1`,
      scannerId,
      cur?.fails ?? 0,
      at,
      reason.slice(0, 300),
      reason.slice(0, 120),
    );
    this.cache = null;
    return !cur?.quarantined;
  }

  /** A run that worked clears the record: the script is healthy whatever happened before. */
  clear(scannerId: string): void {
    // a failure record clears; a verdict the runtime established (repaints, repeated timeouts) survives a run that happened to work
    if (
      this.db.run(
        "DELETE FROM script_health WHERE scanner_id=? AND NOT (reason LIKE 'repaints%' OR reason LIKE 'timed out%' OR reason LIKE 'memory:%')",
        scannerId,
      ).changes
    )
      this.cache = null;
  }

  quarantined(): Set<string> {
    return (this.cache ??= new Set(
      this.db
        .all<{ scanner_id: string }>('SELECT scanner_id FROM script_health WHERE quarantined=1')
        .map((r) => r.scanner_id),
    ));
  }
  isQuarantined(scannerId: string): boolean {
    return this.quarantined().has(scannerId);
  }
  /** This script's failure record, or null when it has never failed permanently. */
  row(scannerId: string): HealthRow | null {
    const r = this.db.get<any>('SELECT * FROM script_health WHERE scanner_id=?', scannerId);
    return r
      ? {
          scannerId: r.scanner_id,
          fails: r.fails,
          lastAt: r.last_at,
          lastError: r.last_error,
          reason: r.reason ?? null,
          quarantined: Boolean(r.quarantined),
        }
      : null;
  }

  list(): HealthRow[] {
    return this.db.all<any>('SELECT * FROM script_health ORDER BY quarantined DESC, fails DESC').map((r) => ({
      scannerId: r.scanner_id,
      fails: r.fails,
      lastAt: r.last_at,
      lastError: r.last_error,
      reason: r.reason,
      quarantined: !!r.quarantined,
    }));
  }
  /**
   * Quarantines that a runtime change can lift (decision 108): a timeout, a hang, a runtime gap, a memory
   * verdict. A transpile failure, an unsupported Pine version or a market Delta does not list will fail
   * the same way tomorrow. A script already retried once stays where it is.
   */
  static retryable(reason: string | null | undefined): boolean {
    return (
      !!reason && !/\(retried /.test(reason) && /timed out|never finishes|runtime gap|^memory:/i.test(reason)
    );
  }
  /** A nightly screen cannot lift the operator hold on either ML RSI reader. */
  static operatorHeld(scannerId: string): boolean {
    return (
      scannerId === 'machine-learning-rsi-ai-classification-ranking-zeiierman' ||
      scannerId === 'machine-learning-rsi-ai-classification-ranking-zeiierman-author-native-v1'
    );
  }
  /** Quarantined scripts whose verdict is retryable and at least `minAgeMs` old, oldest first. */
  dueForRetry(minAgeMs: number, now = Date.now()): HealthRow[] {
    return this.list()
      .filter(
        (r) =>
          r.quarantined &&
          !ScriptHealth.operatorHeld(r.scannerId) &&
          ScriptHealth.retryable(r.reason) &&
          now - r.lastAt >= minAgeMs,
      )
      .sort((a, b) => a.lastAt - b.lastAt);
  }
  /** The retry failed again: the verdict is marked so no night retries it twice. */
  markRetried(scannerId: string, at = Date.now()): void {
    this.db.run(
      "UPDATE script_health SET reason = substr(reason, 1, 100) || ' (retried ' || ? || ')' WHERE scanner_id=? AND quarantined=1 AND reason NOT LIKE '%(retried %'",
      new Date(at).toISOString().slice(0, 10),
      scannerId,
    );
    this.cache = null;
  }
  /** Release one script whatever the verdict was: the operator has looked and decided. */
  releaseOne(scannerId: string): boolean {
    const r = this.db.run('DELETE FROM script_health WHERE scanner_id=?', scannerId);
    this.cache = null;
    return Number(r.changes ?? 0) > 0;
  }
  /** Let every quarantined script be screened again, e.g. after a PineTS upgrade. */
  release(reasonLike?: string): number {
    const r = reasonLike
      ? this.db.run('DELETE FROM script_health WHERE quarantined=1 AND reason LIKE ?', `%${reasonLike}%`)
      : this.db.run('DELETE FROM script_health WHERE quarantined=1');
    this.cache = null;
    return Number(r.changes ?? 0);
  }
}
