/**
 * Mark price + funding state per symbol (phase 2). Fed by the `mark_price` and `funding_rate`
 * websocket channels; the paper engine reads marks for liquidation and the funding scheduler
 * (`dueFunding`) hands out one charge per symbol per funding timestamp.
 */
import { EventEmitter } from 'node:events';
import type { WsFunding, WsMark, WsTicker, WsQuote } from '../delta/ws.ts';

export interface MarkState {
  markPrice: number;
  at: number;
  bestBid: number | null;
  bestAsk: number | null;
  quoteAt?: number | null;
  quoteExchangeAt?: number | null;
  quoteSource?: QuoteSource | null;
  bidSize?: number | null;
  askSize?: number | null;
  bookAt?: number | null;
}
type QuoteSource = 'ob_l1' | 'rest_depth' | 'ticker' | 'mark' | 'manual';
interface QuoteState {
  bid: number;
  ask: number;
  at: number;
  exchangeAt: number | null;
  source: QuoteSource;
  bidSize: number | null;
  askSize: number | null;
  bookAt: number | null;
}
/** Allowance for clock skew between Delta and this host when judging a quote by its exchange time. */
export const QUOTE_SKEW_MS = 2000;
export interface FundingState {
  /** Percent per funding interval (Delta convention: 0.01 = 0.01 %). Positive → longs pay shorts. */
  ratePct: number;
  predictedRatePct: number | null;
  intervalSec: number;
  /** Next funding realization (epoch ms). */
  nextAt: number;
  /** When the rate was last received (epoch ms). */
  at: number;
  /** Last realization timestamp that was charged (epoch ms). */
  lastChargedAt: number | null;
}
export interface FundingCharge {
  symbol: string;
  ratePct: number;
  at: number;
}

export const FUNDING_INTERVAL_MS = 8 * 3600 * 1000;

export class MarkStore extends EventEmitter {
  private marks = new Map<string, MarkState>();
  /**
   * Top of book, kept apart from the mark price so that either channel can supply it: Delta
   * India sends `best_bid`/`best_ask` on `mark_price` and `quotes.best_bid`/`best_ask` on
   * `v2/ticker`. Two clocks: `at` is local receipt, `exchangeAt` Delta's own timestamp. A quote
   * must be fresh on both: a message that sat in a buffer for an hour is fresh on receipt only.
   */
  private quotes = new Map<string, QuoteState>();
  private fundingBySymbol = new Map<string, FundingState>();

  /** Reporting copy retains both source and receipt clocks, including stale observations. */
  readSnapshot() {
    return { marks: [...this.marks], quotes: [...this.quotes], funding: [...this.fundingBySymbol] };
  }
  installReadSnapshot(snapshot: ReturnType<MarkStore['readSnapshot']>) {
    this.marks = new Map(snapshot.marks);
    this.quotes = new Map(snapshot.quotes);
    this.fundingBySymbol = new Map(snapshot.funding);
  }

  /** Record a top-of-book snapshot. Crossed, zero or out-of-order quotes are ignored. */
  setQuotes(
    symbol: string,
    bid: number | null,
    ask: number | null,
    at = Date.now(),
    exchangeAt: number | null = null,
    source: QuoteSource = 'manual',
    size?: { bidSize: number; askSize: number; bookAt: number },
  ): void {
    if (bid === null || ask === null) return;
    if (!(Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask > 0 && bid <= ask)) return;
    const ex = exchangeAt !== null && Number.isFinite(exchangeAt) && exchangeAt > 0 ? exchangeAt : null;
    if (ex !== null && ex > at + QUOTE_SKEW_MS) return;
    const prev = this.quotes.get(symbol);
    // Slow summary messages must not overwrite a healthy L1 book. Fallback remains explicit.
    if (prev?.source === 'ob_l1' && source !== 'ob_l1' && this.fresh(prev, 10_000, at)) return;
    // order by the exchange's clock when both have one: a late-delivered older quote must not win
    if (prev && (ex !== null && prev.exchangeAt !== null ? ex < prev.exchangeAt : at < prev.at)) return;
    if (prev && at < prev.at) return;
    this.quotes.set(symbol, {
      bid,
      ask,
      at,
      exchangeAt: ex,
      source,
      bidSize: size?.bidSize ?? null,
      askSize: size?.askSize ?? null,
      bookAt: size?.bookAt ?? null,
    });
  }

  onWsQuote(q: WsQuote): void {
    this.setQuotes(q.symbol, q.bestBid, q.bestAsk, q.receivedAt, q.timeMs, 'ob_l1', {
      bidSize: q.bidSize,
      askSize: q.askSize,
      bookAt: q.bookTimeMs,
    });
  }
  invalidateQuotes(symbols?: string[]): void {
    if (symbols) for (const s of symbols) this.quotes.delete(s);
    else this.quotes.clear();
  }

  /** `v2/ticker` is the channel that actually carries `quotes.best_bid` / `quotes.best_ask`. */
  onWsTicker(t: WsTicker): void {
    this.setQuotes(t.symbol, t.bestBid, t.bestAsk, Date.now(), t.timeMs, 'ticker');
  }

  /** Symbols currently holding a quote no older than `maxAgeMs` (0 = any age). */
  quotedSymbols(maxAgeMs = 0, now = Date.now()): string[] {
    return [...this.quotes.entries()]
      .filter(([, q]) => maxAgeMs <= 0 || this.fresh(q, maxAgeMs, now))
      .map(([s]) => s);
  }

  setMark(
    symbol: string,
    markPrice: number,
    at = Date.now(),
    bestBid: number | null = null,
    bestAsk: number | null = null,
  ): void {
    if (!(markPrice > 0)) return;
    const prev = this.marks.get(symbol);
    if (prev && at < prev.at) return;
    this.marks.set(symbol, { markPrice, at, bestBid, bestAsk });
    this.setQuotes(symbol, bestBid, bestAsk, Date.now(), at, 'mark');
    this.emit('mark', { symbol, markPrice, at });
  }
  /**
   * Executable side of a fresh top-of-book: `buy` → ask, `sell` → bid.
   * Returns null when there is no quote, it is stale, or it is crossed/invalid.
   */
  executable(symbol: string, side: 'buy' | 'sell', maxAgeMs: number, now = Date.now()): number | null {
    const q = this.quotes.get(symbol);
    if (!q) return null;
    if (!(q.bid > 0 && q.ask > 0 && q.bid <= q.ask)) return null;
    if (maxAgeMs > 0 && !this.fresh(q, maxAgeMs, now)) return null;
    return side === 'buy' ? q.ask : q.bid;
  }

  private fresh(q: { at: number; exchangeAt: number | null }, maxAgeMs: number, now: number): boolean {
    if (now - q.at > maxAgeMs || q.at > now + QUOTE_SKEW_MS) return false;
    return (
      q.exchangeAt === null ||
      (q.exchangeAt <= now + QUOTE_SKEW_MS && now - q.exchangeAt <= maxAgeMs + QUOTE_SKEW_MS)
    );
  }

  onWsMark(m: WsMark): void {
    this.setMark(m.symbol, m.markPrice, m.timeMs, m.bestBid, m.bestAsk);
  }
  mark(symbol: string): number | undefined {
    return this.marks.get(symbol)?.markPrice;
  }
  markState(symbol: string): MarkState | undefined {
    const m = this.marks.get(symbol);
    const q = this.quotes.get(symbol);
    // a quote from the ticker channel alone is still a quote: report it with its own timestamps
    if (!m)
      return q
        ? {
            markPrice: (q.bid + q.ask) / 2,
            at: q.at,
            bestBid: q.bid,
            bestAsk: q.ask,
            quoteAt: q.at,
            quoteExchangeAt: q.exchangeAt,
            quoteSource: q.source,
            bidSize: q.bidSize,
            askSize: q.askSize,
            bookAt: q.bookAt,
          }
        : undefined;
    return q
      ? {
          ...m,
          bestBid: q.bid,
          bestAsk: q.ask,
          quoteAt: q.at,
          quoteExchangeAt: q.exchangeAt,
          quoteSource: q.source,
          bidSize: q.bidSize,
          askSize: q.askSize,
          bookAt: q.bookAt,
        }
      : { ...m, bestBid: null, bestAsk: null, quoteAt: null, quoteExchangeAt: null, quoteSource: null };
  }

  quoteSummary(maxAgeMs = 10_000, now = Date.now()) {
    const rows = [...this.quotes].map(([symbol, q]) => ({
      symbol,
      source: q.source,
      bid: q.bid,
      ask: q.ask,
      bidSize: q.bidSize,
      askSize: q.askSize,
      receivedAt: q.at,
      exchangeAt: q.exchangeAt,
      bookAt: q.bookAt,
      ageMs: Math.max(now - q.at, q.exchangeAt === null ? 0 : now - q.exchangeAt, 0),
      fresh: this.fresh(q, maxAgeMs > 0 ? maxAgeMs : 10_000, now),
    }));
    return {
      at: now,
      total: rows.length,
      fresh: rows.filter((q) => q.fresh).length,
      l1: rows.filter((q) => q.fresh && q.source === 'ob_l1').length,
      fallback: rows.filter((q) => q.fresh && q.source !== 'ob_l1').length,
      rows,
    };
  }
  /** Quoted spread in bps; null when no quotes. */
  spreadBps(symbol: string): number | null {
    const q = this.quotes.get(symbol);
    if (!q || !(q.bid > 0)) return null;
    return ((q.ask - q.bid) / ((q.ask + q.bid) / 2)) * 10_000;
  }

  setFunding(
    symbol: string,
    f: {
      ratePct: number;
      predictedRatePct?: number | null;
      intervalSec?: number;
      nextAt: number;
      at?: number;
    },
  ): void {
    const prev = this.fundingBySymbol.get(symbol);
    const intervalSec = f.intervalSec && f.intervalSec > 0 ? f.intervalSec : FUNDING_INTERVAL_MS / 1000;
    const at = f.at ?? Date.now();
    if (!Number.isFinite(f.ratePct) || !Number.isFinite(at) || (prev && at < prev.at)) return;
    let nextAt = f.nextAt > 0 ? f.nextAt : (prev?.nextAt ?? nextFundingAfter(at, intervalSec));
    // Delta keeps publishing the previous realization for a moment after it passed; never re-charge a charged slot.
    if (prev?.lastChargedAt !== null && prev?.lastChargedAt !== undefined && nextAt <= prev.lastChargedAt)
      nextAt = prev.lastChargedAt + intervalSec * 1000;
    this.fundingBySymbol.set(symbol, {
      ratePct: f.ratePct,
      predictedRatePct: f.predictedRatePct ?? null,
      intervalSec,
      nextAt,
      at,
      lastChargedAt: prev?.lastChargedAt ?? null,
    });
    this.emit('funding', { symbol, ratePct: f.ratePct, nextAt });
  }
  onWsFunding(f: WsFunding): void {
    this.setFunding(f.symbol, {
      ratePct: f.ratePct,
      predictedRatePct: f.predictedRatePct,
      intervalSec: f.intervalSec,
      nextAt: f.nextAt,
      at: f.timeMs,
    });
  }
  funding(symbol: string): FundingState | undefined {
    return this.fundingBySymbol.get(symbol);
  }

  /**
   * Charges that became due by `now`: one per symbol per realization timestamp, with the rate
   * in force at that time. Advances the schedule so each slot is returned exactly once; if the
   * feed was silent for several slots only the most recent one is charged.
   */
  dueFunding(now = Date.now()): FundingCharge[] {
    const out: FundingCharge[] = [];
    for (const [symbol, f] of this.fundingBySymbol) {
      while (f.nextAt > 0 && f.nextAt <= now) {
        const at = f.nextAt;
        const next = at + f.intervalSec * 1000;
        if (next <= now) {
          f.nextAt = next;
          continue;
        }
        out.push({ symbol, ratePct: f.ratePct, at });
        f.lastChargedAt = at;
        f.nextAt = next;
      }
    }
    return out;
  }

  /** Includes the top of book: leaving it out once made a working quote feed look dead. */
  snapshot(): Record<
    string,
    {
      markPrice: number | null;
      at: number;
      bestBid: number | null;
      bestAsk: number | null;
      quoteAt: number | null;
      spreadBps: number | null;
      funding: FundingState | null;
    }
  > {
    const out: Record<
      string,
      {
        markPrice: number | null;
        at: number;
        bestBid: number | null;
        bestAsk: number | null;
        quoteAt: number | null;
        spreadBps: number | null;
        funding: FundingState | null;
      }
    > = {};
    const quote = (s: string) => {
      const q = this.quotes.get(s);
      return {
        bestBid: q?.bid ?? null,
        bestAsk: q?.ask ?? null,
        quoteAt: q?.at ?? null,
        spreadBps: this.spreadBps(s),
      };
    };
    for (const [s, m] of this.marks)
      out[s] = {
        markPrice: m.markPrice,
        at: m.at,
        ...quote(s),
        funding: this.fundingBySymbol.get(s) ?? null,
      };
    for (const [s, f] of this.fundingBySymbol)
      if (!out[s]) out[s] = { markPrice: null, at: 0, ...quote(s), funding: f };
    for (const s of this.quotes.keys())
      if (!out[s]) out[s] = { markPrice: null, at: 0, ...quote(s), funding: null };
    return out;
  }
}

/** Next Delta funding realization strictly after `at` (multiples of the interval from the UTC epoch: 00:00/08:00/16:00 UTC). */
export function nextFundingAfter(at: number, intervalSec = FUNDING_INTERVAL_MS / 1000): number {
  const ms = intervalSec * 1000;
  return Math.floor(at / ms) * ms + ms;
}
