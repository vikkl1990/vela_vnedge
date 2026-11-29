/**
 * Account replay (decisions 340, 344–346): the backtest trades of several cells taken in time order through the
 * account's shared rules. A paper screen judges each cell alone; the cells share one account, so a change that
 * wins cell by cell can lose here by holding slots, and one that looks flat can win by freeing them.
 *
 * Pure: explicit inputs, no I/O. Results are in R (the sum of R is % of equity at 1% risk a trade).
 */
import type { AppConfig } from '../config.ts';

/** One backtest trade, as `paperScreen.ts` records it with TRADES=1. */
export interface ReplayTrade { scannerId: string; symbol: string; tf: string; entryAt: number; exitAt: number; side: 1 | -1; r: number }

/** The account's shared entry rules; 0 switches a rule off, as in `config.risk`. */
export interface ReplayRules {
  /** Open positions across the account. */
  maxTotal: number;
  /** Open positions on one market. */
  maxPerSymbol: number;
  /** Open positions of one scanner. */
  maxPerScanner: number;
  /** One entry per side per window across the account. */
  burstWindowMs: number;
  /** After a stop on a market, no scanner re-enters it for this long. */
  reentryCooldownMs: number;
  /** Study rule (not in the engine): open positions pointing the same way. */
  maxSameSide: number;
  /** Study rule (not in the engine): open positions on one market pointing the same way. */
  maxPerSymbolSide: number;
}

export interface ReplayResult {
  candidates: number; taken: number; days: number;
  totalR: number; perTrade: number; maxDdR: number; worstDayR: number;
  /** Total R over the maximum drawdown; Infinity when there was none. */
  returnOverDd: number;
  /** The most positions that pointed the same way at once. */
  peakSameSide: number;
  /** Trades refused, by rule. */
  refused: Record<'total' | 'symbol' | 'scanner' | 'burst' | 'cooldown' | 'sameSide' | 'symbolSide', number>;
}

/** A trade that closed at or below this is a stop for the re-entry cooldown (a stop pays about −1R after costs). */
export const STOP_R = -0.9;

export function rulesFromConfig(cfg: Pick<AppConfig, 'risk'>): ReplayRules {
  const r = cfg.risk;
  return { maxTotal: r.maxPositionsTotal, maxPerSymbol: r.maxPositionsPerSymbol, maxPerScanner: r.perScannerMaxPositions,
    burstWindowMs: r.burstWindowSec * 1000, reentryCooldownMs: r.reentryCooldownMinutes * 60_000, maxSameSide: 0, maxPerSymbolSide: 0 };
}

/**
 * The span the replay covers: from the latest first trade of any timeframe to the last trade of all. Cells on longer
 * bars reach further back, and replaying their early trades alone would credit them with slots nothing competed
 * for. The end is the last trade overall, not per timeframe: screens run to the present, and a 4h cell that has not
 * traded for a week has not run out of data.
 */
export function commonWindow(trades: ReplayTrade[]): { from: number; to: number } {
  const first = new Map<string, number>(); let to = -Infinity;
  for (const t of trades) { first.set(t.tf, Math.min(first.get(t.tf) ?? Infinity, t.entryAt)); to = Math.max(to, t.entryAt); }
  return first.size ? { from: Math.max(...first.values()), to } : { from: 0, to: 0 };
}

export function replayAccount(all: ReplayTrade[], rules: ReplayRules, window = commonWindow(all)): ReplayResult {
  const pool = all.filter(t => t.entryAt >= window.from && t.entryAt <= window.to).sort((a, b) => a.entryAt - b.entryAt);
  const open: ReplayTrade[] = [];
  const lastStop = new Map<string, number>();
  const lastEntry: Record<string, number> = { '1': -Infinity, '-1': -Infinity };
  const byDay = new Map<number, number>();
  const refused: ReplayResult['refused'] = { total: 0, symbol: 0, scanner: 0, burst: 0, cooldown: 0, sameSide: 0, symbolSide: 0 };
  let equity = 0, peak = 0, maxDd = 0, taken = 0, peakSameSide = 0;
  const over = (n: number, cap: number) => cap > 0 && n >= cap;
  // exits settle in time order, so the drawdown is the one the account would have seen
  const closeUntil = (at: number) => {
    const due = open.filter(o => o.exitAt <= at).sort((a, b) => a.exitAt - b.exitAt);
    for (const x of due) {
      equity += x.r; peak = Math.max(peak, equity); maxDd = Math.max(maxDd, peak - equity);
      const day = Math.floor(x.exitAt / 86_400_000); byDay.set(day, (byDay.get(day) ?? 0) + x.r);
      if (x.r <= STOP_R) lastStop.set(x.symbol, Math.max(lastStop.get(x.symbol) ?? -Infinity, x.exitAt));
      open.splice(open.indexOf(x), 1);
    }
  };
  for (const t of pool) {
    closeUntil(t.entryAt);
    const same = open.filter(o => o.side === t.side).length;
    if (over(open.length, rules.maxTotal)) { refused.total++; continue; }
    if (over(open.filter(o => o.symbol === t.symbol).length, rules.maxPerSymbol)) { refused.symbol++; continue; }
    if (over(open.filter(o => o.scannerId === t.scannerId).length, rules.maxPerScanner)) { refused.scanner++; continue; }
    if (rules.burstWindowMs > 0 && t.entryAt - lastEntry[t.side] < rules.burstWindowMs) { refused.burst++; continue; }
    if (rules.reentryCooldownMs > 0 && t.entryAt - (lastStop.get(t.symbol) ?? -Infinity) < rules.reentryCooldownMs) { refused.cooldown++; continue; }
    if (over(same, rules.maxSameSide)) { refused.sameSide++; continue; }
    if (over(open.filter(o => o.symbol === t.symbol && o.side === t.side).length, rules.maxPerSymbolSide)) { refused.symbolSide++; continue; }
    open.push(t); taken++; lastEntry[t.side] = t.entryAt; peakSameSide = Math.max(peakSameSide, same + 1);
  }
  closeUntil(Infinity);
  const worstDayR = byDay.size ? Math.min(...byDay.values()) : 0;
  return { candidates: pool.length, taken, days: (window.to - window.from) / 86_400_000, totalR: equity, perTrade: taken ? equity / taken : 0,
    maxDdR: maxDd, worstDayR, returnOverDd: maxDd > 0 ? equity / maxDd : Infinity, peakSameSide, refused };
}
