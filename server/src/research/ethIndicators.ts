import { ETH_FRAME_MS } from '../../../shared/ethFrames.ts';
import type { Bar } from '../data/candleStore.ts';
import type { IndicatorFrame, TradeIndicators } from '../../../shared/ethAgents.ts';

// Price and volume only. Never read fills, realized returns, forming bars or later corrections.
export const windows = new Map([
  ['1m', '5m'],
  ['3m', '15m'],
  ['5m', '15m'],
  ['15m', '30m'],
  ['30m', '15m'],
  ['1h', '4h'],
  ['4h', '1h'],
]);
const length = 40;
type Side = 'long' | 'short';
export type Observation = { symbol: string; tf: string; receivedAt: number; historical?: boolean; bar: Bar };
type Point = { bar: Bar; receivedAt: number; seeded: boolean };
type Series = { points: Point[]; frame?: IndicatorFrame };
const duration = (tf: string) => ETH_FRAME_MS[tf] ?? parseInt(tf, 10) * 60000;
const valid = (b: Bar, ms: number) =>
  Number.isSafeInteger(b.time) &&
  b.time > 0 &&
  b.time % ms === 0 &&
  [b.open, b.close, b.high, b.low, b.volume].every(Number.isFinite) &&
  b.volume >= 0 &&
  b.low > 0 &&
  b.high >= Math.max(b.open, b.close) &&
  b.low <= Math.min(b.open, b.close);

function average(a: number[], n: number) {
  let v = a.slice(0, n).reduce((x, y) => x + y, 0) / n;
  for (let i = n; i < a.length; i++) v += ((a[i] - v) * 2) / (n + 1);
  return v;
}
function calculate(tf: string, points: Point[]): IndicatorFrame | undefined {
  if (points.length !== length) return;
  const b = points.map((x) => x.bar);
  const closes = b.map((x) => x.close);
  const last = b.at(-1)!;
  let positive = 0,
    negative = 0,
    previousRsi = 50,
    rsi = 50;
  // Wilder RSI, seeded from 14 changes. The fixed history is identical in both processes.
  for (let i = 1; i < length; i++) {
    const delta = closes[i] - closes[i - 1];
    positive = (i <= 14 ? positive : (positive * 13) / 14) + Math.max(0, delta);
    negative = (i <= 14 ? negative : (negative * 13) / 14) + Math.max(0, -delta);
    previousRsi = rsi;
    rsi = positive + negative === 0 ? 50 : (100 * positive) / (positive + negative);
  }
  let turnover = 0,
    volume = 0;
  for (const x of b.slice(-20)) {
    turnover += ((x.high + x.low + x.close) / 3) * x.volume;
    volume += x.volume;
  }
  const reference = b.slice(-21, -1).reduce((v, x) => v + x.volume, 0) / 20;
  if (!volume || !reference || !last.volume) return;
  const f = {
    tf,
    closedAt: last.time + duration(tf),
    receivedAt: points.at(-1)!.receivedAt,
    close: last.close,
    ema8: average(closes, 8),
    ema21: average(closes, 21),
    vwap: turnover / volume,
    relativeVolume: last.volume / reference,
    rsi,
    previousRsi,
    seeded: points.some((p) => p.seeded),
  };
  if (Object.values(f).some((x) => typeof x === 'number' && !Number.isFinite(x))) return;
  return f;
}
export class IndicatorTape {
  private series = new Map<string, Series>();
  // Warm-up may only supply bars older than the first live close. Tag them for forward review.
  push(o: Observation, warm?: () => Bar[]) {
    if (o.symbol !== 'ETHUSD' || !windows.has(o.tf) || o.historical !== false || !o.bar) return false;
    const { tf, bar: b, receivedAt } = o;
    const ms = duration(tf);
    if (
      !valid(b, ms) ||
      !Number.isSafeInteger(receivedAt) ||
      receivedAt < b.time + ms ||
      receivedAt >= b.time + 2 * ms
    )
      return false;
    const s = this.series.get(tf) ?? { points: [] as Point[] };
    const prev = s.points.at(-1);
    if (prev && (b.time <= prev.bar.time || receivedAt < prev.receivedAt)) return false;
    if (prev && b.time !== prev.bar.time + ms) s.points = [];
    if (!s.points.length && warm) {
      const bars = warm()
        .filter((x) => x.time < b.time)
        .slice(1 - length);
      if (bars.every((x, i) => valid(x, ms) && x.time === b.time - (bars.length - i) * ms))
        s.points = bars.map((bar) => ({ bar: { ...bar }, receivedAt, seeded: true }));
    }
    s.points.push({ bar: { ...b }, receivedAt, seeded: false });
    if (s.points.length > length) s.points.shift();
    s.frame = calculate(tf, s.points);
    this.series.set(tf, s);
    return true;
  }
  frame(tf: string, at: number) {
    const f = this.series.get(tf)?.frame;
    const ms = duration(tf);
    if (!f || !Number.isSafeInteger(at) || f.receivedAt >= at || f.closedAt !== Math.floor(at / ms) * ms)
      return;
    return f;
  }
  setup(tf: string, side: Side, at: number): TradeIndicators | null {
    const signal = this.frame(tf, at),
      context = this.frame(windows.get(tf) ?? '', at);
    if (!signal || !context) return null;
    const bars = this.series.get(tf)!.points;
    const bar = bars.at(-1)!.bar,
      prev = bars.at(-2)!.bar;
    const sign = side === 'long' ? 1 : -1;
    const aligned = (a: number, b: number) => sign * (a - b) > 0;
    const extreme = side === 'long' ? bar.high : bar.low;
    const base = side === 'long' ? bar.low : bar.high;
    const prior = side === 'long' ? prev.high : prev.low;
    const range = bar.high - bar.low;
    const finish = range ? Math.abs(bar.close - base) / range : 0;
    const recovery =
      aligned(bar.close, bar.open) && aligned(signal.rsi, signal.previousRsi) && finish >= 0.65;
    const bias = aligned(context.ema8, context.ema21) && aligned(context.close, context.vwap);
    const momentum = sign * (signal.rsi - 50);
    const trend = aligned(signal.ema8, signal.ema21) && aligned(signal.close, signal.vwap);
    const action = (setup: TradeIndicators['setup'], reason: string) => ({ signal, context, setup, reason });
    if (!range || signal.relativeVolume < 0.8) return action('wait', 'Weak participation');
    // A reclaim within trend, or a close through the previous extreme. Avoid chasing a stretched bar.
    if (
      bias &&
      trend &&
      momentum > 0 &&
      momentum < 20 &&
      recovery &&
      (aligned(signal.ema8, base) || aligned(bar.close, prior))
    )
      return action(
        'continuation',
        aligned(bar.close, prior) ? 'Trend breakout' : 'Trend pullback recovered',
      );
    // A reversal must reverse a prior stretch, break the previous close and reject the extreme on volume.
    if (
      recovery &&
      aligned(bar.close, prev.close) &&
      sign * (signal.previousRsi - 50) <= -10 &&
      aligned(signal.vwap, bar.close) &&
      signal.relativeVolume >= 1 &&
      Math.abs(bar.open - base) >= 0.25 * range &&
      extreme !== base &&
      sign * (context.rsi - 50) > -20
    )
      return action('reversal', 'Volume-backed rejection toward VWAP');
    if (momentum >= 20) return action('wait', 'Extended momentum');
    if (!bias) return action('wait', 'Context trend unconfirmed');
    if (!trend) return action('wait', 'Local trend unconfirmed');
    return action('wait', 'No confirmed recovery or breakout');
  }
}

// Use only a complete one-minute candle that began after the fill.
// Both hypotheses require market confirmation and pass through the two-book rule.
export function exitSignal(
  side: Side,
  entryAt: number,
  entryPrice: number,
  minute: IndicatorFrame | undefined,
  price: number,
  adverse: boolean,
  opposingFlow: boolean,
) {
  if (!minute || minute.tf !== '1m' || minute.closedAt - 60000 < entryAt || !(entryPrice > 0 && price > 0))
    return;
  const s = side === 'long' ? 1 : -1;
  const fading = s * (minute.rsi - minute.previousRsi) < 0;
  if (!fading || s * (price - minute.ema8) >= 0) return;
  if (s * (price - entryPrice) > 0 && opposingFlow) return 'protect' as const;
  if (
    adverse &&
    s * (minute.close - minute.vwap) < 0 &&
    s * (minute.rsi - 50) < 0 &&
    s * (price - entryPrice) <= 0
  )
    return 'failure' as const;
}
