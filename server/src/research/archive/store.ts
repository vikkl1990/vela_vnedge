import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, openSync, fchmodSync, closeSync, constants } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import type { Bar } from '../../data/candleStore.ts';
const DAY = 86400000;
export const ARCHIVE_LIMITS = { days: 365, rows: 2000000, corrections: 20000, maxPages: 262144 };
const TF: Record<string, number> = {
  '1m': 60000,
  '3m': 180000,
  '5m': 300000,
  '15m': 900000,
  '30m': 1800000,
  '1h': 3600000,
  '2h': 7200000,
  '4h': 14400000,
  '1d': DAY,
};
export interface ArchivedBar {
  symbol: string;
  tf: string;
  bar: Bar;
  observedAt: number;
  source: 'runtime-closed' | 'delta-india-rest';
}
export function validArchiveBar(x: ArchivedBar, now: number) {
  const b = x.bar,
    step = TF[x.tf];
  return (
    /^[A-Z0-9_]{2,40}$/.test(x.symbol) &&
    !!step &&
    Number.isSafeInteger(b.time) &&
    b.time % step === 0 &&
    b.time + step <= now &&
    b.time >= now - ARCHIVE_LIMITS.days * DAY &&
    Number.isSafeInteger(x.observedAt) &&
    x.observedAt <= now &&
    x.observedAt >= b.time + step &&
    [b.open, b.high, b.low, b.close, b.volume].every(Number.isFinite) &&
    b.low > 0 &&
    b.volume >= 0 &&
    b.low <= Math.min(b.open, b.close) &&
    b.high >= Math.max(b.open, b.close) &&
    b.high >= b.low
  );
}
/** Research-only store. It is never read by a live scanner or a trading inbox. */
export class CandleArchiveStore {
  readonly db: DatabaseSync;
  constructor(file: string, readonly = false) {
    if (!readonly) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const fd = openSync(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
      try {
        fchmodSync(fd, 0o600);
      } finally {
        closeSync(fd);
      }
    }
    this.db = new DatabaseSync(file, { readOnly: readonly });
    if (readonly) return;
    this.db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=100; PRAGMA wal_autocheckpoint=256; PRAGMA journal_size_limit=8388608; PRAGMA max_page_count=${ARCHIVE_LIMITS.maxPages};
   CREATE TABLE IF NOT EXISTS candles(symbol TEXT,tf TEXT,time INTEGER,open REAL,high REAL,low REAL,close REAL,volume REAL,observed_at INTEGER,source TEXT,hash TEXT,PRIMARY KEY(symbol,tf,time)) WITHOUT ROWID;
   CREATE INDEX IF NOT EXISTS candle_age ON candles(time);
   CREATE TABLE IF NOT EXISTS corrections(id INTEGER PRIMARY KEY,at INTEGER,symbol TEXT,tf TEXT,time INTEGER,previous TEXT,replacement TEXT);
   CREATE TABLE IF NOT EXISTS cursors(symbol TEXT PRIMARY KEY,before INTEGER);`);
  }
  write(batch: ArchivedBar[], now = Date.now()) {
    let accepted = 0,
      rejected = 0,
      corrected = 0;
    const get = this.db.prepare('SELECT * FROM candles WHERE symbol=? AND tf=? AND time=?');
    const put = this.db.prepare('INSERT OR REPLACE INTO candles VALUES(?,?,?,?,?,?,?,?,?,?,?)');
    const correction = this.db.prepare(
      'INSERT INTO corrections(at,symbol,tf,time,previous,replacement) VALUES(?,?,?,?,?,?)',
    );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const x of batch) {
        if (!validArchiveBar(x, now)) {
          rejected++;
          continue;
        }
        const b = x.bar,
          hash = createHash('sha256')
            .update(JSON.stringify([b.open, b.high, b.low, b.close, b.volume]))
            .digest('hex');
        const old = get.get(x.symbol, x.tf, b.time);
        if (old && Number(old.observed_at) > x.observedAt) continue;
        if (old?.hash === hash) continue;
        if (old) {
          correction.run(now, x.symbol, x.tf, b.time, JSON.stringify(old), JSON.stringify(x));
          corrected++;
        }
        put.run(
          x.symbol,
          x.tf,
          b.time,
          b.open,
          b.high,
          b.low,
          b.close,
          b.volume,
          x.observedAt,
          x.source,
          hash,
        );
        accepted++;
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return { accepted, rejected, corrected };
  }
  maintain(now = Date.now()) {
    this.db.prepare('DELETE FROM candles WHERE time<?').run(now - ARCHIVE_LIMITS.days * DAY);
    const n = Number(this.db.prepare('SELECT count(*) AS n FROM candles').get()!.n);
    if (n > ARCHIVE_LIMITS.rows)
      this.db
        .prepare(
          `DELETE FROM candles WHERE (symbol,tf,time) IN (SELECT symbol,tf,time FROM candles ORDER BY time LIMIT ?)`,
        )
        .run(n - ARCHIVE_LIMITS.rows);
    this.db
      .prepare(
        'DELETE FROM corrections WHERE id NOT IN (SELECT id FROM corrections ORDER BY id DESC LIMIT ?)',
      )
      .run(ARCHIVE_LIMITS.corrections);
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }
  before(symbol: string, now: number) {
    return Number(
      this.db.prepare('SELECT before FROM cursors WHERE symbol=?').get(symbol)?.before ??
        Math.floor(now / 300000) * 300000,
    );
  }
  advance(symbol: string, before: number) {
    this.db.prepare('INSERT OR REPLACE INTO cursors VALUES(?,?)').run(symbol, before);
  }
  read(symbol: string, tf: string, from: number, to: number): Bar[] {
    return this.db
      .prepare(
        'SELECT time,open,high,low,close,volume FROM candles WHERE symbol=? AND tf=? AND time>=? AND time<? ORDER BY time',
      )
      .all(symbol, tf, from, to) as unknown as Bar[];
  }
  status() {
    return this.db
      .prepare(
        'SELECT count(*) AS bars,min(time) AS oldest,max(time) AS newest,count(DISTINCT symbol) AS symbols FROM candles',
      )
      .get();
  }
  close() {
    this.db.close();
  }
}
/** Strict completeness; a missing minute is not silently filled or used as a smaller bar. */
export function archiveWindow(bars: Bar[], tf: string, from: number, to: number, baseMs = 300000): Bar[] {
  const step = TF[tf];
  if (!step || step < baseMs || step % baseMs || from % step || to % step || to <= from)
    throw Error('invalid archive window');
  if (bars.length !== (to - from) / baseMs || bars.some((b, i) => b.time !== from + i * baseMs))
    throw Error('incomplete archive coverage');
  const out: Bar[] = [];
  for (let i = 0; i < bars.length; i += step / baseMs) {
    const chunk = bars.slice(i, i + step / baseMs);
    out.push({
      time: chunk[0].time,
      open: chunk[0].open,
      high: Math.max(...chunk.map((b) => b.high)),
      low: Math.min(...chunk.map((b) => b.low)),
      close: chunk.at(-1)!.close,
      volume: chunk.reduce((n, b) => n + b.volume, 0),
    });
  }
  return out;
}
export function backfillWindow(before: number, now: number) {
  const to = Math.min(before, Math.floor(now / 300000) * 300000),
    from = Math.max(Math.ceil((now - ARCHIVE_LIMITS.days * DAY) / 300000) * 300000, to - 1000 * 300000);
  return from < to ? { from, to } : null;
}
export const archiveQuiet = (now: number, busy: boolean, loadAt: number) =>
  !busy && now - loadAt < 45000 && now % 900000 >= 90000 && now % 900000 <= 810000;
