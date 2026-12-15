import { WILLY_CONTRACTS } from '../../../shared/willyContracts.ts'
import type { WillyBoard, WillyBoardScript } from '../api/types'
import type { EthLiveCell } from '../api/ethPaper'
import { fmtRecordedPrice } from './format.ts'

/**
 * The Willy scanner board: one row per catalogued publication, joined with whatever the server has replayed
 * for the selected frame. Everything shown is script-reported; nothing here is a bot fill.
 */
export interface BoardRow {
  publication: string
  name: string
  role: string
  /** The contract's own scanner ids, in catalogue order. */
  scannerIds: readonly string[]
  /** Null until a board has loaded, or when the server's board does not list this publication. */
  script: WillyBoardScript | null
  /** Present only on an assigned Paper reader on the live ETH board. */
  live?: EthLiveCell
}

export const BOARD_SORTS = ['latest', 'name', 'side'] as const
export type BoardSort = (typeof BOARD_SORTS)[number]
export const BOARD_FILTERS = ['signal', 'long', 'short', 'setups'] as const
export type BoardFilter = (typeof BOARD_FILTERS)[number]
export const BOARD_FILTER_LABEL: Record<BoardFilter, string> = {
  signal: 'Has signal',
  long: 'Long',
  short: 'Short',
  setups: 'Trade setups only',
}

const CATALOGUE = [...WILLY_CONTRACTS].sort((a, b) => a.name.localeCompare(b.name))

/**
 * True while the server still owes this frame a replay, so the board is worth asking for again soon. A
 * refresh queued by this very response is not running yet and its rows are still `ready`: only `waiting`
 * shows it.
 */
export function boardBusy(board: WillyBoard | undefined): boolean {
  return (
    !!board &&
    (board.queue.running ||
      board.queue.waiting > 0 ||
      board.scripts.some((script) => script.state === 'pending'))
  )
}

/** Every catalogued script in name order, each with its board row when the server sent one. */
export function boardRows(board: WillyBoard | undefined): BoardRow[] {
  const byPublication = new Map((board?.scripts ?? []).map((script) => [script.publication, script]))
  return CATALOGUE.map((contract) => ({
    publication: contract.publication,
    name: contract.name,
    role: contract.role,
    scannerIds: contract.scannerIds,
    script: byPublication.get(contract.publication) ?? null,
  }))
}

export const sortOf = (value: string | null | undefined): BoardSort =>
  BOARD_SORTS.find((sort) => sort === value) ?? 'latest'

/** The quick filters named in a link, in their fixed order; anything else in the link is ignored. */
export function filtersOf(value: string | null | undefined): BoardFilter[] {
  const asked = (value ?? '').split(',')
  return BOARD_FILTERS.filter((filter) => asked.includes(filter))
}

export function toggleFilter(filters: readonly BoardFilter[], filter: BoardFilter): BoardFilter[] {
  const next = filters.includes(filter) ? filters.filter((f) => f !== filter) : [...filters, filter]
  return BOARD_FILTERS.filter((f) => next.includes(f))
}

/** Long and Short together mean either side; each alone means that side. Both imply a signal. */
export function filterBoardRows(
  rows: readonly BoardRow[],
  search: string,
  filters: readonly BoardFilter[],
): BoardRow[] {
  const needle = search.trim().toLowerCase()
  const sides = filters.filter((f) => f === 'long' || f === 'short')
  return rows.filter((row) => {
    if (needle && !`${row.name} ${row.role}`.toLowerCase().includes(needle)) return false
    const events = row.live?.decisions ?? (row.script?.latest ? [row.script.latest] : [])
    if (filters.includes('signal') && !events.length) return false
    if (sides.length && !events.some((event) => event.side && sides.includes(event.side))) return false
    if (filters.includes('setups') && row.role !== 'Trade setup') return false
    return true
  })
}

const STATE_RANK: Record<string, number> = { ready: 0, pending: 1, error: 2, unsupported: 3 }
const stateRank = (row: BoardRow) => (row.live ? 0 : row.script ? (STATE_RANK[row.script.state] ?? 4) : 4)
const latestTime = (row: BoardRow) => row.live?.decisions[0]?.at ?? row.script?.latest?.time ?? null
const byName = (a: BoardRow, b: BoardRow) => a.name.localeCompare(b.name)
/** Rows with a signal first, newest first; then rows without one by state (ready, replaying, failed, not replayed). */
const byLatest = (a: BoardRow, b: BoardRow) => {
  const at = latestTime(a),
    bt = latestTime(b)
  if (at != null && bt != null) return bt - at || byName(a, b)
  if (at != null || bt != null) return at != null ? -1 : 1
  return stateRank(a) - stateRank(b) || byName(a, b)
}
const SIDE_RANK = { long: 0, short: 1 }
const sideRank = (row: BoardRow) => {
  const side = row.live?.decisions[0]?.side ?? row.script?.latest?.side
  return side ? SIDE_RANK[side] : 2
}

export function sortBoardRows(rows: readonly BoardRow[], sort: BoardSort): BoardRow[] {
  const compare =
    sort === 'name'
      ? byName
      : sort === 'side'
        ? (a: BoardRow, b: BoardRow) => sideRank(a) - sideRank(b) || byLatest(a, b)
        : byLatest
  return [...rows].sort(compare)
}

export interface BoardCounts {
  /** Rows the server replays: everything it did not mark unsupported. */
  replayable: number
  pending: number
  errors: number
  /** Ready rows that have a latest signal. */
  withSignal: number
}

export function boardCounts(board: WillyBoard | undefined): BoardCounts {
  const scripts = board?.scripts ?? []
  return {
    replayable: scripts.filter((script) => script.state !== 'unsupported').length,
    pending: scripts.filter((script) => script.state === 'pending').length,
    errors: scripts.filter((script) => script.state === 'error').length,
    withSignal: scripts.filter((script) => script.state === 'ready' && script.latest).length,
  }
}

/** One honest line about how fresh the board is. Empty until a board has loaded. */
export function boardFreshness(board: WillyBoard | undefined): string {
  if (!board) return ''
  const { replayable, pending, errors } = boardCounts(board)
  const head = 'Replayed by the server on closed bars, refreshed at most every 5 minutes per script.'
  const scripts = `${replayable} script${replayable === 1 ? '' : 's'}`
  const progress = pending
    ? `${pending} of ${scripts} still replaying.`
    : board.queue.running || board.queue.waiting > 0
      ? `${scripts} replayed; a refresh is running.`
      : `${scripts} replayed.`
  return `${head} ${progress}${errors ? ` ${errors} failed.` : ''}`
}

/** The newest ready rows that have a latest signal, for the overview. */
export function newestSignals(board: WillyBoard | undefined, limit: number): BoardRow[] {
  return sortBoardRows(
    boardRows(board).filter((row) => row.script?.state === 'ready' && row.script.latest),
    'latest',
  ).slice(0, limit)
}

export function readerLabel(reader: 'author' | 'configured' | null | undefined): string {
  return reader === 'author'
    ? 'Author adapter'
    : reader === 'configured'
      ? 'Configured reading'
      : 'Not replayed'
}

const OUTCOME_LABEL: Record<string, string> = {
  open: 'Open',
  tp1: 'TP1',
  tp2: 'TP2',
  tp3: 'TP3',
  sl: 'SL',
  be: 'BE stop-out',
  flip: 'Flip',
  close: 'Close',
}
/** The script's own state of its latest trade, as the author reader reported it. */
export const outcomeLabel = (outcome: string | null | undefined): string =>
  outcome ? (OUTCOME_LABEL[outcome] ?? outcome) : '—'

/**
 * The scanner a row opens on the chart: the one the server replayed when it is one of the contract's own
 * scanners, otherwise the first of them with an executable source, otherwise the first.
 */
export function rowScanner(row: BoardRow, runnable: (id: string) => boolean): string {
  const replayed = row.script?.scannerId
  if (replayed && row.scannerIds.includes(replayed)) return replayed
  return row.scannerIds.find(runnable) ?? row.scannerIds[0]
}

/** A level as the script reported it; a level it did not report is a dash, never a guess. */
export const reportedLevel = (value: number | null | undefined): string =>
  value == null ? '—' : fmtRecordedPrice(value)
