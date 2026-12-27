import {
  FUNNEL_LABEL,
  FUNNEL_STAGES,
  type FunnelReport,
  type FunnelStage,
} from '../../../shared/ethFunnel.ts'

export interface FunnelStep {
  label: string
  signals: number
  /** Share of everything collected, 0 to 1: the bar's width. */
  share: number
}
const pct = (n: number, of: number) => (of > 0 ? n / of : 0)

/** The three steps of the funnel: collected, eligible to trade, opened. */
export function funnelSteps(r: FunnelReport): FunnelStep[] {
  return [
    { label: 'Collected', signals: r.collected, share: r.collected > 0 ? 1 : 0 },
    { label: 'Eligible to trade', signals: r.eligible, share: pct(r.eligible, r.collected) },
    { label: 'Opened', signals: r.stages.opened, share: pct(r.stages.opened, r.collected) },
  ]
}

/** Where the eligible signals stopped, largest first; stages with nothing are left out. */
export function stoppedAt(
  r: FunnelReport,
): Array<{ stage: FunnelStage; label: string; signals: number; share: number }> {
  return FUNNEL_STAGES.filter((s) => s !== 'record-only' && s !== 'opened' && r.stages[s] > 0)
    .map((stage) => ({
      stage,
      label: FUNNEL_LABEL[stage],
      signals: r.stages[stage],
      share: pct(r.stages[stage], r.eligible),
    }))
    .sort((a, b) => b.signals - a.signals)
}

/** "1 in 14" for how many eligible signals became a trade; a dash when none did. */
export function takeRate(r: FunnelReport): string {
  if (!r.stages.opened || !r.eligible) return '–'
  return `1 in ${Math.round(r.eligible / r.stages.opened)}`
}

/** How the desk's resting entry is set, in words. */
export function sniperNote(
  limit: { frames: string[]; waitMs: number } | undefined,
  frames: readonly string[],
): string {
  if (!limit?.frames.length) return 'Resting entries are off: every entry is a market order.'
  const all = frames.every((f) => limit.frames.includes(f))
  return `Resting entries are on for ${all ? 'every timeframe' : limit.frames.join(', ')}: a limit one tick inside the quote, dropped if not filled in ${Math.round(limit.waitMs / 1000)} s.`
}
