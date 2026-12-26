// One closed-trade record shared by the four Paper desks. Each desk keeps its own ledger and
// only publishes this read-only history; nothing here can place, change or close a trade.
export type BookDesk = "eth" | "meme" | "solana" | "trend";
export type BookTrade = {
  desk: BookDesk;
  id: string;
  market: string;
  strategy: string;
  tf: string | null;
  side: "long" | "short";
  entryAt: number;
  exitAt: number;
  entryPrice: number | null;
  exitPrice: number | null;
  /** Fees of every leg, in the desk currency. Null while the desk's accounting is incomplete. */
  fees: number | null;
  /** After fees, in the desk currency. */
  net: number;
  /** Net divided by the risk planned at entry. Null when the desk recorded no planned risk. */
  r: number | null;
  reason: string;
};
/** One IST calendar day. A trade counts in full on the day its last leg closed. */
export type BookDay = {
  date: string;
  closed: number;
  wins: number;
  net: number;
  fees: number;
};
export type DeskHistory = {
  version: 1;
  desk: BookDesk;
  at: number;
  currency: "USD" | "USDC";
  /** `trades` holds every trade closed at or after this time; `days` covers the whole ledger. */
  since: number;
  days: BookDay[];
  trades: BookTrade[];
};
export type BookStrategy = {
  desk: BookDesk;
  strategy: string;
  tf: string | null;
  closed: number;
  wins: number;
  net: number;
  fees: number;
  sumR: number | null;
};
export type BookDeskState = {
  desk: BookDesk;
  ok: boolean;
  /** When this desk's figures were read; null when the desk could not be read. */
  at: number | null;
  currency: "USD" | "USDC";
  closed: number;
  wins: number;
  net: number;
  fees: number;
  /** Closed trades whose net is not final yet and are left out of the totals. */
  pending: number;
  /** The trade list and strategy table reach back to here; day totals always cover the whole range. */
  tradesFrom: number | null;
};
export type PlatformBook = {
  at: number;
  from: string;
  to: string;
  desks: BookDeskState[];
  days: (BookDay & { desk: BookDesk })[];
  strategies: BookStrategy[];
  trades: BookTrade[];
  /** Trades matching the filters before the row limit. */
  total: number;
};
export const BOOK_DESKS: BookDesk[] = ["eth", "meme", "solana", "trend"];
export const istDate = (ms: number) =>
  new Date(ms + 19_800_000).toISOString().slice(0, 10);
export const istStart = (date: string) =>
  Date.parse(date + "T00:00:00Z") - 19_800_000;
