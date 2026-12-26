// The daily breakout rules, pure: closed daily bars and a quote in, a decision out.
// These are the rules measured on Delta India daily candles from February 2024 to December 2026
// (55-day entry, 20-day exit, 2N stop, both sides), without pyramiding.
import {
  TREND_RULES,
  type TrendLevels,
  type TrendPosition,
  type TrendSide,
} from "../shared/trend.ts";

export type Bar = {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
};
export type Quote = { at: number; bid: number; ask: number };
const DAY = 86_400;

/**
 * The newest run of closed, consecutive UTC days ending yesterday. Null when the last closed day is
 * missing or the run is too short: a level computed across a gap is not the level the rules mean.
 */
export function closedDays(bars: Bar[], now: number): Bar[] | null {
  const today = Math.floor(now / 1000 / DAY) * DAY;
  const done = bars
    .filter(
      (b) =>
        b.time % DAY === 0 &&
        b.time < today &&
        [b.open, b.high, b.low, b.close].every(
          (v) => Number.isFinite(v) && v > 0,
        ) &&
        b.high >= Math.max(b.open, b.close) &&
        b.low <= Math.min(b.open, b.close),
    )
    .sort((a, b) => a.time - b.time);
  if (!done.length || done[done.length - 1].time !== today - DAY) return null;
  let first = done.length - 1;
  while (first > 0 && done[first].time - done[first - 1].time === DAY) first--;
  const run = done.slice(first);
  return run.length >= TREND_RULES.entryDays + 1 ? run : null;
}

/** Wilder's average true range, seeded with the mean of the first `days` true ranges. */
export function averageTrueRange(bars: Bar[], days: number): number | null {
  if (bars.length < days + 1) return null;
  const tr = (i: number) =>
    Math.max(
      bars[i].high - bars[i].low,
      Math.abs(bars[i].high - bars[i - 1].close),
      Math.abs(bars[i].low - bars[i - 1].close),
    );
  let n = 0;
  for (let i = 1; i <= days; i++) n += tr(i) / days;
  for (let i = days + 1; i < bars.length; i++)
    n = (n * (days - 1) + tr(i)) / days;
  return n > 0 ? n : null;
}

export function levels(bars: Bar[], now: number): TrendLevels | null {
  const days = closedDays(bars, now);
  if (!days) return null;
  const n = averageTrueRange(days, TREND_RULES.atrDays);
  if (!n) return null;
  const last = (k: number) => days.slice(-k);
  const hi = (k: number) => Math.max(...last(k).map((b) => b.high));
  const lo = (k: number) => Math.min(...last(k).map((b) => b.low));
  return {
    day: days[days.length - 1].time,
    n,
    entryHigh: hi(TREND_RULES.entryDays),
    entryLow: lo(TREND_RULES.entryDays),
    exitHigh: hi(TREND_RULES.exitDays),
    exitLow: lo(TREND_RULES.exitDays),
  };
}

/** A quote is usable when it is uncrossed, positive and no older than 15 seconds. */
export const freshQuote = (q: Quote | undefined, now: number): q is Quote =>
  !!q &&
  q.bid > 0 &&
  q.ask > q.bid &&
  now - q.at <= 15_000 &&
  q.at <= now + 1000;

/** Flat: which side, if any, the quote has broken out on. A buy pays the ask, a sell receives the bid. */
export function entrySignal(
  l: TrendLevels,
  q: Quote,
): { side: TrendSide; price: number; stop: number } | null {
  if (q.ask > l.entryHigh)
    return {
      side: "long",
      price: q.ask,
      stop: q.ask - TREND_RULES.stopN * l.n,
    };
  if (q.bid < l.entryLow)
    return {
      side: "short",
      price: q.bid,
      stop: q.bid + TREND_RULES.stopN * l.n,
    };
  return null;
}

/**
 * In a position: whether the exit side of the quote has reached the stop or the exit channel.
 * The stop is fixed at entry; the channel moves with each new closed day. Without fresh levels
 * only the stop is checked, so a data gap never leaves a position unprotected.
 */
export function exitSignal(
  p: Pick<TrendPosition, "side" | "stop">,
  l: TrendLevels | null,
  q: Quote,
): { price: number; reason: "stop" | "exit-channel" } | null {
  if (p.side === "long") {
    if (q.bid <= p.stop) return { price: q.bid, reason: "stop" };
    if (l && q.bid < l.exitLow) return { price: q.bid, reason: "exit-channel" };
  } else {
    if (q.ask >= p.stop) return { price: q.ask, reason: "stop" };
    if (l && q.ask > l.exitHigh)
      return { price: q.ask, reason: "exit-channel" };
  }
  return null;
}
