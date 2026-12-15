import type { Candle } from '../api/types'

export function validCandle(bar: Candle): boolean {
  return (
    !!bar &&
    Number.isSafeInteger(bar.time) &&
    bar.time >= 0 &&
    [bar.open, bar.high, bar.low, bar.close, bar.volume].every(Number.isFinite) &&
    bar.volume >= 0 &&
    bar.low > 0 &&
    bar.low <= Math.min(bar.open, bar.close) &&
    bar.high >= Math.max(bar.open, bar.close)
  )
}

/** The last valid correction wins. Never synthesize a candle to cover a gap. */
export function normalizeCandles(rows: readonly Candle[]): Candle[] {
  const byTime = new Map<number, Candle>()
  if (Array.isArray(rows)) for (const bar of rows) if (validCandle(bar)) byTime.set(bar.time, bar)
  return [...byTime.values()].sort((a, b) => a.time - b.time)
}

/** ETH intraday buckets use UTC open times. A forming trade is never a confirmed close. */
export function inspectWindow(rows: readonly Candle[], interval: number, closeAt: number) {
  const normalized = normalizeCandles(rows)
  const bars = normalized.filter((b) => b.time % interval === 0 && b.time <= closeAt)
  const closed = bars.filter((b) => b.time < closeAt)
  const last = closed.at(-1)
  const gap = closed.some((bar, i) => i > 0 && bar.time - closed[i - 1].time !== interval)
  const issue =
    last?.time !== closeAt - interval
      ? 'Missing latest close'
      : bars.length !== normalized.length || rows.some((b) => !validCandle(b))
        ? 'Invalid bars excluded'
        : gap
          ? 'Gap in recent bars'
          : null
  return { bars, last, issue }
}
