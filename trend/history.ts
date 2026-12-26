// The Trend desk's closed trades in the shape the cross-desk book reads. Read-only for every consumer.
import {
  istDate,
  type BookDay,
  type DeskHistory,
} from "../shared/platformBook.ts";
import type { TrendTrade } from "../shared/trend.ts";

export const TREND_STRATEGY = "Daily breakout 55/20";

export function trendHistory(
  trades: TrendTrade[],
  start: number,
  now: number,
): DeskHistory {
  const days = new Map<string, BookDay>();
  for (const t of trades) {
    const date = istDate(t.exitAt);
    const d = days.get(date) ?? { date, closed: 0, wins: 0, net: 0, fees: 0 };
    d.closed++;
    if (t.net > 0) d.wins++;
    d.net += t.net;
    // Funding is a cost of holding, so it is reported with the fees.
    d.fees += t.fees + t.funding;
    days.set(date, d);
  }
  return {
    version: 1,
    desk: "trend",
    at: now,
    currency: "USD",
    // Daily rules close a handful of trades a year, so the whole ledger is always listed.
    since: start,
    days: [...days.values()],
    trades: trades.map((t) => {
      const risk = Math.abs(t.entryPrice - t.stop) * t.qty * t.contractValue;
      return {
        desk: "trend" as const,
        id: String(t.id),
        market: t.symbol,
        strategy: TREND_STRATEGY,
        tf: "1d",
        side: t.side,
        entryAt: t.entryAt,
        exitAt: t.exitAt,
        entryPrice: t.entryPrice,
        exitPrice: t.exitPrice,
        fees: t.fees + t.funding,
        net: t.net,
        r: risk > 0 ? t.net / risk : null,
        reason: t.reason,
      };
    }),
  };
}
