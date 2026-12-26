/**
 * Delta Exchange's published trade tape (app → Trade History → monthly or daily CSV):
 *
 *   product_symbol,price,size,timestamp,buyer_role
 *   ETHUSD,1665.20000000,1,2026-12-01 00:00:05.517014,taker
 *
 * `buyer_role=taker` is a buy that lifted the ask; `maker` is a sell that hit the bid. Timestamps are
 * UTC to the microsecond. Research only: this is every print on the venue, never the account's own
 * fills, and it carries no order book, so every fill model built on it is stated where it is used.
 */
import fs from 'node:fs';
import readline from 'node:readline';
import type { Bar } from '../data/candleStore.ts';

export interface Tape {
  n: number;
  /** Milliseconds since epoch, ascending. */
  at: Float64Array;
  price: Float64Array;
  size: Float64Array;
  /** 1 when the aggressor bought (the print is at the ask), 0 when the aggressor sold. */
  buy: Uint8Array;
}

/** "2026-12-01 00:00:05.517014" (UTC) to epoch milliseconds, keeping the sub-millisecond fraction. */
export function parseTapeTime(s: string): number {
  if (s.length < 19) return NaN;
  const ms = Date.parse(s.slice(0, 10) + 'T' + s.slice(11, 19) + 'Z');
  const frac = s.length > 20 ? Number('0.' + s.slice(20)) : 0;
  return ms + frac * 1000;
}

export function tapeOf(rows: Array<{ at: number; price: number; size: number; buy: boolean }>): Tape {
  const sorted = [...rows].sort((a, b) => a.at - b.at);
  return {
    n: sorted.length,
    at: Float64Array.from(sorted, (r) => r.at),
    price: Float64Array.from(sorted, (r) => r.price),
    size: Float64Array.from(sorted, (r) => r.size),
    buy: Uint8Array.from(sorted, (r) => (r.buy ? 1 : 0)),
  };
}

/** Read one or more CSV files for one market. Rows that do not parse are counted, never guessed. */
export async function loadTape(files: string[], symbol: string): Promise<Tape & { rejected: number }> {
  let cap = 1 << 20,
    n = 0,
    rejected = 0,
    ordered = true;
  let at = new Float64Array(cap),
    price = new Float64Array(cap),
    size = new Float64Array(cap),
    buy = new Uint8Array(cap);
  for (const file of files) {
    const lines = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
    for await (const line of lines) {
      const c = line.split(',');
      if (c[0] !== symbol) {
        if (c[0] !== 'product_symbol' && line) rejected++;
        continue;
      }
      const t = parseTapeTime(c[3] ?? ''),
        p = Number(c[1]),
        q = Number(c[2]);
      if (!Number.isFinite(t) || !(p > 0) || !(q > 0) || (c[4] !== 'taker' && c[4] !== 'maker')) {
        rejected++;
        continue;
      }
      if (n === cap) {
        cap *= 2;
        const grow = <T extends Float64Array | Uint8Array>(a: T): T => {
          const b = new (a.constructor as new (n: number) => T)(cap);
          b.set(a);
          return b;
        };
        at = grow(at);
        price = grow(price);
        size = grow(size);
        buy = grow(buy);
      }
      if (n && t < at[n - 1]) ordered = false;
      at[n] = t;
      price[n] = p;
      size[n] = q;
      buy[n] = c[4] === 'taker' ? 1 : 0;
      n++;
    }
  }
  let tape: Tape = {
    n,
    at: at.subarray(0, n),
    price: price.subarray(0, n),
    size: size.subarray(0, n),
    buy: buy.subarray(0, n),
  };
  if (!ordered) {
    const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => tape.at[a] - tape.at[b] || a - b);
    tape = {
      n,
      at: Float64Array.from(order, (i) => tape.at[i]),
      price: Float64Array.from(order, (i) => tape.price[i]),
      size: Float64Array.from(order, (i) => tape.size[i]),
      buy: Uint8Array.from(order, (i) => tape.buy[i]),
    };
  }
  return { ...tape, rejected };
}

/** First index whose time is at or after `at`. */
export function lowerBound(t: Tape, at: number): number {
  let lo = 0,
    hi = t.n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (t.at[mid] < at) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Candles from prints, bucketed on epoch boundaries as the exchange does. A bucket with no print gets
 * no candle: nothing traded, so there is no open, high, low or close to report.
 */
export function tapeBars(t: Tape, tfMs: number, from = -Infinity, to = Infinity): Bar[] {
  const out: Bar[] = [];
  let bar: Bar | undefined;
  for (let i = lowerBound(t, from); i < t.n && t.at[i] < to; i++) {
    const time = Math.floor(t.at[i] / tfMs) * tfMs,
      p = t.price[i];
    if (!bar || bar.time !== time) {
      bar = { time, open: p, high: p, low: p, close: p, volume: 0 };
      out.push(bar);
    }
    if (p > bar.high) bar.high = p;
    if (p < bar.low) bar.low = p;
    bar.close = p;
    bar.volume += t.size[i];
  }
  return out;
}

export interface TapeFill {
  i: number;
  at: number;
  price: number;
}

/**
 * A market order sent at `at`: the first later print on our side of the book. A buy pays what the next
 * aggressive buyer paid (the ask at that moment), a sell receives what the next aggressive seller got.
 * One print's price for the whole order is right for sizes the top of book absorbs and optimistic above that.
 */
export function takerFill(t: Tape, at: number, side: 'buy' | 'sell', withinMs: number): TapeFill | null {
  const want = side === 'buy' ? 1 : 0;
  for (let i = lowerBound(t, at); i < t.n && t.at[i] <= at + withinMs; i++)
    if (t.buy[i] === want) return { i, at: t.at[i], price: t.price[i] };
  return null;
}

/**
 * A post-only limit resting from `at`. The limit is the passive touch as the tape last showed it: for a
 * buy, the price of the most recent aggressive sell, pulled one tick below the last aggressive buy if the
 * two had crossed. It fills only when a later aggressive order on the other side trades THROUGH it, which
 * means everything queued at our price was consumed; a print at our price alone proves nothing about our
 * place in the queue. No fill inside `waitMs` is a missed trade.
 */
export function makerFill(
  t: Tape,
  at: number,
  side: 'buy' | 'sell',
  waitMs: number,
  tick: number,
): { limit: number; fill: TapeFill | null } | null {
  const start = lowerBound(t, at);
  let passive: number | undefined, aggressive: number | undefined;
  for (
    let i = start - 1;
    i >= 0 && at - t.at[i] <= 60_000 && (passive === undefined || aggressive === undefined);
    i--
  ) {
    const hitsOurSide = side === 'buy' ? t.buy[i] === 0 : t.buy[i] === 1;
    if (hitsOurSide) passive ??= t.price[i];
    else aggressive ??= t.price[i];
  }
  if (passive === undefined) return null;
  let limit = passive;
  if (aggressive !== undefined) {
    if (side === 'buy' && limit >= aggressive) limit = aggressive - tick;
    if (side === 'sell' && limit <= aggressive) limit = aggressive + tick;
  }
  for (let i = start; i < t.n && t.at[i] <= at + waitMs; i++) {
    const through =
      side === 'buy' ? t.buy[i] === 0 && t.price[i] < limit : t.buy[i] === 1 && t.price[i] > limit;
    if (through) return { limit, fill: { i, at: t.at[i], price: limit } };
  }
  return { limit, fill: null };
}

/**
 * The price path between two times as bars of `stepMs`, one per interval that traded. At one second the
 * order of a stop and a target inside a candle is known instead of assumed.
 */
export function* pathBars(
  t: Tape,
  from: number,
  to: number,
  stepMs = 1000,
): Generator<{ time: number; high: number; low: number; close: number; end: number }> {
  let i = lowerBound(t, from);
  while (i < t.n && t.at[i] < to) {
    const time = Math.floor(t.at[i] / stepMs) * stepMs;
    let high = t.price[i],
      low = high,
      close = high;
    for (; i < t.n && t.at[i] < to && t.at[i] < time + stepMs; i++) {
      const p = t.price[i];
      if (p > high) high = p;
      if (p < low) low = p;
      close = p;
    }
    yield { time, high, low, close, end: Math.min(time + stepMs, to) };
  }
}
