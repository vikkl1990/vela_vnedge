import type { Bar } from '../data/candleStore.ts';
import type { Db } from '../db.ts';
import type { Position } from './logic.ts';
import { TF_SECONDS } from '../config.ts';

export const ENTRY_REVIEW_STAGE = 'entry-revalidation-v1';
export const ENTRY_WAIT_SECONDS = Object.freeze([300, 900, 1800]);
/** Frozen, observation-only hypotheses. No engine gate or config mutation. */
export function reviewEntry(input: {
  side: 'long' | 'short';
  tf: string;
  signalAt: number;
  at: number;
  signalBar?: Pick<Bar, 'time' | 'high' | 'low' | 'close'>;
  bars: Bar[];
}) {
  const { side, tf, signalAt, at, signalBar } = input;
  const waitMs = at - signalAt;
  const waits = ENTRY_WAIT_SECONDS.map((seconds) => ({
    seconds,
    status: !Number.isFinite(waitMs) || waitMs < 0 ? 'unknown' : waitMs > seconds * 1000 ? 'skip' : 'keep',
  }));
  const ms = (TF_SECONDS[tf] ?? 0) * 1000;
  const validBar = (b: Bar) =>
    [b.time, b.open, b.high, b.low, b.close].every(Number.isFinite) &&
    b.low > 0 &&
    b.low <= Math.min(b.open, b.close) &&
    b.high >= Math.max(b.open, b.close);
  // The source candle must have closed by the original decision, never reconstructed at fill.
  const validSignal =
    signalBar &&
    ms > 0 &&
    [signalBar.time, signalBar.high, signalBar.low, signalBar.close].every(Number.isFinite) &&
    signalBar.low > 0 &&
    signalBar.low <= signalBar.close &&
    signalBar.close <= signalBar.high &&
    signalBar.time + ms <= signalAt;
  // Completed minute CLOSES after the decision, not intraminute wicks whose timing is unknown.
  const start = Math.floor(signalAt / 60000) * 60000;
  const end = Math.floor(at / 60000) * 60000;
  const bars = input.bars.filter((b) => b.time >= start && b.time < end).sort((a, b) => a.time - b.time);
  const covered =
    validSignal &&
    end > start &&
    bars.length === (end - start) / 60000 &&
    bars.every((b, i) => b.time === start + i * 60000 && validBar(b));
  const invalidated =
    covered && bars.some((b) => (side === 'long' ? b.close < signalBar.low : b.close > signalBar.high));
  return {
    version: 1,
    signalAt,
    evaluatedAt: at,
    waitMs: Number.isFinite(waitMs) && waitMs >= 0 ? waitMs : null,
    waits,
    signalExtreme: {
      status: !covered ? 'unknown' : invalidated ? 'skip' : 'keep',
      reason: !covered
        ? 'Need the frozen closed signal candle and contiguous completed minute candles'
        : null,
      signalBar: validSignal ? signalBar : null,
      from: start,
      to: end,
      bars: bars.length,
    },
    promotionEligible: false,
  };
}

export function recordEntryReview(db: Db, p: Position, book: number, review: ReturnType<typeof reviewEntry>) {
  db.run(
    'INSERT INTO decision_trace(at,book,signal_id,position_id,scanner_id,symbol,tf,stage,reason,snapshot) VALUES(?,?,?,?,?,?,?,?,?,?)',
    p.entryAt,
    book,
    p.signalId,
    p.id,
    p.scannerId,
    p.symbol,
    p.tf,
    ENTRY_REVIEW_STAGE,
    null,
    JSON.stringify({ ...review, policyId: p.policy?.id ?? null }),
  );
}
