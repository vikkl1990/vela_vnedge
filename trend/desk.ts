// The Trend Paper desk without I/O: market inputs go in, the ledger changes, a view comes out.
import {
  TREND_RULES,
  TREND_SYMBOLS,
  type TrendRow,
  type TrendView,
} from "../shared/trend.ts";
import { TrendBook } from "./book.ts";
import {
  entrySignal,
  exitSignal,
  freshQuote,
  levels,
  type Bar,
  type Quote,
} from "./rules.ts";

export type Market = {
  quote?: Quote;
  /** Funding per 8 hours in percent, and the mark price it applies to. */
  ratePct?: number;
  mark?: number;
  bars?: Bar[];
  contractValue?: number;
};

export class TrendDesk {
  readonly markets = new Map<string, Market>();
  readonly book: TrendBook;
  constructor(book: TrendBook) {
    this.book = book;
  }

  private blocked(symbol: string, now: number): string | null {
    const m = this.markets.get(symbol);
    if (!freshQuote(m?.quote, now)) return "No fresh quote";
    if (!m?.bars || !levels(m.bars, now)) return "Daily candles incomplete";
    if (!(m.contractValue && m.contractValue > 0))
      return "Contract details missing";
    if (this.book.position(symbol)) return null;
    if (this.book.exitedToday(symbol, now))
      return "Exited today; next entry from tomorrow (UTC)";
    if (this.book.quantity(m.quote.ask, m.contractValue) < 1)
      return "One contract is larger than this coin's share";
    return null;
  }

  /** One pass for one coin: charge funding, exit if a level is hit, then enter if flat and allowed. */
  step(symbol: string, now: number): ("funded" | "closed" | "opened")[] {
    const done: ("funded" | "closed" | "opened")[] = [];
    const m = this.markets.get(symbol);
    const q = m?.quote;
    if (!m || !freshQuote(q, now)) return done;
    const l = m.bars ? levels(m.bars, now) : null;
    const held = this.book.position(symbol);
    if (held) {
      if (
        m.ratePct !== undefined &&
        m.mark &&
        this.book.fund(symbol, m.ratePct, m.mark, now)
      )
        done.push("funded");
      const exit = exitSignal(held, l, q);
      if (!exit) return done;
      this.book.close(symbol, exit.price, exit.reason, now);
      done.push("closed");
    }
    if (!l || this.blocked(symbol, now)) return done;
    const entry = entrySignal(l, q);
    if (
      entry &&
      this.book.open(
        symbol,
        entry.side,
        entry.price,
        entry.stop,
        l.n,
        m.contractValue!,
        now,
      )
    )
      done.push("opened");
    return done;
  }

  view(now: number, errors: string[] = []): TrendView {
    const s = this.book.s;
    const rows: TrendRow[] = TREND_SYMBOLS.map((symbol) => {
      const m = this.markets.get(symbol);
      const fresh = freshQuote(m?.quote, now) ? m!.quote! : null;
      return {
        symbol,
        bid: fresh?.bid ?? null,
        ask: fresh?.ask ?? null,
        quoteAt: m?.quote?.at ?? null,
        levels: m?.bars ? levels(m.bars, now) : null,
        blocked: this.blocked(symbol, now),
      };
    });
    const positions = s.positions.map((p) => {
      const q = this.markets.get(p.symbol)?.quote;
      const mark = freshQuote(q, now)
        ? p.side === "long"
          ? q.bid
          : q.ask
        : null;
      return {
        ...p,
        mark,
        unrealized:
          mark === null
            ? null
            : (p.side === "long" ? 1 : -1) *
              (mark - p.entryPrice) *
              p.qty *
              p.contractValue,
        exitAt: null,
      };
    });
    const open = positions.reduce<number | null>(
      (sum, p) =>
        sum === null || p.unrealized === null ? null : sum + p.unrealized,
      0,
    );
    return {
      version: 1,
      desk: "trend",
      mode: "paper",
      at: now,
      start: s.start,
      rules: TREND_RULES,
      initialEquity: TREND_RULES.initialEquity,
      balance: s.balance,
      equity: open === null ? null : s.balance + open,
      rows,
      positions,
      trades: s.trades.slice(-200).reverse(),
      closed: s.trades.length,
      wins: s.trades.filter((t) => t.net > 0).length,
      net: s.trades.reduce((sum, t) => sum + t.net, 0),
      errors,
    };
  }
}
