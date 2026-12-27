import type { Side } from '../scanners/extractor.ts';
import type { Position } from './logic.ts';

/** Decision 380: the reserved identity every hand-placed entry trades under. */
export const MANUAL_SCANNER = 'manual-desk';

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

/** A hand-moved stop may only reduce risk: tighter than the working stop, and not through the price. */
export function manualStopRefusal(pos: Position, price: number, mark: number | undefined): string | null {
  if (!finite(price)) return 'stop must be a positive price';
  if (pos.sl === null) return 'position has no working stop to move';
  const long = pos.side === 'long';
  if (long ? price <= pos.sl : price >= pos.sl) return 'a stop can only be moved towards the price';
  if (mark === undefined) return 'no price to check the stop against';
  if (long ? price >= mark : price <= mark)
    return 'stop is through the current price; close the position instead';
  return null;
}

/** Only a target that has not filled moves, it stays on the profit side, and targets keep their order. */
export function manualTargetRefusal(
  pos: Position,
  index: number,
  price: number,
  mark: number | undefined,
): string | null {
  if (!finite(price)) return 'target must be a positive price';
  if (!Number.isInteger(index) || index < 0 || index >= pos.tp.length) return 'no such target';
  if (pos.tpHit[index]) return 'that target has already filled';
  if (mark === undefined) return 'no price to check the target against';
  const long = pos.side === 'long';
  if (long ? price <= mark : price >= mark) return 'target is through the current price';
  const before = pos.tp[index - 1],
    after = pos.tp[index + 1];
  if (before !== undefined && (long ? price <= before : price >= before))
    return 'target must stay beyond the one before it';
  if (after !== undefined && (long ? price >= after : price <= after))
    return 'target must stay inside the one after it';
  return null;
}

/** Shape only: the stop is on the losing side of the price and each target is further on the winning side. */
export function manualEntryRefusal(side: Side, ref: number, sl: number, tp: number[]): string | null {
  if (!finite(sl)) return 'a manual order needs a stop';
  if (!Array.isArray(tp) || tp.length < 1 || tp.length > 3 || !tp.every(finite))
    return 'a manual order needs one to three targets';
  const long = side === 'long';
  if (long ? sl >= ref : sl <= ref) return 'stop is on the wrong side of the price';
  let last = ref;
  for (const t of tp) {
    if (long ? t <= last : t >= last) return 'targets must step away from the price in order';
    last = t;
  }
  return null;
}

/** Whole contracts for a part close; null when the part rounds to nothing or to everything. */
export function partQty(qtyOpen: number, fraction: number): number | null {
  if (!(fraction > 0 && fraction < 1)) return null;
  const whole = Number.isInteger(qtyOpen),
    q = whole ? Math.floor(qtyOpen * fraction) : qtyOpen * fraction;
  return q > 0 && q < qtyOpen ? q : null;
}
