import type { FamilyCell, FamilyScanner } from '../../../shared/ethFamilies'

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
