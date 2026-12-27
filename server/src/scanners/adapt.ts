// Decision 378: how the scanner fleet uses, adapts and improves itself without an operator.
//  - use:     a quarantine verdict that a runtime upgrade may have cured is released for another try
//  - adapt:   a script that cannot run on one timeframe is taken off that timeframe only
//  - improve: every recorded entry is scored by what the market did next, per scanner
import type { Db } from '../db.ts';
import type { HealthRow } from './health.ts';
import { ScriptHealth } from './health.ts';

const DAY = 86_400_000;
/** Verdicts older than this may predate the current Pine runtime. */
export const STALE_VERDICT_MS = 30 * DAY;
/** Verdicts about the runtime, not about the script's behaviour (a repaint or a memory verdict is never retried here). */
const RUNTIME_VERDICT = /does not transpile|runtime gap/i;

/**
 * Quarantined scanners worth another try: enabled, held for a runtime reason, not already retried,
 * and old enough that the runtime may have moved on. Releasing one costs at most two failed runs:
 * a script that still fails quarantines itself again with a fresh date.
 */
export function staleVerdicts(
  rows: readonly HealthRow[],
  enabled: (id: string) => boolean,
  now: number,
  minAgeMs = STALE_VERDICT_MS,
): string[] {
  return rows
    .filter(
      (r) =>
        r.quarantined &&
        enabled(r.scannerId) &&
        !ScriptHealth.operatorHeld(r.scannerId) &&
        RUNTIME_VERDICT.test(r.reason ?? '') &&
        !/\(retried /.test(r.reason ?? '') &&
        now - r.lastAt >= minAgeMs,
    )
    .map((r) => r.scannerId);
}

/** A script asking for data its chart timeframe cannot supply. The script is sound; the frame is wrong for it. */
const FRAME_UNSUPPORTED =
  /not lower than or equal to (?:the )?chart timeframe|Invalid lower timeframe|must be strictly higher than the chart timeframe/i;
export const frameUnsupported = (error: string | null | undefined) => FRAME_UNSUPPORTED.test(error ?? '');

const KEY = 'scanners.frame-blocks';
type Blocks = Record<string, Record<string, string>>;
export const readFrameBlocks = (db: Pick<Db, 'kvGet'>): Blocks => db.kvGet<Blocks>(KEY) ?? {};

/** Timeframes a scanner has shown it cannot run on. Kept across restarts; the rest of its frames keep running. */
export class FrameBlocks {
  private blocks: Blocks;
  private db: Db;
  constructor(db: Db) {
    this.db = db;
    this.blocks = readFrameBlocks(db);
  }
  blocked(id: string, tf: string): boolean {
    return this.blocks[id]?.[tf] !== undefined;
  }
  /** True when this is a new block. */
  block(id: string, tf: string, reason: string): boolean {
    if (this.blocked(id, tf)) return false;
    (this.blocks[id] ??= {})[tf] = reason.slice(0, 160);
    if (!this.db.readOnly) this.db.kvSet(KEY, this.blocks);
    return true;
  }
  list(): Blocks {
    return this.blocks;
  }
}

export interface ScoreInput {
  scannerId: string;
  tf: string;
  side: string | null;
  at: number;
  /**
   * When the signal's bar closed (bar time plus the timeframe). Given, the entry is scored from that
   * close; a record-only scanner's signal can arrive minutes after it, and would otherwise be scored
   * from a later price than a trading scanner's.
   */
  closedAt?: number;
}
export interface ScannerScore {
  scannerId: string;
  /** Entries old enough to have a result. */
  n: number;
  /** Average result per entry in basis points, after the round-trip cost. */
  meanBps: number;
  /** Share of entries that finished above the cost. */
  winRate: number;
  /** Fewer entries than this is not a reading. */
  thin: boolean;
}
export const SCORE_MIN_ENTRIES = 20;

/**
 * What each scanner's recorded entries went on to do: the move in the signal's direction from the
 * close of the signal's bar to the close `horizonMs` later, less `costBps`. A signal without a known
 * bar close is scored from the close of the minute it arrived in.
 * It measures direction only: no stop, no target, no sizing. Entries too recent to have a result,
 * or outside the candles held, are left out.
 */
export function scoreSignals(
  signals: readonly ScoreInput[],
  bars: readonly { time: number; close: number }[],
  horizonMs: number,
  costBps: number,
): ScannerScore[] {
  const closeAt = new Map(bars.map((b) => [b.time, b.close]));
  const acc = new Map<string, { n: number; sum: number; wins: number }>();
  for (const s of signals) {
    if (s.side !== 'long' && s.side !== 'short') continue;
    // A one-minute bar opened at `start` closes at `start + 60 s`: the bar close is that bar's close.
    const start =
      s.closedAt !== undefined && Number.isFinite(s.closedAt)
        ? Math.floor(s.closedAt / 60_000) * 60_000 - 60_000
        : Math.floor(s.at / 60_000) * 60_000;
    const a = closeAt.get(start);
    const b = closeAt.get(start + horizonMs);
    if (!(a! > 0) || !(b! > 0)) continue;
    const net = (b! / a! - 1) * 1e4 * (s.side === 'long' ? 1 : -1) - costBps;
    const x = acc.get(s.scannerId) ?? { n: 0, sum: 0, wins: 0 };
    x.n++;
    x.sum += net;
    if (net > 0) x.wins++;
    acc.set(s.scannerId, x);
  }
  return [...acc]
    .map(([scannerId, x]) => ({
      scannerId,
      n: x.n,
      meanBps: x.sum / x.n,
      winRate: (x.wins / x.n) * 100,
      thin: x.n < SCORE_MIN_ENTRIES,
    }))
    .sort((p, q) => Number(p.thin) - Number(q.thin) || q.meanBps - p.meanBps);
}
