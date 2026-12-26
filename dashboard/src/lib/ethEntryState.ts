import type { EthPaperAllocation } from '../api/ethPaper'

/** What can actually open a trade on one ETH frame right now, from the engine's allocation rows. */
export interface FrameEntryState {
  assigned: number
  paused: number
  /** Assigned scanners whose entries are not paused. */
  open: number
}

export function frameEntryState(rows: EthPaperAllocation[] | undefined, tf: string): FrameEntryState | null {
  if (!rows) return null
  const frame = rows.filter((row) => row.tf === tf)
  const paused = frame.filter((row) => row.paused).length
  return { assigned: frame.length, paused, open: frame.length - paused }
}

/** Short status for a frame tile: empty when every assigned scanner may enter. */
export function frameEntryNote(state: FrameEntryState | null): string {
  if (!state) return ''
  if (!state.assigned) return 'no scanners'
  if (!state.open) return 'entries paused'
  return state.paused ? `${state.paused} paused` : ''
}

/**
 * One sentence on how a frame enters. The order style is stated only for
 * frames where a scanner can still place an entry.
 */
export function frameEntryLine(
  tf: string,
  state: FrameEntryState | null,
  limit?: { frames: string[]; waitMs: number } | null,
): string {
  const style = limit?.frames.includes(tf)
    ? `resting limit, cancelled unfilled after ${Math.round(limit.waitMs / 1000)} s`
    : 'market order'
  if (!state) return `Entries on ${tf}: ${style} · scanner status loading`
  if (!state.assigned) return `No scanner is assigned to ${tf}: nothing can enter on this frame`
  if (!state.open)
    return `Entries on ${tf} are paused by the operator (all ${state.assigned} scanners). Open trades still exit.`
  return `Entries on ${tf}: ${style}${state.paused ? ` · ${state.paused} of ${state.assigned} scanners paused` : ''}`
}
