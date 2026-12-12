import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WILLY_CONTRACTS } from '../../shared/willyContracts.ts'
import type { WillyBoard, WillyBoardScript } from '../src/api/types'
import {
  boardBusy,
  boardCounts,
  boardFreshness,
  boardRows,
  filterBoardRows,
  filtersOf,
  newestSignals,
  outcomeLabel,
  readerLabel,
  reportedLevel,
  rowScanner,
  sortBoardRows,
  sortOf,
  toggleFilter,
} from '../src/lib/willyBoard.ts'

const T = Date.UTC(2026, 11, 11, 10)
const contract = (name: string) => WILLY_CONTRACTS.find((c) => c.name === name)!
const script = (name: string, patch: Partial<WillyBoardScript> = {}): WillyBoardScript => {
  const c = contract(name)
  return {
    publication: c.publication,
    name: c.name,
    role: c.role,
    scannerId: c.scannerIds[0],
    reader: 'configured',
    state: 'ready',
    reason: null,
    through: T,
    bars: 500,
    entries: 0,
    latest: null,
    ...patch,
  }
}
const signal = (side: 'long' | 'short', time: number) => ({
  side,
  time,
  price: 3400,
  stop: 3390,
  targets: [3410, 3420, 3430],
  score: null,
  label: '',
  outcome: null,
})
const board = (scripts: WillyBoardScript[], queue = { running: false, waiting: 0 }): WillyBoard => ({
  symbol: 'ETHUSD',
  tf: '5m',
  at: T,
  queue,
  scripts,
})
const names = (rows: { name: string }[]) => rows.map((row) => row.name)

const sample = board([
  script('Reaction Level Matrix', { reader: 'author', entries: 4, latest: signal('short', T - 600_000) }),
  script('ICT Structure Engine', { entries: 2, latest: signal('long', T - 60_000) }),
  script('Wyckoff Range Engine', { entries: 1, latest: signal('long', T - 3_600_000) }),
  script('HTF Sweep CISD Setups'),
  script('Gold Breakout 15M Strategy', { state: 'pending', reader: 'configured', through: null, bars: 0 }),
  script('Structure-Anchored VWAP', { state: 'error', reason: 'Replay timed out', through: null }),
  script('Manual Wedge Setup', {
    state: 'unsupported',
    reader: null,
    scannerId: null,
    reason: 'Manual script',
  }),
])

test('the board lists every catalogued script in name order, with or without a server row', () => {
  const empty = boardRows(undefined)
  assert.equal(empty.length, WILLY_CONTRACTS.length)
  assert.deepEqual(
    names(empty),
    [...names(empty)].sort((a, b) => a.localeCompare(b)),
  )
  assert.ok(empty.every((row) => row.script === null))
  const rows = boardRows(sample)
  assert.equal(rows.length, WILLY_CONTRACTS.length)
  assert.equal(rows.find((row) => row.name === 'ICT Structure Engine')?.script?.entries, 2)
  // A publication the server did not send keeps its catalogue row and claims nothing.
  assert.equal(rows.filter((row) => row.script).length, 7)
})

test('the default order puts the newest signal first and rows without a signal after, by state', () => {
  const rows = sortBoardRows(
    boardRows(sample).filter((row) => row.script),
    'latest',
  )
  assert.deepEqual(names(rows), [
    'ICT Structure Engine',
    'Reaction Level Matrix',
    'Wyckoff Range Engine',
    'HTF Sweep CISD Setups',
    'Gold Breakout 15M Strategy',
    'Structure-Anchored VWAP',
    'Manual Wedge Setup',
  ])
  // Rows with no server row at all sort last, by name.
  const all = sortBoardRows(boardRows(sample), 'latest')
  assert.deepEqual(names(all.slice(0, 3)), names(rows.slice(0, 3)))
  assert.equal(all[7].script, null)
})

test('sorting by name and by side', () => {
  const some = boardRows(sample).filter((row) => row.script)
  assert.deepEqual(
    names(sortBoardRows(some, 'name')),
    names(some).sort((a, b) => a.localeCompare(b)),
  )
  assert.deepEqual(names(sortBoardRows(some, 'side')).slice(0, 4), [
    'ICT Structure Engine',
    'Wyckoff Range Engine',
    'Reaction Level Matrix',
    'HTF Sweep CISD Setups',
  ])
  // Sorting never mutates the caller's rows.
  assert.deepEqual(names(some), names(boardRows(sample).filter((row) => row.script)))
})

test('search and quick filters combine; Long with Short means either side', () => {
  const rows = boardRows(sample)
  assert.deepEqual(names(filterBoardRows(rows, ' wyckoff ', [])), ['Wyckoff Range Engine'])
  assert.equal(filterBoardRows(rows, '', ['signal']).length, 3)
  assert.deepEqual(names(filterBoardRows(rows, '', ['short'])), ['Reaction Level Matrix'])
  assert.equal(filterBoardRows(rows, '', ['long']).length, 2)
  assert.equal(filterBoardRows(rows, '', ['long', 'short']).length, 3)
  assert.deepEqual(names(filterBoardRows(rows, 'engine', ['long'])), [
    'ICT Structure Engine',
    'Wyckoff Range Engine',
  ])
  const setups = filterBoardRows(rows, '', ['setups'])
  assert.ok(setups.length > 0 && setups.every((row) => row.role === 'Trade setup'))
  assert.equal(setups.length, WILLY_CONTRACTS.filter((c) => c.role === 'Trade setup').length)
  // The role is searchable too.
  assert.ok(filterBoardRows(rows, 'signal only', []).every((row) => row.role === 'Signal only'))
  assert.deepEqual(filterBoardRows(rows, 'no such script', []), [])
})

test('link state: unknown sort and filter names are ignored and filters keep a fixed order', () => {
  assert.equal(sortOf(null), 'latest')
  assert.equal(sortOf('side'), 'side')
  assert.equal(sortOf('profit'), 'latest')
  assert.deepEqual(filtersOf('short,bogus,signal'), ['signal', 'short'])
  assert.deepEqual(filtersOf(null), [])
  assert.deepEqual(toggleFilter(['signal'], 'setups'), ['signal', 'setups'])
  assert.deepEqual(toggleFilter(['signal', 'setups'], 'signal'), ['setups'])
  assert.deepEqual(toggleFilter(['setups'], 'long'), ['long', 'setups'])
})

test('the board is busy while a row is pending or the worker runs, and says how fresh it is', () => {
  assert.equal(boardBusy(undefined), false)
  assert.equal(boardBusy(sample), true)
  const settled = board(sample.scripts.filter((s) => s.state !== 'pending'))
  assert.equal(boardBusy(settled), false)
  assert.equal(boardBusy({ ...settled, queue: { running: true, waiting: 0 } }), true)
  // A refresh queued by the poll that found the rows stale: nothing runs yet and every row is still ready.
  assert.equal(boardBusy({ ...settled, queue: { running: false, waiting: 3 } }), true)
  assert.deepEqual(boardCounts(sample), { replayable: 6, pending: 1, errors: 1, withSignal: 3 })
  assert.equal(boardFreshness(undefined), '')
  assert.equal(
    boardFreshness(sample),
    'Replayed by the server on closed bars, refreshed at most every 5 minutes per script. 1 of 6 scripts still replaying. 1 failed.',
  )
  assert.equal(
    boardFreshness({ ...settled, queue: { running: true, waiting: 2 } }),
    'Replayed by the server on closed bars, refreshed at most every 5 minutes per script. 5 scripts replayed; a refresh is running. 1 failed.',
  )
  assert.match(boardFreshness(board([script('ICT Structure Engine')])), /1 script replayed\.$/)
})

test('the overview takes the newest ready rows that have a signal', () => {
  const stale = board([
    ...sample.scripts,
    // A pending row has no result to show even if a signal were attached to it.
    script('Smart Money Engine', { state: 'pending', latest: signal('long', T) }),
  ])
  assert.deepEqual(names(newestSignals(stale, 2)), ['ICT Structure Engine', 'Reaction Level Matrix'])
  assert.equal(newestSignals(stale, 6).length, 3)
  assert.deepEqual(newestSignals(undefined, 6), [])
})

test('labels and the scanner a row opens', () => {
  assert.equal(readerLabel('author'), 'Author adapter')
  assert.equal(readerLabel('configured'), 'Configured reading')
  assert.equal(readerLabel(null), 'Not replayed')
  assert.equal(outcomeLabel('tp1'), 'TP1')
  assert.equal(outcomeLabel('be'), 'BE stop-out')
  assert.equal(outcomeLabel('open'), 'Open')
  assert.equal(outcomeLabel('trail'), 'trail')
  assert.equal(outcomeLabel(null), '—')
  const liquidity = boardRows(undefined).find((row) => row.name === 'Liquidity Trail Matrix')!
  assert.ok(liquidity.scannerIds.length > 1)
  const second = liquidity.scannerIds[1]
  // Without a replay: the first scanner with an executable source, else the contract's first.
  assert.equal(
    rowScanner(liquidity, (id) => id === second),
    second,
  )
  assert.equal(
    rowScanner(liquidity, () => false),
    liquidity.scannerIds[0],
  )
  // The scanner the server replayed wins when it is one of the contract's own.
  const replayed = { ...liquidity, script: script('Liquidity Trail Matrix', { scannerId: second }) }
  assert.equal(
    rowScanner(replayed, () => false),
    second,
  )
  const foreign = {
    ...liquidity,
    script: script('Liquidity Trail Matrix', { scannerId: 'liquidity-trail-matrix-author-native' }),
  }
  assert.equal(
    rowScanner(foreign, () => false),
    liquidity.scannerIds[0],
  )
})

test('a level the script did not report is a dash, not a word that reads as a value', () => {
  assert.equal(reportedLevel(null), '—')
  assert.equal(reportedLevel(undefined), '—')
  assert.equal(reportedLevel(3390.25), '3,390.25')
})
