/** Decision 381: what the chart looked like when a scanner signalled. Mirrors the server's record. */
export interface SignalContext {
  stopBps: number | null
  feeShare: number | null
  volBps: number | null
  moveBps: number | null
}

/** One-minute moves under this many basis points over the last hour read as a quiet hour. */
export const QUIET_BPS = 4.9
/** At or over this, an active hour. Both come from thirds of the recorded entries (December 2026). */
export const ACTIVE_BPS = 7.2
/** A last-hour move smaller than this has no direction worth naming. */
const FLAT_BPS = 5

/** "stop 14 bps · fees 84% of risk · quiet hour · against the hour". Empty when nothing was recorded. */
export function contextNote(c: SignalContext | undefined, side: string | null | undefined): string {
  if (!c) return ''
  const parts: string[] = []
  if (c.stopBps != null)
    parts.push(`stop ${c.stopBps < 10 ? c.stopBps.toFixed(1) : Math.round(c.stopBps)} bps`)
  if (c.feeShare != null) parts.push(`fees ${Math.round(c.feeShare * 100)}% of risk`)
  if (c.volBps != null)
    parts.push(c.volBps < QUIET_BPS ? 'quiet hour' : c.volBps >= ACTIVE_BPS ? 'active hour' : 'ordinary hour')
  if (c.moveBps != null && (side === 'long' || side === 'short'))
    parts.push(
      Math.abs(c.moveBps) < FLAT_BPS
        ? 'flat hour'
        : c.moveBps > 0 === (side === 'long')
          ? 'with the hour'
          : 'against the hour',
    )
  return parts.join(' · ')
}

/** Fees at or above half the risk: the trade needs more than a 1.5R move just to break even on a 1R target. */
export const costly = (c: SignalContext | undefined) => c?.feeShare != null && c.feeShare >= 0.5
