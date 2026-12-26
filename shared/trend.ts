// The daily breakout Paper desk ("Trend Paper"): types shared by its service, the API and the dashboard.
// The desk is read-only from outside: nothing here can place, change or close a trade.
export const TREND_SYMBOLS = [
  "ETHUSD",
  "BTCUSD",
  "SOLUSD",
  "XRPUSD",
  "DOGEUSD",
  "BNBUSD",
  "ADAUSD",
  "LINKUSD",
  "AVAXUSD",
  "LTCUSD",
] as const;
export const TREND_RULES = {
  /** Enter when price breaks the high or low of this many closed days. */
  entryDays: 55,
  /** Exit when price breaks the opposite extreme of this many closed days. */
  exitDays: 20,
  /** Days in the average true range ("N"). */
  atrDays: 20,
  /** The protective stop sits this many N from the entry. */
  stopN: 2,
  /** Taker fee per side in percent, with 18% GST. */
  feePct: 0.05 * 1.18,
  initialEquity: 1000,
} as const;
export type TrendSide = "long" | "short";
export type TrendLevels = {
  /** Open time of the newest closed day used, in seconds. */
  day: number;
  n: number;
  entryHigh: number;
  entryLow: number;
  exitHigh: number;
  exitLow: number;
};
export type TrendPosition = {
  id: number;
  symbol: string;
  side: TrendSide;
  /** Whole contracts. */
  qty: number;
  contractValue: number;
  entryPrice: number;
  entryAt: number;
  /** Fixed at entry: entry ∓ stopN × N. */
  stop: number;
  n: number;
  /** Fees and funding paid so far, as positive costs (funding received is negative). */
  fees: number;
  funding: number;
};
export type TrendTrade = TrendPosition & {
  exitPrice: number;
  exitAt: number;
  reason: "stop" | "exit-channel";
  /** Price result before costs. */
  gross: number;
  /** After every fee and funding payment. */
  net: number;
};
export type TrendRow = {
  symbol: string;
  bid: number | null;
  ask: number | null;
  quoteAt: number | null;
  levels: TrendLevels | null;
  /** Why this coin cannot enter right now, or null when it can. */
  blocked: string | null;
};
export type TrendView = {
  version: 1;
  desk: "trend";
  mode: "paper";
  at: number;
  start: number;
  rules: typeof TREND_RULES;
  initialEquity: number;
  /** Starting equity plus every closed result, fee and funding payment, without open-position marks. */
  balance: number;
  /** Balance plus the open positions marked at the exit side of the quote; null when a quote is missing. */
  equity: number | null;
  rows: TrendRow[];
  positions: (TrendPosition & {
    mark: number | null;
    unrealized: number | null;
    exitAt: number | null;
  })[];
  trades: TrendTrade[];
  closed: number;
  wins: number;
  net: number;
  errors: string[];
};
