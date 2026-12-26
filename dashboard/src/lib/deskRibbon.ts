import { fmtPct } from './format.ts'

type Period = { pnlPct: number; limitPct: number; tripped: boolean }

/**
 * How much of a loss limit is used: "7.0% of 30%". A period in profit uses none of it.
 * `warn` from two thirds of the limit, the same point the drawdown lock turns red.
 */
export function lossUse(period: Period | null | undefined): { text: string; warn: boolean } | null {
  if (!period || !Number.isFinite(period.pnlPct) || !(period.limitPct > 0)) return null
  if (period.tripped) return { text: 'Limit reached', warn: true }
  const used = Math.max(0, -period.pnlPct)
  return {
    text: `${fmtPct(used)} of ${fmtPct(period.limitPct, 0)}`,
    warn: used >= (2 * period.limitPct) / 3,
  }
}

/**
 * How far the account is below the highest value it ever reached. This is not the drawdown lock,
 * whose high restarts when the lock is armed or unlocked.
 */
export function belowHigh(equity: number | null | undefined, peak: number | null | undefined): number | null {
  if (!Number.isFinite(equity) || !Number.isFinite(peak) || !(peak! > 0)) return null
  return Math.max(0, ((peak! - equity!) / peak!) * 100)
}
