import type { FamilyCell, FamilyScanner, FamilyScore } from '../../../shared/ethFamilies'

/** The last move a cell shows: a direction mark with a shape, never colour alone. */
export function moveMark(cell: FamilyCell | undefined): { text: string; tone: 'gain' | 'loss' | '' } {
  const last = cell?.last
  if (!last) return { text: '·', tone: '' }
  if (last.kind === 'exit') return { text: '■ exit', tone: '' }
  return last.side === 'long'
    ? { text: '▲ long', tone: 'gain' }
    : last.side === 'short'
      ? { text: '▼ short', tone: 'loss' }
      : { text: '● signal', tone: '' }
}

/** What happened to a scanner's last entry, in a few words. */
export function moveOutcome(cell: FamilyCell | undefined): string {
  const action = cell?.last?.action ?? ''
  if (!cell?.last) return 'No entry or exit signal in this period'
  if (cell.last.kind === 'exit') return 'Exit signal'
  if (/^opened|^pending/.test(action)) return 'Taken'
  if (action.includes('record only')) return 'Recorded, not traded'
  const cut = action.indexOf(':')
  return cut >= 0 ? 'Not taken: ' + action.slice(cut + 1).trim() : action || 'Recorded'
}

/** Totals for a tab header: scanners, those that signalled, and entry signals. */
export function familyTotals(list: FamilyScanner[] | undefined) {
  const scanners = list ?? []
  let entries = 0,
    taken = 0,
    active = 0
  for (const s of scanners) {
    let any = false
    for (const c of Object.values(s.cells)) {
      entries += c.entries
      taken += c.taken
      if (c.entries || c.exits) any = true
    }
    if (any) active++
  }
  return { scanners: scanners.length, active, entries, taken }
}

/** A scanner's score as text: its average result after costs, or why there is none to show yet. */
export function scoreText(score: FamilyScore | undefined): {
  text: string
  tone: 'gain' | 'loss' | ''
  title: string
} {
  if (!score) return { text: '–', tone: '', title: 'No entry old enough to score yet' }
  const bps = `${score.meanBps > 0 ? '+' : score.meanBps < 0 ? '−' : ''}${Math.abs(score.meanBps).toFixed(1)} bps`
  const title = `${score.n} entries · ${score.winRate.toFixed(0)}% finished above the cost`
  // Too few entries is not a reading: show the figure without a verdict colour.
  if (score.thin) return { text: `${bps} · ${score.n}`, tone: '', title: title + ' · too few to judge' }
  return { text: `${bps} · ${score.n}`, tone: score.meanBps > 0 ? 'gain' : 'loss', title }
}

/** Scanners in board order: by name, or best score first with unscored and thin samples last. */
export function orderScanners(
  list: FamilyScanner[],
  scores: Map<string, FamilyScore>,
  byScore: boolean,
): FamilyScanner[] {
  if (!byScore) return list
  const rank = (s: FamilyScanner) => {
    const x = scores.get(s.id)
    return !x ? -Infinity : x.thin ? -1e9 + x.meanBps : x.meanBps
  }
  return [...list].sort((a, b) => rank(b) - rank(a) || a.name.localeCompare(b.name))
}
