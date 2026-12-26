import type { SelectorNote } from '../../../shared/ethSelector.ts'

const r = (v: number) => (v < 0 ? '−' : '') + Math.abs(v).toFixed(1) + 'R'

/** "2.6R" for the reward to the first target after costs; a dash when the signal published no stop or target. */
export function rewardLabel(note: SelectorNote | undefined): string {
  return note?.reward == null ? '–' : r(note.reward)
}

/**
 * What a refused signal went on to do, in words. Empty for a signal the desk took (it has a real
 * result) and for one still being followed.
 */
export function skippedLabel(note: SelectorNote | undefined, taken: boolean): string {
  if (taken || !note?.outcome) return ''
  switch (note.outcome) {
    case 'target':
      // Reaching the target is not a win when the target is closer than the fees: always say the result.
      return `Not taken · reached its first target (${note.outcomeR == null ? '–' : r(note.outcomeR)} after fees)`
    case 'stop':
      return 'Not taken · hit its stop (−1.0R)'
    case 'expired':
      return `Not taken · neither level in 4 h (${note.outcomeR == null ? '–' : r(note.outcomeR)})`
    default:
      return 'Not taken · outcome unknown'
  }
}
