import { willyContract } from '../../../shared/willyContracts.ts'

/** Multi-overlay charts have no single execution context. */
export function focusId(params: URLSearchParams) {
  const id = (params.get('add') ?? params.get('scanner') ?? params.get('decisionScanner'))?.trim()
  return id && !id.includes(',') ? id : undefined
}

export function dailyJournalLink({ date, tf, scanner }: { date: string; tf?: string; scanner?: string }) {
  const q = new URLSearchParams({
    book: 'paper',
    status: 'closed',
    dateBy: 'exit',
    period: 'custom',
    start: date,
    end: date,
  })
  if (tf) q.set('tf', tf)
  if (scanner) q.set('scanner', scanner)
  return '/eth-scalping/journal?' + q
}

export function ethLink(view: string, tf: string, scanner?: string, date?: string | null) {
  const q = new URLSearchParams({ tf })
  if (scanner && view === 'chart') {
    if (willyContract(scanner)) q.set('family', 'willy')
    q.set('add', scanner)
  } else if (scanner) q.set('scanner', scanner)
  if (scanner && (view === 'fills' || view === 'performance')) q.set('frames', 'selected')
  if (date && ['decisions', 'fills', 'performance'].includes(view)) q.set('date', date)
  return '/eth-scalping' + (view === 'overview' ? '' : '/' + view) + '?' + q
}

/** Anchor a snapshot to its server close and its original request time.
 * A slow response cannot buy the previous candle an extra interval. */
export function liveSnapshot(
  board: import('../api/ethPaper').EthLiveBoard,
  tf: string,
  interval: number,
  startedAt: number,
) {
  const { at, closeAt, rows } = board
  if (
    board.tf !== tf ||
    !Number.isSafeInteger(at) ||
    Math.floor(at / interval) * interval !== closeAt ||
    !Array.isArray(rows)
  )
    throw Error('Invalid scanner window')
  const validUntil = startedAt + Math.min(25000, closeAt + interval - at)
  const seen = new Set<string>()
  const scoped = rows.map((row) => {
    if (!row.scannerId || seen.has(row.scannerId)) throw Error('Ambiguous scanner identity')
    seen.add(row.scannerId)
    const fill = row.lastFill
    const source =
      row.source === 'live' &&
      !(row.completedAt != null && row.completedAt >= closeAt && row.completedAt <= at)
        ? null
        : row.source
    return {
      ...row,
      source,
      decisions:
        source === 'live'
          ? row.decisions.filter(
              (d) =>
                d.symbol === 'ETHUSD' &&
                d.scannerId === row.scannerId &&
                d.tf === tf &&
                d.barTime === closeAt - interval &&
                d.at >= closeAt &&
                d.at <= at,
            )
          : [],
      contexts:
        source === 'live'
          ? (row.contexts ?? []).filter(
              (s) =>
                s.kind === 'info' &&
                s.symbol === 'ETHUSD' &&
                s.scannerId === row.scannerId &&
                s.tf === tf &&
                s.barTime === closeAt - interval &&
                s.at >= closeAt &&
                s.at <= at,
            )
          : [],
      lastFill:
        fill &&
        fill.scannerId === row.scannerId &&
        fill.at >= at - 86400000 &&
        fill.at <= at &&
        Number.isFinite(fill.price) &&
        fill.price > 0 &&
        Number.isFinite(fill.qty) &&
        fill.qty > 0
          ? fill
          : null,
    }
  })
  return { ...board, rows: scoped, validUntil }
}
