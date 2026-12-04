/** Bounded diagnostic inputs in the existing journal, never trading or promotion evidence. */
import { createHash } from 'node:crypto';
import type { Db } from '../db.ts';
import type { Bar } from '../data/candleStore.ts';
import { sourceHash } from '../paper/fingerprint.ts';
import type { SignalReceipt } from '../../../shared/chartVerification.ts';

export const CHART_WINDOW_LIMITS = {
  windows: 512,
  bytes: 64 * 1024 ** 2,
  perWindow: 1024 ** 2,
  bars: 4000,
  ageMs: 7 * 86400000,
} as const;
export const CHART_SOURCE_LIMITS = { sources: 128, bytes: 16 * 1024 ** 2, perSource: 1024 ** 2 } as const;
export function initChartWindows(db: Db) {
  db.run(
    'CREATE TABLE IF NOT EXISTS chart_input_sources(source_hash TEXT PRIMARY KEY,at INTEGER NOT NULL,bytes INTEGER NOT NULL,source TEXT NOT NULL)',
  );
  db.run(
    'CREATE TABLE IF NOT EXISTS chart_input_windows(history_hash TEXT PRIMARY KEY,at INTEGER NOT NULL,bytes INTEGER NOT NULL,payload TEXT NOT NULL)',
  );
  // Expiry and size accounting must read compact metadata, not candle/source payload pages.
  db.run('CREATE INDEX IF NOT EXISTS chart_window_metadata ON chart_input_windows(at,history_hash,bytes)');
  db.run('CREATE INDEX IF NOT EXISTS chart_source_metadata ON chart_input_sources(at,source_hash,bytes)');
}
export function saveChartWindow(db: Db, hash: string, text: string, at: number) {
  const bytes = Buffer.byteLength(text);
  if (bytes > CHART_WINDOW_LIMITS.perWindow) return;
  db.run(
    'INSERT INTO chart_input_windows VALUES(?,?,?,?) ON CONFLICT(history_hash) DO UPDATE SET at=excluded.at',
    hash,
    at,
    bytes,
    text,
  );
}
export function saveChartSource(db: Db, hash: string, source: string, at: number) {
  const bytes = Buffer.byteLength(source);
  if (bytes > CHART_SOURCE_LIMITS.perSource) return;
  db.run(
    'INSERT INTO chart_input_sources VALUES(?,?,?,?) ON CONFLICT(source_hash) DO UPDATE SET at=excluded.at',
    hash,
    at,
    bytes,
    source,
  );
}
export function loadChartSource(db: Db, hash: string) {
  if (!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chart_input_sources'"))
    return undefined;
  const row = db.get<{ source: string; bytes: number; at: number }>(
    'SELECT source,bytes,at FROM chart_input_sources WHERE source_hash=?',
    hash,
  );
  return row &&
    row.at >= Date.now() - CHART_WINDOW_LIMITS.ageMs &&
    row.bytes <= CHART_SOURCE_LIMITS.perSource &&
    Buffer.byteLength(row.source) === row.bytes &&
    sourceHash(row.source) === hash
    ? row.source
    : undefined;
}
export function pruneChartWindows(db: Db, at: number) {
  db.run('DELETE FROM chart_input_sources WHERE at<?', at - CHART_WINDOW_LIMITS.ageMs);
  const sourceSize = db.get<{ n: number; bytes: number }>(
    'SELECT count(*) n,coalesce(sum(bytes),0) bytes FROM chart_input_sources',
  )!;
  if (sourceSize.n > CHART_SOURCE_LIMITS.sources || sourceSize.bytes > CHART_SOURCE_LIMITS.bytes) {
    const rows = db.all<{
      source_hash: string;
      bytes: number;
    }>(`SELECT source_hash,bytes FROM chart_input_sources s
   ORDER BY coalesce(source_hash IN (SELECT json_extract(payload,'$.sourceHash') FROM chart_signal_receipts),0),at,source_hash`);
    for (const row of rows) {
      if (sourceSize.n <= CHART_SOURCE_LIMITS.sources && sourceSize.bytes <= CHART_SOURCE_LIMITS.bytes) break;
      db.run('DELETE FROM chart_input_sources WHERE source_hash=?', row.source_hash);
      sourceSize.n--;
      sourceSize.bytes -= row.bytes;
    }
  }

  db.run('DELETE FROM chart_input_windows WHERE at<?', at - CHART_WINDOW_LIMITS.ageMs);
  const size = db.get<{ n: number; bytes: number }>(
    'SELECT count(*) n,coalesce(sum(bytes),0) bytes FROM chart_input_windows',
  )!;
  if (size.n <= CHART_WINDOW_LIMITS.windows && size.bytes <= CHART_WINDOW_LIMITS.bytes) return;
  // Prefer obsolete inputs; if all remaining windows are referenced, evict oldest
  // and let that receipt explicitly remain unverified. Never synthesize a replacement.
  const rows = db.all<{
    history_hash: string;
    bytes: number;
  }>(`SELECT history_hash,bytes FROM chart_input_windows w
  ORDER BY coalesce(history_hash IN (SELECT json_extract(payload,'$.historyHash') FROM chart_signal_receipts),0),at,history_hash`);
  for (const row of rows) {
    if (size.n <= CHART_WINDOW_LIMITS.windows && size.bytes <= CHART_WINDOW_LIMITS.bytes) break;
    db.run('DELETE FROM chart_input_windows WHERE history_hash=?', row.history_hash);
    size.n--;
    size.bytes -= row.bytes;
  }
}
export function loadChartWindow(db: Db, r: SignalReceipt): { bars: Bar[] } | null {
  if (!r.historyHash || r.bars < 1 || r.bars > CHART_WINDOW_LIMITS.bars) return null;
  const row = db.get<{ payload: string; bytes: number; at: number }>(
    'SELECT payload,bytes,at FROM chart_input_windows WHERE history_hash=?',
    r.historyHash,
  );
  if (!row || row.at < Date.now() - CHART_WINDOW_LIMITS.ageMs || row.bytes > CHART_WINDOW_LIMITS.perWindow)
    return null;
  try {
    if (
      Buffer.byteLength(row.payload) !== row.bytes ||
      createHash('sha256').update(row.payload).digest('hex') !== r.historyHash
    )
      return null;
    const rows: unknown = JSON.parse(row.payload);
    if (
      !Array.isArray(rows) ||
      rows.length !== r.bars ||
      !rows.every(
        (b, i) =>
          Array.isArray(b) &&
          b.length === 6 &&
          b.every(Number.isFinite) &&
          Number.isSafeInteger(b[0]) &&
          b[0] > 0 &&
          (!i || b[0] > rows[i - 1][0]),
      )
    )
      return null;
    if (rows[0][0] !== r.historyFrom || rows.at(-1)[0] !== r.barTime) return null;
    return {
      bars: rows.map(([time, open, high, low, close, volume]) => ({ time, open, high, low, close, volume })),
    };
  } catch {
    return null;
  }
}
