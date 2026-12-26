import type { EthReadings } from '../../../shared/ethReadings.ts';

interface Bar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}
type Level = { price: number; size: number };
export interface ReadingInputs {
  at: number;
  /** Closed candles, oldest first. */
  one: Bar[];
  five: Bar[];
  quarter: Bar[];
  funding?: { ratePct: number; predictedRatePct: number | null; nextAt: number; at: number } | null;
  book?: { receivedAt: number; bids: Level[]; asks: Level[] } | null;
}

/** The newest `n` bars when they are evenly spaced and end no more than two bars before `at`; otherwise null. */
function tail(bars: Bar[], n: number, stepMs: number, at: number): Bar[] | null {
  const t = bars.slice(-n);
  if (t.length !== n || at - (t[n - 1].time + stepMs) > 2 * stepMs) return null;
  for (let i = 1; i < n; i++) if (t[i].time - t[i - 1].time !== stepMs) return null;
  return t;
}
const sum = (bars: Bar[]) => bars.reduce((a, b) => a + b.volume, 0);
function natr(bars: Bar[] | null): number | null {
  if (!bars) return null;
  let total = 0;
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i],
      prev = bars[i - 1].close;
    total += Math.max(b.high - b.low, Math.abs(b.high - prev), Math.abs(b.low - prev));
  }
  const last = bars[bars.length - 1].close;
  return last > 0 ? (total / (bars.length - 1) / last) * 100 : null;
}

/**
 * Market readings for the ETH desk from the engine's own candles. A reading
 * whose window is missing a bar or has gone stale is null, never estimated.
 */
export function ethReadings(input: ReadingInputs): EthReadings {
  const { at, one, five, quarter } = input;
  const M = 60_000;
  const latest = tail(one, 1, M, at)?.[0] ?? null;
  const price = latest?.close ?? null;
  const range = (n: number) => {
    const t = tail(one, n, M, at);
    return t && price
      ? ((Math.max(...t.map((b) => b.high)) - Math.min(...t.map((b) => b.low))) / price) * 100
      : null;
  };
  const long = tail(one, 195, M, at);
  const now15 = long ? sum(long.slice(-15)) : (tail(one, 15, M, at) && sum(one.slice(-15))) || null;
  const base15 = long ? sum(long.slice(0, 15)) : null;
  const day = tail(quarter, 96, 15 * M, at);
  const levels = input.book;
  const bid = levels?.bids[0]?.price,
    ask = levels?.asks[0]?.price;
  const mid = bid && ask && bid < ask ? (bid + ask) / 2 : null;
  const biggest = (rows: Level[]) => {
    const top = rows.reduce((a, b) => (b.size > a.size ? b : a));
    return { price: top.price, size: top.size, distancePct: (Math.abs(top.price - mid!) / mid!) * 100 };
  };
  return {
    at,
    closedAt: latest ? latest.time + M : null,
    price,
    rangePct: { m5: range(5), m15: range(15), h1: range(60), h3: range(180) },
    volume15m: now15,
    volumeGrowthPct: now15 != null && base15 ? (now15 / base15 - 1) * 100 : null,
    natrPct: { m1: natr(tail(one, 31, M, at)), m5: natr(tail(five, 15, 5 * M, at)) },
    day:
      day && price
        ? {
            toHighPct: Math.max(0, ((Math.max(...day.map((b) => b.high)) - price) / price) * 100),
            toLowPct: Math.max(0, ((price - Math.min(...day.map((b) => b.low))) / price) * 100),
            changePct: (price / day[0].open - 1) * 100,
          }
        : null,
    funding: input.funding
      ? {
          ratePct: input.funding.ratePct,
          predictedRatePct: input.funding.predictedRatePct,
          nextAt: input.funding.nextAt,
          at: input.funding.at,
        }
      : null,
    book:
      levels && mid && at - levels.receivedAt <= 15_000
        ? {
            at: levels.receivedAt,
            spreadBps: ((ask! - bid!) / mid) * 10_000,
            bid: biggest(levels.bids),
            ask: biggest(levels.asks),
          }
        : null,
  };
}
