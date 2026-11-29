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
  /** Entries per side the burst window allows (the engine: 1). */
  burstMax?: number;
  /** The burst window does not refuse an entry on a market where a same-side entry was just taken: two scanners agreeing. */
  burstSameMarketFree?: boolean;
}

export interface ReplayResult {
  candidates: number; taken: number; days: number;
  totalR: number; perTrade: number; maxDdR: number; worstDayR: number;
  /** Total R over the maximum drawdown; Infinity when there was none. */
  returnOverDd: number;
  /** The most positions that pointed the same way at once. */
  peakSameSide: number;
  /** Trades refused, by rule. */
  refused: Record<RefusalRule, number>;
  /** What the refused trades made in their own backtests, by rule: the R the rule gave up, before any crowding. */
  refusedR: Record<RefusalRule, number>;
  /** Closed R by UTC day (days since the epoch), for paired comparisons between rule sets. */
  dayR: Record<number, number>;
  /** The trades taken, in entry order. */
  trades: ReplayTrade[];
  /** The trades refused and the rule that refused each, in entry order. */
  refusedTrades: Array<{ rule: RefusalRule; trade: ReplayTrade }>;
}
export type RefusalRule = 'total' | 'symbol' | 'scanner' | 'burst' | 'cooldown' | 'sameSide' | 'symbolSide';

/** A trade that closed at or below this is a stop for the re-entry cooldown (a stop pays about −1R after costs). */
export const STOP_R = -0.9;

export function rulesFromConfig(cfg: Pick<AppConfig, 'risk'>): ReplayRules {
  const r = cfg.risk;
  return { maxTotal: r.maxPositionsTotal, maxPerSymbol: r.maxPositionsPerSymbol, maxPerScanner: r.perScannerMaxPositions,
    burstWindowMs: r.burstWindowSec * 1000, reentryCooldownMs: r.reentryCooldownMinutes * 60_000, maxSameSide: 0, maxPerSymbolSide: 0,
    ...(r.burstSameMarketFree ? { burstSameMarketFree: true } : {}) };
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

/**
 * Limits of the reading. A cell's backtest holds one position at a time, so a trade the account refuses still
 * blocks that cell's later signals here, where live the cell would be flat and free to take them: a rule that
 * refuses costs a little less live than it does in the replay. The cooldown reads a stop from the trade's R
 * (`stopR`), since a screen records no exit reason; live it is an exit on the stop itself.
 */
export function replayAccount(all: ReplayTrade[], rules: ReplayRules, window = commonWindow(all), stopR = STOP_R): ReplayResult {
  const pool = all.filter(t => t.entryAt >= window.from && t.entryAt <= window.to).sort((a, b) => a.entryAt - b.entryAt);
  const open: ReplayTrade[] = [];
  const lastStop = new Map<string, number>();
  const byDay = new Map<number, number>();
  const refused: ReplayResult['refused'] = { total: 0, symbol: 0, scanner: 0, burst: 0, cooldown: 0, sameSide: 0, symbolSide: 0 };
  const refusedR: ReplayResult['refusedR'] = { total: 0, symbol: 0, scanner: 0, burst: 0, cooldown: 0, sameSide: 0, symbolSide: 0 };
  const took: ReplayTrade[] = [];
  const refusedTrades: ReplayResult['refusedTrades'] = [];
  const refuse = (rule: RefusalRule, t: ReplayTrade) => { refused[rule]++; refusedR[rule] += t.r; refusedTrades.push({ rule, trade: t }); };
  let equity = 0, peak = 0, maxDd = 0, peakSameSide = 0;
  const over = (n: number, cap: number) => cap > 0 && n >= cap;
  // exits settle in time order, so the drawdown is the one the account would have seen
  const closeUntil = (at: number) => {
    const due = open.filter(o => o.exitAt <= at).sort((a, b) => a.exitAt - b.exitAt);
    for (const x of due) {
      equity += x.r; peak = Math.max(peak, equity); maxDd = Math.max(maxDd, peak - equity);
      const day = Math.floor(x.exitAt / 86_400_000); byDay.set(day, (byDay.get(day) ?? 0) + x.r);
      if (x.r <= stopR) lastStop.set(x.symbol, Math.max(lastStop.get(x.symbol) ?? -Infinity, x.exitAt));
      open.splice(open.indexOf(x), 1);
    }
  };
  for (const t of pool) {
    closeUntil(t.entryAt);
    const same = open.filter(o => o.side === t.side).length;
    // the order of the risk gate (risk/manager.ts), so each refusal is counted under the rule that would name it live
    if (over(open.length, rules.maxTotal)) { refuse('total', t); continue; }
    if (over(open.filter(o => o.symbol === t.symbol).length, rules.maxPerSymbol)) { refuse('symbol', t); continue; }
    if (over(open.filter(o => o.scannerId === t.scannerId).length, rules.maxPerScanner)) { refuse('scanner', t); continue; }
    if (rules.reentryCooldownMs > 0 && t.entryAt - (lastStop.get(t.symbol) ?? -Infinity) < rules.reentryCooldownMs) { refuse('cooldown', t); continue; }
    if (rules.burstWindowMs > 0) {
      const recent: ReplayTrade[] = [];
      for (let i = took.length - 1; i >= 0 && t.entryAt - took[i].entryAt < rules.burstWindowMs; i--) if (took[i].side === t.side) recent.push(took[i]);
      if (recent.length >= (rules.burstMax ?? 1) && !(rules.burstSameMarketFree && recent.some(o => o.symbol === t.symbol))) { refuse('burst', t); continue; }
    }
    if (over(same, rules.maxSameSide)) { refuse('sameSide', t); continue; }
    if (over(open.filter(o => o.symbol === t.symbol && o.side === t.side).length, rules.maxPerSymbolSide)) { refuse('symbolSide', t); continue; }
    open.push(t); took.push(t); peakSameSide = Math.max(peakSameSide, same + 1);
  }
  closeUntil(Infinity);
  const worstDayR = byDay.size ? Math.min(...byDay.values()) : 0;
  const taken = took.length;
  return { candidates: pool.length, taken, days: (window.to - window.from) / 86_400_000, totalR: equity, perTrade: taken ? equity / taken : 0,
    maxDdR: maxDd, worstDayR, returnOverDd: maxDd > 0 ? equity / maxDd : Infinity, peakSameSide, refused, refusedR, dayR: Object.fromEntries(byDay), trades: took, refusedTrades };
}

/**
 * Two rule sets on the same trades, day by day: the mean daily difference in closed R (b − a), its t statistic over
 * the days either traded, and how many days each won. A total that rests on a few days shows up as a low t.
 */
export function pairedByDay(a: ReplayResult, b: ReplayResult): { days: number; meanDiff: number; t: number; better: number; worse: number } {
  const days = [...new Set([...Object.keys(a.dayR), ...Object.keys(b.dayR)])];
  const d = days.map(k => (b.dayR[+k] ?? 0) - (a.dayR[+k] ?? 0));
  const n = d.length, mean = n ? d.reduce((x, y) => x + y, 0) / n : 0;
  const sd = n > 1 ? Math.sqrt(d.reduce((x, y) => x + (y - mean) ** 2, 0) / (n - 1)) : 0;
  return { days: n, meanDiff: mean, t: sd > 0 ? mean / (sd / Math.sqrt(n)) : 0, better: d.filter(x => x > 1e-9).length, worse: d.filter(x => x < -1e-9).length };
}
