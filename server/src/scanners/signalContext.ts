import type { Db } from '../db.ts';

/** Round trip at taker fees with tax, in basis points: what an entry has to clear. */
export const ROUND_TRIP_BPS = 11.8;
const HOUR_BARS = 60;

/**
 * Decision 381: what the chart looked like when a scanner signalled, kept beside the signal so later
 * research can condition on it. It gates nothing and sizes nothing.
 */
export interface SignalContext {
  /** Distance from the reference price to the scanner's stop, in basis points; null without a usable stop. */
  stopBps: number | null;
  /** Round-trip fees as a share of that risk (1 = the fees equal the whole risk). */
  feeShare: number | null;
  /** Standard deviation of one-minute moves over the last hour, in basis points. */
  volBps: number | null;
  /** The market's move over the last hour, in basis points; positive is up. */
  moveBps: number | null;
}

const round = (n: number, d = 2) => Number(n.toFixed(d));

/** `closes` are consecutive one-minute closes, oldest first, ending at the latest closed minute. */
export function signalContext(
  side: 'long' | 'short',
  ref: number,
  sl: number | null | undefined,
  closes: Array<{ time: number; close: number }>,
  costBps = ROUND_TRIP_BPS,
): SignalContext {
  const out: SignalContext = { stopBps: null, feeShare: null, volBps: null, moveBps: null };
  if (!(Number.isFinite(ref) && ref > 0)) return out;
  if (typeof sl === 'number' && Number.isFinite(sl) && sl > 0 && (side === 'long' ? sl < ref : sl > ref)) {
    const stop = (Math.abs(ref - sl) / ref) * 1e4;
    if (stop > 0) {
      out.stopBps = round(stop);
      out.feeShare = round(costBps / stop, 3);
    }
  }
  const hour = closes.slice(-(HOUR_BARS + 1));
  // A gap in the minute series makes "the last hour" something else: say nothing.
  const whole =
    hour.length === HOUR_BARS + 1 &&
    hour.every((b, i) => b.close > 0 && (i === 0 || b.time - hour[i - 1].time === 60_000));
  if (whole) {
    const moves = hour.slice(1).map((b, i) => (b.close / hour[i].close - 1) * 1e4);
    const mean = moves.reduce((a, b) => a + b, 0) / moves.length;
    out.volBps = round(Math.sqrt(moves.reduce((a, b) => a + (b - mean) ** 2, 0) / moves.length));
    out.moveBps = round((hour.at(-1)!.close / hour[0].close - 1) * 1e4);
  }
  return out;
}

const ready = new WeakSet<Db>();

export function saveSignalContext(db: Db, signalId: number, c: SignalContext): void {
  if (!ready.has(db)) {
    db.run(`CREATE TABLE IF NOT EXISTS signal_context (
      signal_id INTEGER PRIMARY KEY, stop_bps REAL, fee_share REAL, vol_bps REAL, move_bps REAL
    )`);
    ready.add(db);
  }
  db.run(
    'INSERT OR IGNORE INTO signal_context(signal_id,stop_bps,fee_share,vol_bps,move_bps) VALUES(?,?,?,?,?)',
    signalId,
    c.stopBps,
    c.feeShare,
    c.volBps,
    c.moveBps,
  );
}

/** Context by signal id. Signals from before the table existed simply have none. */
export function signalContexts(db: Db, ids: number[]): Map<number, SignalContext> {
  const out = new Map<number, SignalContext>();
  if (!ids.length) return out;
  try {
    for (const r of db.all<{ id: number } & SignalContext>(
      `SELECT signal_id id,stop_bps stopBps,fee_share feeShare,vol_bps volBps,move_bps moveBps
       FROM signal_context WHERE signal_id IN (${ids.map(() => '?').join(',')})`,
      ...ids,
    ))
      out.set(r.id, { stopBps: r.stopBps, feeShare: r.feeShare, volBps: r.volBps, moveBps: r.moveBps });
  } catch {
    // No table yet: rows are shown without context.
  }
  return out;
}
