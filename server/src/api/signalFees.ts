import type { Db, SignalRow } from '../db.ts';
import type { AppConfig } from '../config.ts';
import { scannerEntryConfig } from '../paper/entryProtection.ts';
import { feeBudget, type FeeBudget } from '../paper/feeBudget.ts';
import { withProductFees, type ProductFees } from '../paper/productFees.ts';
/** Indexed page lookup; missing historical observations never become zero-cost passes. */
export function signalFees(
  db: Db,
  rows: SignalRow[],
  cfg: AppConfig,
  quote: (
    symbol: string,
  ) => { bestBid?: number | null; bestAsk?: number | null; quoteAt?: number | null } | undefined,
  now = Date.now(),
  feesFor?: (symbol: string) => ProductFees | undefined,
): Map<number, FeeBudget | null> {
  const entries = rows.filter((r) => r.kind === 'entry'),
    result = new Map<number, FeeBudget | null>();
  if (!entries.length) return result;
  const marks = entries.map(() => '?').join(',');
  const saved = db.all<{ signal_id: number; snapshot: string }>(
    `SELECT signal_id,snapshot FROM decision_trace WHERE id IN
    (SELECT max(id) FROM decision_trace INDEXED BY idx_decision_trace_signal WHERE book=0 AND stage='fee-budget' AND signal_id IN (${marks}) GROUP BY signal_id)`,
    ...entries.map((r) => r.id),
  );
  for (const r of saved) {
    try {
      const value = JSON.parse(r.snapshot) as FeeBudget;
      const valid =
        value &&
        value.basis === 'recorded-admission' &&
        typeof value.maker === 'boolean' &&
        typeof value.phase === 'string' &&
        [value.entry, value.stop, value.crossingPct, value.at].every(Number.isFinite) &&
        (value.feeR === null || (Number.isFinite(value.feeR) && value.feeR >= 0)) &&
        (value.limitR === null || (Number.isFinite(value.limitR) && value.limitR > 0));
      result.set(r.signal_id, valid ? value : null);
    } catch {
      result.set(r.signal_id, null);
    }
  }
  for (const r of entries) {
    if (result.has(r.id)) continue;
    const q = quote(r.symbol),
      bid = q?.bestBid,
      ask = q?.bestAsk;
    if (
      now - r.at > 300000 ||
      now < r.at ||
      !q?.quoteAt ||
      now - q.quoteAt > 2000 ||
      q.quoteAt > now ||
      !bid ||
      !ask ||
      ask < bid ||
      !r.price ||
      r.sl == null
    ) {
      result.set(r.id, null);
      continue;
    }
    const paper = withProductFees(
      scannerEntryConfig(cfg.paper, cfg.scanners[r.scannerId], r.tf),
      feesFor?.(r.symbol),
      r.symbol,
    );
    const value = feeBudget(
      r.price,
      r.sl,
      paper,
      r.symbol,
      ((ask - bid) / ((bid + ask) / 2)) * 100,
      { maker: false },
      now,
      'current taker scenario',
    );
    result.set(r.id, { ...value, basis: 'current-taker-estimate' });
  }
  return result;
}
