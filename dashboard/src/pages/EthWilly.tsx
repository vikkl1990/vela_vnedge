import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router-dom'
import { willyDirections } from '../../../shared/willyDirections'
import { willyContract, willyNativeReady } from '../../../shared/willyContracts'
import { api } from '../api/client'
import { ethLink } from '../lib/ethWorkspace'
import { useCanTrade } from '../auth/AuthGate'
import { useConfig, useEthAllocations, useScannerIndex, useWillyBoard } from '../api/queries'
import {
  BookChip,
  Callout,
  EmptyState,
  Loading,
  Pill,
  Section,
  SidePill,
  Time,
  TimeAgo,
  ToggleGroup,
  Toolbar,
} from '../components/kit'
import { LiveCells, LiveStatus } from './EthLiveBoard'
import { useEthLiveBoard } from '../api/useEthLiveBoard'
import { Skeleton } from '../components/Skeleton'
import { fmtInt } from '../lib/format'
import { ETH_SCALPING_FRAMES } from '../lib/timeframes'
import {
  BOARD_FILTER_LABEL,
  BOARD_FILTERS,
  boardFreshness,
  boardRows,
  filterBoardRows,
  filtersOf,
  outcomeLabel,
  readerLabel,
  reportedLevel,
  rowScanner,
  sortBoardRows,
  sortOf,
  toggleFilter,
  type BoardRow,
  type BoardSort,
} from '../lib/willyBoard'

const symbol = 'ETHUSD'
const initialScanner = 'liquidity-trail-matrix-atr-maker'
const SORT_OPTIONS: { value: BoardSort; label: string }[] = [
  { value: 'latest', label: 'Latest signal' },
  { value: 'name', label: 'Name' },
  { value: 'side', label: 'Side' },
]

/** What the server holds for one row: replayed through a bar, replaying, failed, or not replayed at all. */
function BoardState({ row, loading }: { row: BoardRow; loading: boolean }) {
  const script = row.script
  if (!script)
    return loading ? (
      <span role="status" aria-label="Loading the board">
        <Skeleton w={72} h={10} />
      </span>
    ) : (
      <span className="muted">—</span>
    )
  if (script.state === 'pending')
    return (
      <span className="eth-board-state" role="status">
        <Pill tone="neutral">Replaying</Pill>
        <Skeleton w={56} h={8} />
      </span>
    )
  if (script.state === 'ready')
    return (
      <span className="eth-board-state">
        <Pill tone="ok">Ready</Pill>
        <span className="muted small">
          through <Time t={script.through} mode="datetime" />
        </span>
        {script.reason && <span className="muted small">{script.reason}</span>}
      </span>
    )
  if (script.state === 'error')
    return (
      <span className="eth-board-state">
        <Pill tone="danger">Error</Pill>
        <span className="muted small">{script.reason ?? 'The replay failed.'}</span>
      </span>
    )
  // The reader pill already says the script is not replayed; this cell says why.
  return <span className="muted small">{script.reason ?? 'No replay for this script.'}</span>
}

export default function EthWilly({ tf }: { tf: string }) {
  const [params, setParams] = useSearchParams()
  // The shared scanner selector can also clear the search.
  const search = params.get('q') ?? ''
  const filters = filtersOf(params.get('show'))
  const sort = sortOf(params.get('sort'))
  const library = useScannerIndex()
  const config = useConfig()
  const ethOnly = config.data?.runtimeProfile === 'eth-scalping'
  const paperOnly = config.data?.incubator?.paperOnlyCells?.some(
    (cell) => cell.symbol === symbol && cell.tf === tf,
  )
  const pausedEntries = new Set(
    useEthAllocations()
      .data?.rows.filter((r) => r.tf === tf && r.paused)
      .map((r) => r.scannerId),
  )
  const paperReaders = new Map<string, string>()
  if (paperOnly && config.data?.execution.mode === 'paper') {
    const cfg = config.data
    for (const [id, allocation] of Object.entries(cfg.scanners)) {
      if (!allocation.enabled || allocation.hidden) continue
      const publication = willyContract(id)?.publication
      if (!publication) continue
      const assigned = allocation.pairs
        ? allocation.pairs.some((cell) => cell.symbol === symbol && cell.tf === tf)
        : allocation.symbols?.includes(symbol) && (allocation.timeframes ?? cfg.timeframes).includes(tf)
      if (assigned) paperReaders.set(publication, id)
    }
  }
  const defaultContract = willyContract(initialScanner)
  const defaultReader = ethOnly && defaultContract ? paperReaders.get(defaultContract.publication) : undefined
  const scanner = params.get('scanner') || defaultReader || initialScanner
  const board = useWillyBoard(symbol, tf, !ethOnly)
  const live = useEthLiveBoard(tf, ethOnly)
  const cohorts = useQuery({
    enabled: !ethOnly,
    queryKey: ['chart-cohorts', symbol, tf],
    queryFn: () => api.chartCohorts(symbol, tf),
    staleTime: 30_000,
  })
  const selected = willyContract(scanner)
  const allocation = selected && paperReaders.get(selected.publication)
  const entries = library.data ?? []
  const selectedEntry = entries.find((entry) => entry.id === scanner)
  const allocationName = entries.find((entry) => entry.id === allocation)?.name
  // Context and manual scripts are catalogued for reading; the server replays no signals for them.
  const passive = selected?.role === 'Context' || selected?.role === 'Manual / restricted'
  const authorReader = !!selected && !passive && willyNativeReady(scanner)
  const eligible = (cohorts.data ?? []).filter(
    (cohort) =>
      cohort.symbol === symbol && cohort.tf === tf && willyContract(cohort.sourceScannerId) === selected,
  )
  const runnable = (id: string) => entries.some((entry) => entry.id === id && entry.status === 'ok')
  const cells = new Map(live.current?.rows.map((r) => [r.scannerId, r]))
  const rows = boardRows(ethOnly ? undefined : board.data).map((row) => ({
    ...row,
    live:
      params.has('scanner') && row.publication === selected?.publication
        ? cells.get(scanner)
        : cells.get(paperReaders.get(row.publication) ?? ''),
  }))
  const matches = sortBoardRows(filterBoardRows(rows, search, filters), sort)
  const pageSize = 8
  const pages = Math.max(1, Math.ceil(matches.length / pageSize))
  const selectedIndex = params.has('scanner')
    ? matches.findIndex((r) => r.publication === selected?.publication)
    : -1
  const page = Math.min(
    pages,
    Math.max(1, Number.parseInt(params.get('page') ?? '', 10) || Math.floor(selectedIndex / pageSize) + 1),
  )
  const visible = ethOnly ? matches.slice((page - 1) * pageSize, page * pageSize) : matches
  /** Filters, sort, search and the selected script live in the link, without adding history entries. */
  const setParam = (name: string, value: string) => {
    const next = new URLSearchParams(params)
    if (name === 'scanner' || name === 'q' || name === 'show' || name === 'sort') next.delete('page')
    if (value) next.set(name, value)
    else next.delete(name)
    setParams(next, { replace: true })
  }
  const select = (id: string) => setParam('scanner', id)
  const chart = (filters: Record<string, string>) =>
    '/eth-scalping/chart?' + new URLSearchParams({ tf, family: 'willy', ...filters }).toString()
  const versions = selected
    ? [
        ...new Set<string>([
          ...selected.scannerIds,
          scanner,
          ...(allocation ? [allocation] : []),
          ...entries.filter((entry) => willyContract(entry.id) === selected).map((entry) => entry.id),
        ]),
      ]
    : []
  const freshness = boardFreshness(board.data)
  return (
    <div className="eth-willy">
      <Section
        variant="panel"
        className={ethOnly ? 'eth-board eth-board-paged' : 'eth-board'}
        title="Willy Algo scanner board"
        hint={`${matches.length} of ${rows.length} scripts · ${tf}`}
      >
        <div className="stack eth-board-body">
          {ethOnly ? (
            <>
              <LiveStatus board={live.current} />
              <Link to={ethLink('scanners', tf)}>All scanners &amp; timeframes ↗</Link>
              <p className="muted small eth-note">
                Decisions come from the assigned Paper scanners at candle close. The last fill is shown
                separately and can belong to an earlier trade.
              </p>
              {live.query.isError && (
                <Callout tone="warn" title="Live board unavailable">
                  {live.query.error.message}
                </Callout>
              )}
            </>
          ) : (
            <>
              <div>
                <p className="muted small eth-note">
                  The latest signal each script reported on {tf}. Recorded fills appear in the trade journal.
                  {paperOnly && ' New entries on this timeframe use Paper only.'}
                </p>
                <p className="muted small eth-note" role="status">
                  {freshness ||
                    (board.isError ? 'No replay results are loaded.' : 'Asking the server for its replays…')}
                </p>
              </div>
              {board.isError &&
                (board.data ? (
                  <Callout tone="warn" title="The board is stale">
                    The latest refresh failed ({board.error.message}). Showing the board loaded{' '}
                    <TimeAgo t={board.dataUpdatedAt} />.
                  </Callout>
                ) : (
                  <Callout tone="warn" title="Scanner board unavailable">
                    {board.error.message}. Scripts are listed from their contracts; no signals are shown.
                  </Callout>
                ))}
            </>
          )}
          {library.isError && (
            <Callout tone="warn" title="Scanner registry unavailable">
              Scripts are listed from their contracts; executable sources cannot be checked.
            </Callout>
          )}
          <Toolbar
            end={
              <div className="field-inline">
                <span className="chips-label">Sort</span>
                <ToggleGroup
                  options={SORT_OPTIONS}
                  value={sort}
                  ariaLabel="Sort scripts"
                  onChange={(next) => setParam('sort', next === 'latest' ? '' : next)}
                />
              </div>
            }
          >
            <label className="field-inline">
              <span className="chips-label">Find a script</span>
              <input
                className="input"
                value={search}
                onChange={(event) => {
                  setParam('q', event.target.value)
                }}
                type="search"
              />
            </label>
            <div className="chips" role="group" aria-label="Quick filters">
              {BOARD_FILTERS.map((filter) => (
                <button
                  key={filter}
                  type="button"
                  className={`chip ${filters.includes(filter) ? 'chip-on' : ''}`}
                  aria-pressed={filters.includes(filter)}
                  onClick={() => setParam('show', toggleFilter(filters, filter).join(','))}
                >
                  {BOARD_FILTER_LABEL[filter]}
                </button>
              ))}
            </div>
          </Toolbar>
          {matches.length ? (
            <div className="table-wrap eth-board-wrap">
              <table className="table eth-board-table">
                <caption className="sr-only">
                  {ethOnly
                    ? 'Willy Algo live Paper scans on '
                    : 'Willy Algo scripts with their latest script-reported signal on '}
                  {tf}
                </caption>
                <thead className="sticky">
                  <tr>
                    <th scope="col">Script</th>
                    {ethOnly ? (
                      <>
                        <th scope="col">Scan</th>
                        <th scope="col">This close</th>
                        <th scope="col">Paper decision</th>
                        <th scope="col">Last fill · 24h</th>
                      </>
                    ) : (
                      <>
                        <th scope="col">Latest signal</th>
                        <th scope="col" className="num">
                          Entry
                        </th>
                        <th scope="col" className="num">
                          Stop
                        </th>
                        <th scope="col" className="num">
                          TP1–TP3
                        </th>
                        <th scope="col">Score · outcome</th>
                        <th scope="col" className="num" title="Entry signals in the replayed bars">
                          Signals
                        </th>
                        <th scope="col">Replay</th>
                      </>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {visible.map((row) => {
                    const paperReader = paperReaders.get(row.publication)
                    const script = row.script
                    const latest = script?.latest ?? null
                    const active = !!selected && selected.publication === row.publication
                    // The selected row keeps the source version its link names.
                    const id =
                      (active && params.has('scanner') && scanner) ||
                      (ethOnly && paperReader) ||
                      (active ? scanner : rowScanner(row, runnable))
                    const preview = ethOnly && id !== paperReader
                    const replayed = script?.state === 'ready' || script?.state === 'pending'
                    return (
                      <tr
                        key={row.publication}
                        className={`clickable ${active ? 'row-active' : ''}`}
                        aria-current={active ? 'true' : undefined}
                        onClick={(event) => {
                          if (!(event.target as HTMLElement).closest('a, button')) select(id)
                        }}
                      >
                        <td className="eth-cell-wrap eth-board-script" data-label="Script">
                          <button
                            type="button"
                            className="eth-board-name"
                            aria-pressed={active}
                            onClick={() => select(id)}
                          >
                            {row.name}
                          </button>
                          <span className="eth-board-tags">
                            {preview && paperReader && <Pill tone="warn">Preview version</Pill>}
                            {!preview && paperReader && (
                              <Pill tone="accent" title={paperReader}>
                                Paper scheduled
                              </Pill>
                            )}
                            {!preview && paperReader && pausedEntries.has(paperReader) && (
                              <Pill tone="warn">Entries paused</Pill>
                            )}
                            <Pill tone="muted">{row.role}</Pill>
                            {script && (
                              <Pill
                                tone={
                                  script.reader === 'author'
                                    ? 'ok'
                                    : script.reader === 'configured'
                                      ? 'accent'
                                      : 'muted'
                                }
                                title="How the server reads this script"
                              >
                                {readerLabel(script.reader)}
                              </Pill>
                            )}
                            {ethOnly && paperReader && (
                              <Link
                                className="small"
                                to={ethLink('overview', tf, paperReader)}
                                aria-label={'Focus ' + row.name + ' on the Paper desk'}
                              >
                                Desk ↗
                              </Link>
                            )}
                            {(runnable(id) || replayed) && (
                              <Link
                                className="small"
                                to={chart({ add: id })}
                                aria-label={`Open ${row.name} on the ${tf} chart`}
                              >
                                Chart
                              </Link>
                            )}
                          </span>
                        </td>
                        {ethOnly ? (
                          <LiveCells
                            cell={preview ? undefined : row.live}
                            tf={tf}
                            assigned={!!paperReader && !preview}
                            closeAt={live.current?.closeAt}
                          />
                        ) : (
                          <>
                            <td
                              className={latest || script?.state === 'ready' ? undefined : 'eth-board-blank'}
                              data-label="Latest signal"
                            >
                              {latest ? (
                                <span className="eth-board-signal">
                                  <SidePill side={latest.side} />
                                  <span>
                                    <Time t={latest.time} mode="datetime" />{' '}
                                    <span className="muted small">
                                      · <TimeAgo t={latest.time} />
                                    </span>
                                  </span>
                                  {latest.label && <span className="muted small">{latest.label}</span>}
                                </span>
                              ) : script?.state === 'ready' ? (
                                <span className="muted small">None in the replayed bars</span>
                              ) : (
                                <span className="muted">—</span>
                              )}
                            </td>
                            <td className={`num mono ${latest ? '' : 'eth-board-blank'}`} data-label="Entry">
                              {reportedLevel(latest?.price)}
                            </td>
                            <td className={`num mono ${latest ? '' : 'eth-board-blank'}`} data-label="Stop">
                              {reportedLevel(latest?.stop)}
                            </td>
                            <td
                              className={`num mono ${latest ? '' : 'eth-board-blank'}`}
                              data-label="TP1–TP3"
                            >
                              {latest?.targets.length ? (
                                <span className="eth-board-targets">
                                  {latest.targets.slice(0, 3).map((target, i) => (
                                    <span key={i}>{reportedLevel(target)}</span>
                                  ))}
                                </span>
                              ) : (
                                '—'
                              )}
                            </td>
                            <td
                              className={latest ? undefined : 'eth-board-blank'}
                              data-label="Score · outcome"
                            >
                              {latest && (latest.score != null || script?.reader === 'author') ? (
                                <span className="eth-board-signal">
                                  {latest.score != null && (
                                    <span>
                                      Score <span className="mono">{latest.score}</span>
                                    </span>
                                  )}
                                  {script?.reader === 'author' && (
                                    <span title="The state of the script's own latest trade">
                                      {outcomeLabel(latest.outcome)}
                                    </span>
                                  )}
                                </span>
                              ) : (
                                <span className="muted">—</span>
                              )}
                            </td>
                            <td
                              className={`num mono ${script?.state === 'ready' ? '' : 'eth-board-blank'}`}
                              data-label="Signals"
                            >
                              {script?.state === 'ready' ? fmtInt(script.entries) : '—'}
                            </td>
                            <td className="eth-cell-wrap" data-label="Replay">
                              <BoardState row={row} loading={board.isPending} />
                            </td>
                          </>
                        )}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState
              title="No scripts match."
              hint={filters.length ? 'Clear a quick filter or the search.' : 'Try another search.'}
            />
          )}
          {ethOnly && pages > 1 && (
            <nav className="cluster" aria-label="Willy scanner pages">
              <button
                type="button"
                className="btn btn-sm"
                disabled={page === 1}
                onClick={() => setParam('page', String(page - 1))}
              >
                Previous
              </button>
              <span className="small muted">
                Page {page} of {pages}
              </span>
              <button
                type="button"
                className="btn btn-sm"
                disabled={page === pages}
                onClick={() => setParam('page', String(page + 1))}
              >
                Next
              </button>
            </nav>
          )}
        </div>
      </Section>
      {selected ? (
        <div className="stack eth-board-detail">
          <Section
            variant="panel"
            title={selected.name}
            hint={selected.role}
            actions={
              <Pill
                tone={passive ? 'muted' : authorReader ? 'ok' : 'neutral'}
                title="How the bot reads this script"
              >
                {passive
                  ? selected.role
                  : authorReader
                    ? 'Author adapter available'
                    : 'Configured scanner reading'}
              </Pill>
            }
          >
            <div className="stack">
              {ethOnly && allocation && (
                <ScannerEntryControl
                  key={allocation + ':' + tf}
                  scannerId={allocation}
                  scannerName={allocationName ?? allocation}
                  tf={tf}
                  chartLink={allocation !== scanner ? chart({ add: allocation }) : undefined}
                />
              )}
              <dl className="eth-facts">
                <dt>{passive ? 'Up context' : 'Long'}</dt>
                <dd>{willyDirections(selected)[0]}</dd>
                <dt>{passive ? 'Down context' : 'Short'}</dt>
                <dd>{willyDirections(selected)[1]}</dd>
                <dt>Entry</dt>
                <dd>{selected.entry}</dd>
                <dt>Exit</dt>
                <dd>{selected.exits}</dd>
                <dt>Timing</dt>
                <dd>{selected.timing}</dd>
              </dl>
              <label className="field-inline">
                <span className="chips-label">Source version</span>
                <select className="select" value={scanner} onChange={(event) => select(event.target.value)}>
                  {versions.map((id) => (
                    <option key={id} value={id}>
                      {entries.find((entry) => entry.id === id)?.name ?? id}
                    </option>
                  ))}
                </select>
              </label>
              {selectedEntry?.status === 'ok' ? (
                <div className="cluster">
                  <Link className="btn btn-primary" to={chart({ add: scanner })}>
                    Open scanner on Vela
                  </Link>
                  {!passive && (
                    <span className="cluster" role="group" aria-label="Open on a scalping frame">
                      <span className="chips-label">Open on</span>
                      {ETH_SCALPING_FRAMES.map((frame) => (
                        <Link
                          key={frame}
                          className="btn btn-sm"
                          aria-label={`Open on ${frame}`}
                          to={
                            '/eth-scalping/chart?' +
                            new URLSearchParams({ tf: frame, family: 'willy', add: scanner }).toString()
                          }
                        >
                          {frame}
                        </Link>
                      ))}
                    </span>
                  )}
                </div>
              ) : library.isPending ? (
                <div role="status" aria-label="Checking executable source">
                  <Loading rows={1} />
                </div>
              ) : (
                <Callout tone="warn">Executable source unavailable in the registry.</Callout>
              )}
              {selectedEntry?.status === 'ok' && !passive && (
                <p className="muted small eth-note">
                  {ethOnly
                    ? allocation === scanner
                      ? 'Vela shows recorded decisions and Paper fills for this reader. Indicator values can change until the candle closes.'
                      : 'This version is a chart preview. It is not assigned to Paper on this timeframe.'
                    : authorReader
                      ? 'Each frame draws the script-reported entry, stop, targets and exit. These are not bot fills.'
                      : 'Each frame marks the signals the script reported through its configured reading. These are not bot fills.'}
                </p>
              )}
            </div>
          </Section>
          {!ethOnly && (
            <Section
              variant="panel"
              title="ETHUSD shadow cohorts"
              hint={`Frozen reader cohorts on ${tf}`}
              actions={<BookChip book="shadow" />}
            >
              {cohorts.isError ? (
                <Callout tone="warn">Cohort lookup failed.</Callout>
              ) : cohorts.isPending ? (
                <Loading rows={2} />
              ) : eligible.length ? (
                <ul className="eth-list">
                  {eligible.map((cohort) => (
                    <li key={cohort.id}>
                      <Link to={chart({ cohort: cohort.id })}>
                        {cohort.label} · v{cohort.revision}
                      </Link>
                      <span className="muted small">
                        {cohort.role} · <span className="mono">{cohort.signature.slice(0, 12)}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <EmptyState title={`No frozen reader cohorts for this script on ${tf}.`} />
              )}
            </Section>
          )}
        </div>
      ) : (
        <EmptyState
          title="Choose a Willy Algo scanner to inspect."
          hint="The script in this link is not a Willy Algo contract."
        />
      )}
    </div>
  )
}

function ScannerEntryControl({
  scannerId,
  scannerName,
  tf,
  chartLink,
}: {
  scannerId: string
  scannerName: string
  tf: string
  chartLink?: string
}) {
  const canTrade = useCanTrade()
  const queryClient = useQueryClient()
  const queryKey = ['eth-scanner-entry', scannerId, tf]
  const state = useQuery({
    queryKey,
    queryFn: () => api.ethScannerEntry(scannerId, tf),
    refetchInterval: 30_000,
    retry: false,
  })
  const toggle = useMutation({
    mutationFn: (paused: boolean) => api.setEthScannerEntry(scannerId, tf, paused),
    onSuccess: (data) => queryClient.setQueryData(queryKey, data),
  })
  return (
    <div className="eth-scanner-control">
      <div className="cluster">
        <b>Paper entries · {tf}</b>
        <Pill tone={state.data?.paused ? 'warn' : 'neutral'}>
          {state.isError
            ? 'Unavailable'
            : state.data
              ? state.data.paused
                ? 'Paused'
                : 'Enabled'
              : 'Checking'}
        </Pill>
        {canTrade && state.data && (
          <button
            type="button"
            className="btn btn-sm"
            disabled={state.isError || toggle.isPending}
            onClick={() => toggle.mutate(!state.data?.paused)}
          >
            {state.data.paused ? 'Resume scanner entries' : 'Pause scanner entries'}
          </button>
        )}
      </div>
      <span className="small" title={scannerId}>
        {scannerName}
      </span>
      <span className="muted small">Open positions keep following the scanner’s exits.</span>
      <div className="cluster">
        <Link
          className="small"
          to={'/eth-scalping/decisions?' + new URLSearchParams({ tf, scanner: scannerId })}
        >
          Review Paper decisions
        </Link>
        {chartLink && (
          <Link className="small" to={chartLink}>
            Open Paper reader on Vela
          </Link>
        )}
      </div>
      {(state.isError || toggle.isError) && (
        <span role="alert" className="small loss">
          {(toggle.error ?? state.error)?.message}
        </span>
      )}
    </div>
  )
}
