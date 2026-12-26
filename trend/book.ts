// The Trend Paper ledger: one JSON file, rewritten atomically after every change.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import {
  TREND_RULES,
  TREND_SYMBOLS,
  type TrendPosition,
  type TrendSide,
  type TrendTrade,
} from "../shared/trend.ts";

type State = {
  version: 1;
  start: number;
  seq: number;
  balance: number;
  positions: TrendPosition[];
  trades: TrendTrade[];
  /** The last 8-hour funding time already charged, per symbol. */
  fundedAt: Record<string, number>;
  /** The UTC day (in days since the epoch) of each coin's latest exit. */
  exitDay: Record<string, number>;
};
const FUNDING_MS = 8 * 3_600_000;
const fee = (price: number, qty: number, contractValue: number) =>
  (price * qty * contractValue * TREND_RULES.feePct) / 100;

export class TrendBook {
  s: State;
  private path: string | null;
  constructor(path: string | null, now = Date.now()) {
    this.path = path;
    if (path && existsSync(path)) {
      const s = JSON.parse(readFileSync(path, "utf8"));
      if (
        s?.version !== 1 ||
        !Array.isArray(s.positions) ||
        !Array.isArray(s.trades) ||
        !Number.isFinite(s.balance)
      )
        throw Error("Trend ledger is unreadable; refusing to start over it");
      this.s = { exitDay: {}, ...s };
    } else
      this.s = {
        version: 1,
        start: now,
        seq: 0,
        balance: TREND_RULES.initialEquity,
        positions: [],
        trades: [],
        fundedAt: {},
        exitDay: {},
      };
  }
  private save() {
    if (!this.path) return;
    writeFileSync(this.path + ".tmp", JSON.stringify(this.s), { mode: 0o600 });
    renameSync(this.path + ".tmp", this.path);
  }
  /** A coin that exited today waits for the next UTC day, so a price resting past a level cannot re-enter in a loop. */
  exitedToday(symbol: string, at: number) {
    return this.s.exitDay[symbol] === Math.floor(at / 86_400_000);
  }
  position(symbol: string) {
    return this.s.positions.find((p) => p.symbol === symbol);
  }
  /**
   * Whole contracts for an equal share of the balance per coin: one tenth each, so ten open
   * positions use the balance once and no leverage is needed. 0 when one contract is too large.
   */
  quantity(price: number, contractValue: number): number {
    const share = this.s.balance / TREND_SYMBOLS.length;
    return price > 0 && contractValue > 0 && share > 0
      ? Math.floor(share / (price * contractValue))
      : 0;
  }
  open(
    symbol: string,
    side: TrendSide,
    price: number,
    stop: number,
    n: number,
    contractValue: number,
    at: number,
  ) {
    if (this.position(symbol)) throw Error("One position per coin");
    const qty = this.quantity(price, contractValue);
    if (qty < 1) return null;
    const cost = fee(price, qty, contractValue);
    const p: TrendPosition = {
      id: ++this.s.seq,
      symbol,
      side,
      qty,
      contractValue,
      entryPrice: price,
      entryAt: at,
      stop,
      n,
      fees: cost,
      funding: 0,
    };
    this.s.balance -= cost;
    this.s.positions.push(p);
    // Funding is owed from the next settlement after the entry, never for one already past.
    this.s.fundedAt[symbol] = Math.floor(at / FUNDING_MS) * FUNDING_MS;
    this.save();
    return p;
  }
  close(
    symbol: string,
    price: number,
    reason: TrendTrade["reason"],
    at: number,
  ): TrendTrade {
    const p = this.position(symbol);
    if (!p) throw Error("No position to close");
    const cost = fee(price, p.qty, p.contractValue);
    const gross =
      (p.side === "long" ? 1 : -1) *
      (price - p.entryPrice) *
      p.qty *
      p.contractValue;
    const fees = p.fees + cost;
    const t: TrendTrade = {
      ...p,
      fees,
      exitPrice: price,
      exitAt: at,
      reason,
      gross,
      net: gross - fees - p.funding,
    };
    this.s.balance += gross - cost;
    this.s.positions = this.s.positions.filter((x) => x !== p);
    this.s.trades.push(t);
    this.s.exitDay[symbol] = Math.floor(at / 86_400_000);
    this.save();
    return t;
  }
  /**
   * Charge every 8-hour funding settlement passed since the last one charged, at the rate and mark
   * given. A positive rate is paid by longs and received by shorts. Returns the amount charged.
   */
  fund(symbol: string, ratePct: number, mark: number, at: number): number {
    const p = this.position(symbol);
    if (!p || !Number.isFinite(ratePct) || !(mark > 0)) return 0;
    const due = Math.floor(at / FUNDING_MS) * FUNDING_MS;
    const last = this.s.fundedAt[symbol] ?? due;
    const settlements = Math.max(0, Math.round((due - last) / FUNDING_MS));
    if (!settlements) return 0;
    const cost =
      ((p.side === "long" ? 1 : -1) *
        mark *
        p.qty *
        p.contractValue *
        ratePct *
        settlements) /
      100;
    p.funding += cost;
    this.s.balance -= cost;
    this.s.fundedAt[symbol] = due;
    this.save();
    return cost;
  }
}
