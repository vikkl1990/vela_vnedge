/**
 * Market screener rows for the chart page (decision 357): every Delta perpetual with its recent moves, 24-hour
 * turnover and, for the markets whose tape the bot receives, the last five minutes of executed volume. One row is the
 * join of three things the server already holds: the market list, the movers ring and the live tape. Display only.
 */
import type { MoverRow } from '../markets/movers.ts';
import type { TapeView } from './liveTape.ts';

export interface ScreenerMarket { symbol: string; price: number; change24hPct: number; volume24h: number; contractValue: number }
export interface ScreenerRow {
  symbol: string;
  price: number;
  /** Percent change over 5, 15 and 60 minutes; null until the server has watched that long. */
  ch5: number | null; ch15: number | null; ch60: number | null;
  change24hPct: number;
  /** 24-hour turnover in USD. */
  turnover24h: number;
  /** Whether the bot receives this market's tape. */
  tracked: boolean;
  /** The last five minutes of the tape in USD; null for a market the bot does not follow. */
  tape5m: { buy: number; sell: number; trades: number; rangePct: number | null } | null;
}

export function screenerRows(markets: ScreenerMarket[], movers: MoverRow[], tracked: Set<string>, tape: (symbol: string) => TapeView): ScreenerRow[] {
  const move = new Map(movers.map(m => [m.symbol, m]));
  return markets.filter(m => m.price > 0).map(m => {
    const mv = move.get(m.symbol), isTracked = tracked.has(m.symbol);
    let tape5m: ScreenerRow['tape5m'] = null;
    if (isTracked) {
      const w = tape(m.symbol).windows.at(-1);
      const unit = m.contractValue > 0 ? m.contractValue : 1;
      tape5m = w
        ? { buy: w.buyValue * unit, sell: w.sellValue * unit, trades: w.buyTrades + w.sellTrades, rangePct: w.high !== null && w.low !== null && w.low > 0 ? (w.high - w.low) / w.low * 100 : null }
        : { buy: 0, sell: 0, trades: 0, rangePct: null };
    }
    return { symbol: m.symbol, price: m.price, ch5: mv?.ch5 ?? null, ch15: mv?.ch15 ?? null, ch60: mv?.ch60 ?? null,
      change24hPct: m.change24hPct, turnover24h: m.volume24h, tracked: isTracked, tape5m };
  });
}
