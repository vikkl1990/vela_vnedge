import type { Db } from '../db.ts';
import type { PaperConfig } from '../config.ts';
import { admissionCostPct, type EntryExecution } from './costs.ts';
import type { FeeBudget } from '../../../shared/signalFees.ts';
export type { FeeBudget } from '../../../shared/signalFees.ts';
export function feeBudget(
  entry: number,
  stop: number,
  cfg: PaperConfig,
  symbol: string,
  crossingPct: number,
  execution: EntryExecution,
  at: number,
  phase: string,
): FeeBudget {
  const ratio = cfg.minRiskFeeRatioBySymbol?.[symbol] ?? cfg.minRiskFeeRatio;
  const cost = admissionCostPct(cfg, crossingPct, execution);
  return {
    feeR:
      entry > 0 &&
      Number.isFinite(stop) &&
      stop !== entry &&
      Number.isFinite(cost) &&
      Number.isFinite(crossingPct)
        ? (entry * cost) / 100 / Math.abs(entry - stop)
        : null,
    limitR: ratio > 0 ? 1 / ratio : null,
    entry,
    stop,
    crossingPct,
    maker: !!execution.maker,
    at,
    phase,
    basis: 'recorded-admission',
  };
}
export interface FeeContext {
  scannerId?: string;
  symbol?: string;
  tf?: string;
  signalId?: number | null;
  id?: number;
  at?: number;
}
/** Existing diagnostic journal only; reporting failure never changes admission. */
export function recordFeeBudget(db: Db, book: number, context: FeeContext, budget: FeeBudget) {
  // Signals reports the account path. Do not add synchronous telemetry writes to the research fleet.
  if (book !== 0) return;
  if (context.signalId == null || !context.scannerId || !context.symbol || !context.tf) return;
  try {
    db.run(
      `INSERT INTO decision_trace(at,book,signal_id,position_id,scanner_id,symbol,tf,stage,reason,snapshot)
      VALUES(?,?,?,?,?,?,?,'fee-budget',NULL,?)`,
      budget.at,
      book,
      context.signalId,
      context.id ?? null,
      context.scannerId,
      context.symbol,
      context.tf,
      JSON.stringify(budget),
    );
  } catch {
    /* Advisory diagnostics cannot interrupt a trading decision. */
  }
}
