/**
 * Live tape windows for the chart's market panel (decision 356): executed buy and sell volume over the last
 * 5 seconds to 5 minutes, from the `all_trades` prints the bot already receives. Display only — nothing here places,
 * sizes or blocks an order.
 *
 * Prints are summed into one-second buckets per market and kept for five minutes, so a window is a sum of buckets
 * and memory does not grow with the tape.
 */
import type { WsTrade } from '../delta/ws.ts';

export const TAPE_WINDOWS = [5, 15, 30, 60, 120, 300] as const;
const KEEP_SEC = 300;

interface Bucket { buy: number; sell: number; unknown: number; buyValue: number; sellValue: number; buyTrades: number; sellTrades: number; high: number; low: number }
export interface TapeWindow {
  seconds: number;
  /** Contracts bought and sold by the aggressor; `unknown` when the exchange did not say which side crossed. */
  buy: number; sell: number; unknown: number;
  /** Price × contracts; multiply by the contract value for the quote-currency amount. */
  buyValue: number; sellValue: number;
  buyTrades: number; sellTrades: number;
  /** High and low traded in the window (null when it had no print). */
  high: number | null; low: number | null;
}
export interface TapeView { symbol: string; lastPrice: number | null; lastAt: number | null; windows: TapeWindow[] }

export class LiveTape {
  private buckets = new Map<string, Map<number, Bucket>>();
  private last = new Map<string, { price: number; at: number }>();

  onTrade(t: WsTrade, now = Date.now()): void {
    if (!(t.price > 0) || !(t.qty > 0)) return;
    // an exchange stamp ahead of the local clock still belongs to "now"; a print older than the window is history
    const at = Math.min(Number.isFinite(t.timeMs) && t.timeKnown !== false ? t.timeMs : now, now);
    if (now - at > KEEP_SEC * 1000) return;
    const sec = Math.floor(at / 1000);
    let m = this.buckets.get(t.symbol);
    if (!m) { m = new Map(); this.buckets.set(t.symbol, m); }
    let b = m.get(sec);
    if (!b) {
      b = { buy: 0, sell: 0, unknown: 0, buyValue: 0, sellValue: 0, buyTrades: 0, sellTrades: 0, high: t.price, low: t.price };
      m.set(sec, b);
      // one new second at most per print: drop what has aged out
      const cut = Math.floor(now / 1000) - KEEP_SEC;
      for (const k of m.keys()) { if (k >= cut) break; m.delete(k); }
    }
    if (t.aggressor === 'buy') { b.buy += t.qty; b.buyValue += t.price * t.qty; b.buyTrades++; }
    else if (t.aggressor === 'sell') { b.sell += t.qty; b.sellValue += t.price * t.qty; b.sellTrades++; }
    else b.unknown += t.qty;
    b.high = Math.max(b.high, t.price); b.low = Math.min(b.low, t.price);
    const prev = this.last.get(t.symbol);
    if (!prev || at >= prev.at) this.last.set(t.symbol, { price: t.price, at });
  }

  view(symbol: string, now = Date.now()): TapeView {
    const m = this.buckets.get(symbol), nowSec = Math.floor(now / 1000);
    const windows = TAPE_WINDOWS.map(seconds => {
      const w: TapeWindow = { seconds, buy: 0, sell: 0, unknown: 0, buyValue: 0, sellValue: 0, buyTrades: 0, sellTrades: 0, high: null, low: null };
      if (m) for (const [sec, b] of m) {
        if (sec <= nowSec - seconds || sec > nowSec) continue;
        w.buy += b.buy; w.sell += b.sell; w.unknown += b.unknown; w.buyValue += b.buyValue; w.sellValue += b.sellValue;
        w.buyTrades += b.buyTrades; w.sellTrades += b.sellTrades;
        w.high = w.high === null ? b.high : Math.max(w.high, b.high); w.low = w.low === null ? b.low : Math.min(w.low, b.low);
      }
      return w;
    });
    const last = this.last.get(symbol);
    return { symbol, lastPrice: last?.price ?? null, lastAt: last?.at ?? null, windows };
  }
}

export interface BookLevel { price: number; size: number }
export interface BookView { source: string; at: number; bids: BookLevel[]; asks: BookLevel[] }
/** The nearest `depth` levels of each side, best first; levels with no size are dropped. */
export function topOfBook(book: { bids: BookLevel[]; asks: BookLevel[] }, depth = 20): { bids: BookLevel[]; asks: BookLevel[] } {
  const clean = (side: BookLevel[], sign: number) => side.filter(l => l.price > 0 && l.size > 0).sort((a, b) => sign * (a.price - b.price)).slice(0, depth);
  return { bids: clean(book.bids, -1), asks: clean(book.asks, 1) };
}
