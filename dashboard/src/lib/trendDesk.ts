import type { TrendPosition, TrendRow } from '../../../shared/trend.ts'

/** How far the quote is from the nearer 55-day level, and which side that level is on. */
export function trendDistance(r: TrendRow): { pct: number; side: 'long' | 'short' } | null {
  if (!r.levels || r.bid == null || r.ask == null) return null
  const up = ((r.levels.entryHigh - r.ask) / r.ask) * 100
  const down = ((r.bid - r.levels.entryLow) / r.bid) * 100
  return up <= down ? { pct: Math.max(0, up), side: 'long' } : { pct: Math.max(0, down), side: 'short' }
}

/** One word on what a coin is doing: holding, unable to enter (and why), or waiting inside its range. */
export function trendState(
  r: TrendRow,
  positions: Pick<TrendPosition, 'symbol' | 'side'>[],
): { label: string; tone: 'ok' | 'danger' | 'warn' | 'muted' } {
  const held = positions.find((p) => p.symbol === r.symbol)
  if (held)
    return { label: held.side === 'long' ? 'Long' : 'Short', tone: held.side === 'long' ? 'ok' : 'danger' }
  if (r.blocked) return { label: r.blocked, tone: 'warn' }
  return { label: 'Waiting inside the range', tone: 'muted' }
}
