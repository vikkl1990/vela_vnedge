import { useQuery } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router-dom'
import { api, ApiError } from '../api/client'
import { useWillyBoard } from '../api/queries'
import type { JournalRow } from '../api/journal'
import { scriptOutcome, supersededTrades } from '../chart/scriptLifecycle'
import {
  BookChip,
  Callout,
  EmptyState,
  ExitReasonPill,
  Loading,
  Pill,
  Pnl,
  QueryState,
  Section,
  SidePill,
  Stat,
  StatGrid,
  Time,
  TimeAgo,
} from '../components/kit'
import {
  authorWillyRows,
  lifecycleRefetchMs,
  lifecycleScript,
  LIFECYCLE_SCRIPTS,
  needsCohorts,
  planPlacement,
  planScriptName,
  planStats,
} from '../lib/ethPlans'
import { fmtInt, fmtPct, fmtPnl, fmtRecordedPrice, isNum } from '../lib/format'
import { boardCounts, newestSignals, reportedLevel, rowScanner } from '../lib/willyBoard'

const symbol = 'ETHUSD'
const WEEK_MS = 7 * 86_400_000
/** The journal serves at most 200 rows a page; three pages bound what one refresh may ask for. */
const PAGE = 200
const MAX_PAGES = 3
/** Rows drawn in each table; the tiles count every loaded row. */
const SHOWN = 12
const TRADES_SHOWN = 8
const SIGNALS_SHOWN = 6
const sideOf = (side: string | null) => (side === 'long' || side === 'short' ? side : null)

interface PlanTrades {
  rows: JournalRow[]
  /** False when the journal holds more matching rows than were loaded. */
  complete: boolean
}

/** Every research-plan trade on the Shadow book for this frame; the journal cannot filter by plan family. */
async function planTrades(tf: string, status: 'closed' | 'open'): Promise<PlanTrades> {
  const rows = new Map<number, JournalRow>()
  const from = Date.now() - WEEK_MS
  let total = 0
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await api.journal({
      symbol,
      tf,
      book: 'shadow',
      status,
      scope: 'plans',
      history: 'current',
      dateBy: 'exit',
      ...(status === 'closed' ? { from } : {}),
      sort: 'newest',
      limit: PAGE,
      offset: page * PAGE,
    })
    total = data.total
    for (const row of data.rows) rows.set(row.id, row)
    if (data.rows.length < PAGE || (page + 1) * PAGE >= total) break
  }
  return { rows: [...rows.values()], complete: rows.size >= total }
}

function usePlanTrades(tf: string, status: 'closed' | 'open') {
  return useQuery({
    queryKey: ['eth-scalping', 'plan-journal', tf, status],
    queryFn: () => planTrades(tf, status),
    refetchInterval: 30_000,
  })
}

export function EthShadowPlans({ tf }: { tf: string }) {
  const closed = usePlanTrades(tf, 'closed'),
    open = usePlanTrades(tf, 'open')
  const loaded = [...(closed.data?.rows ?? []), ...(open.data?.rows ?? [])]
  const unplaced = needsCohorts(loaded, symbol, tf)
  // Only asked for when a plan row does not name its script; the Willy view shares this cache.
  const cohorts = useQuery({
    queryKey: ['chart-cohorts', symbol, tf],
    queryFn: () => api.chartCohorts(symbol, tf),
    staleTime: 30_000,
    enabled: unplaced,
  })
  const placement = planPlacement(unplaced, cohorts.data !== undefined, cohorts.isError)
  const waiting = placement === 'waiting',
    partial = placement === 'partial'
  // Until the plan list arrives, rows that do not name their script cannot be placed: nothing is counted yet.
  const pick = (data: PlanTrades | undefined) =>
    data && !waiting
      ? { ...data, rows: authorWillyRows(data.rows, symbol, tf, cohorts.data ?? []) }
      : undefined
  const closedPlans = pick(closed.data),
    openPlans = pick(open.data)
  const stats = closedPlans && planStats(closedPlans.rows)
  // A window that did not load or place in full is labelled by what is counted, never as a seven-day total.
  const span =
    !closedPlans || (closedPlans.complete && !partial)
      ? '7d'
      : closedPlans.complete
        ? `${fmtInt(closedPlans.rows.length)} placed`
        : `latest ${fmtInt(closedPlans.rows.length)}`
  const book = `Shadow plans · ${tf}`
  const closedSub =
    closedPlans && !closedPlans.complete
      ? `${book} · 7 days not fully loaded`
      : partial
        ? `${book} · some plan trades not placed`
        : book
  const pendingSub = stats?.pending ? `${book} · ${stats.pending} not final` : closedSub
  const chart = (row: JournalRow) =>
    '/eth-scalping/chart?' + new URLSearchParams({ tf, family: 'willy', cohort: row.scannerId }).toString()
  const name = (row: JournalRow) => planScriptName(row, cohorts.data ?? [])
  return (
    <Section
      className="eth-plans"
      title="Script-following shadow plans"
      hint="Experimental research on the Shadow book. Not paper fills."
      actions={<BookChip book="shadow" />}
    >
      {partial && (
        <Callout tone="warn" title="Some plan trades are not shown">
          The plan list did not load, so trades that do not name their script could not be placed.
        </Callout>
      )}
      <StatGrid min={160}>
        <Stat
          label={`Net after fees · ${span}`}
          value={stats ? fmtPnl(stats.net) : '—'}
          tone={stats && isNum(stats.net) && stats.net !== 0 ? (stats.net > 0 ? 'gain' : 'loss') : undefined}
          sub={pendingSub}
        />
        <Stat label={`Closed trades · ${span}`} value={stats ? fmtInt(stats.closed) : '—'} sub={closedSub} />
        <Stat label={`Win rate · ${span}`} value={stats ? fmtPct(stats.winRate) : '—'} sub={pendingSub} />
        <Stat
          label="Open plan positions"
          value={
            openPlans ? fmtInt(openPlans.rows.length) + (openPlans.complete && !partial ? '' : '+') : '—'
          }
          sub={
            openPlans && !openPlans.complete
              ? `${book} · not fully loaded`
              : partial
                ? `${book} · some plan positions not placed`
                : book
          }
        />
      </StatGrid>
      <div className="grid-2">
        <Section variant="panel" pad={false} title="Open plan positions" hint={`Shadow book · ${tf}`}>
          <QueryState
            isLoading={open.isLoading || waiting}
            isError={open.isError}
            error={open.error}
            data={openPlans}
            skeleton="table"
            skeletonRows={2}
            skeletonCols={5}
            onRetry={() => open.refetch()}
          >
            {(data) =>
              data.rows.length ? (
                <>
                  <div className="table-wrap">
                    <table className="table">
                      <caption className="sr-only">Open ETHUSD shadow plan positions on {tf}</caption>
                      <thead>
                        <tr>
                          <th>Script</th>
                          <th>Side</th>
                          <th>Opened</th>
                          <th className="num">Entry</th>
                          <th className="num">Stop</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.rows.slice(0, SHOWN).map((r) => (
                          <tr key={r.id}>
                            <td className="eth-cell-wrap">
                              <Link to={chart(r)} title={r.scannerName}>
                                {name(r)}
                              </Link>
                            </td>
                            <td>
                              <SidePill side={sideOf(r.side)} />
                            </td>
                            <td>
                              <Time t={r.entryAt} mode="datetime" />
                            </td>
                            <td className="num mono">{fmtRecordedPrice(r.entryPrice)}</td>
                            <td className="num mono">{fmtRecordedPrice(r.sl)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {data.rows.length > SHOWN && (
                    <p className="muted small eth-note panel-body">
                      Latest {SHOWN} of {fmtInt(data.rows.length)} open plan positions.
                    </p>
                  )}
                </>
              ) : (
                <EmptyState
                  title={
                    partial ? `No open plan positions placed on ${tf}.` : `No open plan positions on ${tf}.`
                  }
                />
              )
            }
          </QueryState>
        </Section>
        <Section
          variant="panel"
          pad={false}
          title="Closed plan trades"
          hint={`Shadow book · ${tf} · last 7 days · latest ${SHOWN}`}
        >
          <QueryState
            isLoading={closed.isLoading || waiting}
            isError={closed.isError}
            error={closed.error}
            data={closedPlans}
            skeleton="table"
            skeletonRows={3}
            skeletonCols={5}
            onRetry={() => closed.refetch()}
          >
            {(data) =>
              data.rows.length ? (
                <div className="table-wrap">
                  <table className="table">
                    <caption className="sr-only">
                      ETHUSD shadow plan trades closed on {tf} in the last 7 days
                    </caption>
                    <thead>
                      <tr>
                        <th>Script</th>
                        <th className="num">Net after fees</th>
                        <th>Side</th>
                        <th>Exit reason</th>
                        <th>Closed</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.rows.slice(0, SHOWN).map((r) => (
                        <tr key={r.id}>
                          <td className="eth-cell-wrap">
                            <Link to={chart(r)} title={r.scannerName}>
                              {name(r)}
                            </Link>
                          </td>
                          <td className="num mono">
                            {r.accountingPending ? <Pill tone="warn">Pending</Pill> : <Pnl value={r.net} />}
                          </td>
                          <td>
                            <SidePill side={sideOf(r.side)} />
                          </td>
                          <td>
                            <ExitReasonPill reason={r.exitReason} />
                          </td>
                          <td>
                            <Time t={r.exitAt} mode="datetime" />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <EmptyState
                  title={
                    !data.complete
                      ? `No closed plan trades on ${tf} in the rows loaded.`
                      : partial
                        ? `No closed plan trades placed on ${tf}.`
                        : `No closed plan trades on ${tf} yet.`
                  }
                  hint={
                    !data.complete
                      ? 'The 7-day window did not load in full.'
                      : partial
                        ? 'Some plan trades could not be placed.'
                        : 'Covers the last 7 days.'
                  }
                />
              )
            }
          </QueryState>
        </Section>
      </div>
    </Section>
  )
}

/** The newest signals the Willy scripts reported on this frame, from the same board the Willy view shows. */
export function EthWillySignals({ tf }: { tf: string }) {
  const board = useWillyBoard(symbol, tf)
  const rows = newestSignals(board.data, SIGNALS_SHOWN)
  const { pending, withSignal } = boardCounts(board.data)
  const boardLink = `/eth-scalping/willy?tf=${tf}`
  return (
    <Section
      variant="panel"
      pad={false}
      className="eth-willy-signals"
      title="Willy signals now"
      hint={`Script-reported on ${tf} · latest ${SIGNALS_SHOWN} · not bot fills`}
      actions={
        <Link className="btn btn-sm" to={boardLink}>
          Open scanner board
        </Link>
      }
    >
      {board.data === undefined ? (
        board.isError ? (
          <div className="panel-body">
            <Callout tone="warn" title="Scanner board unavailable">
              {board.error.message}. No script signals are shown.
            </Callout>
          </div>
        ) : (
          <div role="status" aria-label="Loading Willy signals">
            <Loading kind="table" rows={3} cols={5} />
          </div>
        )
      ) : (
        <>
          {rows.length ? (
            <div className="table-wrap">
              <table className="table">
                <caption className="sr-only">Newest script-reported Willy Algo signals on {tf}</caption>
                <thead>
                  <tr>
                    <th>Script</th>
                    <th>Side</th>
                    <th>Signal time</th>
                    <th className="num">Entry</th>
                    <th className="num">Stop</th>
                    <th className="num">TP1</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => {
                    const latest = row.script!.latest!
                    return (
                      <tr key={row.publication}>
                        <td className="eth-cell-wrap">
                          <Link
                            to={boardLink + '&scanner=' + encodeURIComponent(rowScanner(row, () => false))}
                          >
                            {row.name}
                          </Link>
                        </td>
                        <td>
                          <SidePill side={latest.side} />
                        </td>
                        <td>
                          <Time t={latest.time} mode="datetime" />{' '}
                          <span className="muted small">
                            · <TimeAgo t={latest.time} />
                          </span>
                        </td>
                        <td className="num mono">{reportedLevel(latest.price)}</td>
                        <td className="num mono">{reportedLevel(latest.stop)}</td>
                        <td className="num mono">{reportedLevel(latest.targets[0])}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState
              title={`No script has reported a signal on ${tf} in the replayed bars.`}
              hint={pending ? `${pending} scripts are still replaying.` : undefined}
            />
          )}
          {(board.isError || rows.length > 0) && (
            <p className="muted small eth-note panel-body" role="status">
              {board.isError
                ? 'The latest refresh failed; showing the last board loaded.'
                : `${rows.length} of ${withSignal} scripts with a signal${pending ? ` · ${pending} still replaying` : ''}.`}
            </p>
          )}
        </>
      )}
    </Section>
  )
}

export function EthScriptTrades({ tf }: { tf: string }) {
  const [params, setParams] = useSearchParams()
  const script = lifecycleScript(params.get('script'))
  // One script at a time: each cache miss is a full replay on the server, which runs them one after another.
  // The abort signal is left unused on purpose: a remount then joins the request in flight instead of sending
  // a second one, and aborting would not stop the replay on the server anyway.
  const lifecycle = useQuery({
    queryKey: ['script-lifecycle', script.id, symbol, tf],
    queryFn: () => api.scriptLifecycle(script.id, symbol, tf),
    refetchInterval: lifecycleRefetchMs(tf),
    staleTime: lifecycleRefetchMs(tf),
    retry: false,
  })
  const data = lifecycle.data
  const busy = lifecycle.error instanceof ApiError && lifecycle.error.status === 503
  const superseded = supersededTrades(data?.trades ?? [])
  const trades = [...(data?.trades ?? [])].sort((a, b) => b.entryTime - a.entryTime).slice(0, TRADES_SHOWN)
  return (
    <Section
      variant="panel"
      className="eth-script-trades"
      title="Script's own trades"
      hint={`${script.name} · ${tf} · latest ${TRADES_SHOWN}`}
      actions={
        <Link
          className="btn btn-primary btn-sm"
          to={
            '/eth-scalping/chart?' + new URLSearchParams({ tf, family: 'willy', add: script.id }).toString()
          }
        >
          Open on Vela chart
        </Link>
      }
    >
      <div className="stack">
        <label className="field-inline">
          <span className="chips-label">Script</span>
          <select
            className="select"
            value={script.id}
            onChange={(event) =>
              setParams(
                (current) => {
                  const next = new URLSearchParams(current)
                  next.set('script', event.target.value)
                  return next
                },
                { replace: true },
              )
            }
          >
            {LIFECYCLE_SCRIPTS.map((option) => (
              <option key={option.id} value={option.id}>
                {option.name}
              </option>
            ))}
          </select>
        </label>
        {data === undefined ? (
          lifecycle.isError ? (
            busy ? (
              <Callout tone="info" title="The replay is not ready yet">
                The server is busy with another replay. This section asks again after the next {tf} bar.
              </Callout>
            ) : (
              <Callout tone="warn" title="Script trades unavailable">
                {lifecycle.error.message}. No script trades are invented.
              </Callout>
            )
          ) : (
            <div role="status" aria-label="Loading the script's own trades">
              <Loading kind="table" rows={3} cols={5} />
            </div>
          )
        ) : data.status !== 'ok' ? (
          <EmptyState
            title={`No replay for this script on ${tf}.`}
            hint={data.reason ?? 'This script has no validated lifecycle reader.'}
          />
        ) : trades.length ? (
          <>
            {lifecycle.isError && (
              <p className="muted small eth-note" role="status">
                The latest refresh failed; showing the last replay loaded.
              </p>
            )}
            <div className="table-wrap">
              <table className="table">
                <caption className="sr-only">
                  Latest script-reported trades of {script.name} on {tf}
                </caption>
                <thead>
                  <tr>
                    <th>Side</th>
                    <th>Entry time</th>
                    <th className="num">Entry</th>
                    <th className="num">Stop</th>
                    <th className="num">TP1</th>
                    <th className="num">TP2</th>
                    <th className="num">TP3</th>
                    <th>Outcome</th>
                  </tr>
                </thead>
                <tbody>
                  {trades.map((trade) => (
                    <tr key={trade.id}>
                      <td>
                        <SidePill side={trade.side} />
                      </td>
                      <td>
                        <Time t={trade.entryTime} mode="datetime" />
                      </td>
                      <td className="num mono">{fmtRecordedPrice(trade.entryPrice)}</td>
                      <td className="num mono">{fmtRecordedPrice(trade.stop)}</td>
                      {trade.targets.map((target, i) => (
                        <td key={i} className="num mono">
                          {fmtRecordedPrice(target)}
                        </td>
                      ))}
                      <td>{scriptOutcome(trade, superseded.has(trade.id))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : (
          <EmptyState title={`The script reported no entries on ${tf} in the replayed bars.`} />
        )}
        <p className="muted small eth-note">
          Script-reported on closed bars, replayed by the server. Not bot fills, not a backtest.
        </p>
      </div>
    </Section>
  )
}
