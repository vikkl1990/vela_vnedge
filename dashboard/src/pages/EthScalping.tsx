import { useQuery } from '@tanstack/react-query'
import { lazy, Suspense, useEffect, useState } from 'react'
import { Link, useParams, useSearchParams, useNavigate } from 'react-router-dom'
import { api } from '../api/client'
import { useConfig } from '../api/queries'
import {
  ActionPill,
  Callout,
  EmptyState,
  ExitReasonPill,
  Loading,
  PageHeader,
  Pill,
  Pnl,
  QueryState,
  Section,
  SidePill,
  Stat,
  StatGrid,
  Time,
  ToggleGroup,
} from '../components/kit'
import { ethLink, focusId } from '../lib/ethWorkspace'
import { normalizeCandles } from '../chart/candleQuality'
import { useEthCandles } from '../api/useEthCandles'
import { EthContext } from './EthContext'
import { MarketCanvas } from '../components/MarketCanvas'
import { SignalTimelineButton } from '../components/SignalTimeline'
import { frameList, scannedFrames } from '../lib/ethPlans'
import { fmtMoney, fmtPct, fmtPnl, fmtRecordedPrice, isNum } from '../lib/format'
import { ETH_SCALPING_FRAMES } from '../lib/timeframes'
import { useLiveTick } from '../sse/prices'
import { EthScriptTrades, EthShadowPlans, EthWillySignals } from './EthOverviewSections'
import { EthPaperPositions } from './EthPaperPositions'
import { EthJournal, EthOperations, EthResearch } from './EthScalpingViews'
import '../styles/pages/ethScalping.css'

const LiveTerminal = lazy(() => import('../terminal/LiveTerminal'))
const EthMarketScanner = lazy(() => import('./EthMarketScanner'))
const EthWilly = lazy(() => import('./EthWilly'))
const EthDecisions = lazy(() =>
  import('./EthPaperReports').then(({ EthPaperDecisions }) => ({ default: EthPaperDecisions })),
)
const EthFills = lazy(() =>
  import('./EthPaperReports').then(({ EthPaperFills }) => ({ default: EthPaperFills })),
)
const EthPerformance = lazy(() =>
  import('./EthPaperReports').then(({ EthPaperPerformance }) => ({ default: EthPaperPerformance })),
)
const EthChart = lazy(() => import('./ChartPage').then(({ ChartPage }) => ({ default: ChartPage })))
const views = [
  ['overview', 'Overview'],
  ['control', 'Live terminal'],
  ['market', 'Market scanner'],
  ['willy', 'Willy Algo'],
  ['chart', 'Vela chart'],
  ['decisions', 'Decisions'],
  ['fills', 'Orders & fills'],
  ['journal', 'Trade journal'],
  ['performance', 'Daily P&L'],
  ['research', 'Research'],
  ['operations', 'Operations'],
] as const
type View = (typeof views)[number][0]
/** The chart has its own Timeframe select and the journal its own filters, so the page control is not repeated there. */
const framed: readonly View[] = [
  'overview',
  'willy',
  'decisions',
  'fills',
  'performance',
  'research',
  'operations',
]

const symbol = 'ETHUSD'
/** Journal rows carry the side as recorded text; anything else renders as unknown. */
const sideOf = (side: string | null) => (side === 'long' || side === 'short' ? side : null)
/** A recorded action such as "rejected: fee risk too high" as its outcome and its reason. */
function actionParts(action: string | null | undefined): [string | null, string] {
  const at = action?.indexOf(':') ?? -1
  return !action || at < 1 ? [action ?? null, ''] : [action.slice(0, at), action.slice(at + 1).trim()]
}

function useEthJournal(tf: string, status: 'closed' | 'open' | 'pending', enabled = true, scanner?: string) {
  return useQuery({
    queryKey: ['eth-scalping', 'journal', tf, status, scanner],
    enabled,
    queryFn: () =>
      api.journal({
        symbol,
        tf,
        book: 'paper',
        status,
        scanner,
        scope: 'all',
        history: 'current',
        dateBy: 'exit',
        ...(status === 'closed' ? { from: Date.now() - 86_400_000 } : {}),
        sort: 'newest',
        limit: 12,
      }),
    refetchInterval: 30_000,
  })
}

export default function EthScalping() {
  const [params, setParams] = useSearchParams()
  const navigate = useNavigate()
  const requested = useParams().view
  const ethOnly = useConfig().data?.runtimeProfile === 'eth-scalping'
  const availableViews = ethOnly
    ? views.filter(([id]) => id !== 'research')
    : views.filter(
        ([id]) =>
          id !== 'control' && id !== 'market' && id !== 'decisions' && id !== 'fills' && id !== 'performance',
      )
  const view: View = availableViews.find(([id]) => id === requested)?.[0] ?? 'overview'
  const selected = params.get('tf') ?? ''
  const tf = ETH_SCALPING_FRAMES.includes(selected) ? selected : '15m'
  const focus = ethOnly ? focusId(params) : undefined
  const href = (id: string) => ethLink(id, tf, focus, ethOnly ? params.get('date') : null)
  return (
    <div className={ethOnly ? 'page eth-workspace eth-focused' : 'page eth-workspace'}>
      <PageHeader
        title="ETH scalping"
        subtitle={
          ethOnly
            ? undefined
            : 'ETHUSD on the 1m to 30m scalping frames. Numbers come from the Paper book unless a view names another.'
        }
        meta={<Pill tone="muted">{symbol}</Pill>}
        actions={
          framed.includes(view) && (
            <div className="field-inline">
              <span className="chips-label">Timeframe</span>
              <ToggleGroup
                options={ETH_SCALPING_FRAMES}
                value={tf}
                ariaLabel="Scalping timeframe"
                onChange={(frame) =>
                  setParams((current) => {
                    const next = new URLSearchParams(current)
                    next.set('tf', frame)
                    if (ethOnly && (view === 'fills' || view === 'performance'))
                      next.set('frames', 'selected')
                    if (ethOnly && view === 'willy') next.delete('page')
                    return next
                  })
                }
              />
            </div>
          )
        }
        tabs={
          <nav
            className={view === 'control' ? 'hub-nav tm-navigation' : 'hub-nav'}
            aria-label="ETH workspace"
          >
            {view === 'control' && (
              <select
                className="select"
                aria-label="ETH workspace view"
                value={view}
                onChange={(e) => navigate(href(e.target.value))}
              >
                {availableViews.map(([id, label]) => (
                  <option value={id} key={id}>
                    {id === 'overview' ? 'Paper desk' : label}
                  </option>
                ))}
              </select>
            )}
            {availableViews.map(([id, label]) => (
              <Link
                key={id}
                className="hub-link"
                aria-current={id === view ? 'page' : undefined}
                to={href(id)}
              >
                {ethOnly && id === 'overview' ? 'Paper desk' : label}
              </Link>
            ))}
          </nav>
        }
      />
      {ethOnly && ['overview', 'chart', 'willy'].includes(view) && <EthContext tf={tf} view={view} />}
      {view === 'overview' && <EthOverview tf={tf} />}
      {view === 'control' && (
        <Suspense fallback={<Loading kind="cards" rows={2} label="Loading the live terminal" />}>
          <LiveTerminal />
        </Suspense>
      )}
      {view === 'market' && (
        <Suspense fallback={<Loading kind="cards" rows={2} label="Loading the ETH market scanner" />}>
          <EthMarketScanner />
        </Suspense>
      )}
      {view === 'chart' && (
        <Suspense fallback={<Loading kind="chart" height={420} label="Loading the Vela chart" />}>
          <EthChart key={ethOnly ? [tf, params.get('add')].join('/') : 'chart'} fixedSymbol={symbol} />
        </Suspense>
      )}
      {view === 'willy' && (
        <Suspense fallback={<Loading kind="cards" rows={2} label="Loading Willy Algo scanners" />}>
          <EthWilly tf={tf} />
        </Suspense>
      )}
      {view === 'journal' && <EthJournal />}
      {(view === 'decisions' || view === 'fills' || view === 'performance') && (
        <Suspense fallback={<Loading kind="table" label="Loading the Paper report" />}>
          {view === 'decisions' && <EthDecisions tf={tf} />}
          {view === 'fills' && <EthFills tf={tf} />}
          {view === 'performance' && <EthPerformance tf={tf} />}
        </Suspense>
      )}
      {view === 'research' && <EthResearch key={tf} tf={tf} />}
      {view === 'operations' && <EthOperations tf={tf} />}
    </div>
  )
}

/** The rendered width of an element, so the price canvas can be drawn at the panel's own width. */
function useWidth() {
  const [node, setNode] = useState<HTMLElement | null>(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    if (!node || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width)))
    observer.observe(node)
    return () => observer.disconnect()
  }, [node])
  return [setNode, width] as const
}

// Only the quote subscribes to ticks. Keep the desk and chart stable between candle events.
function DeskPrice({ fallback }: { fallback?: number }) {
  const tick = useLiveTick(symbol, fallback)
  return (
    <div className="eth-price">
      <span className="muted small">{tick.stale ? 'Last known price' : 'Latest trade price'}</span>
      <span className="eth-price-value mono">
        {tick.price == null ? '—' : '$' + fmtRecordedPrice(tick.price)}
      </span>
    </div>
  )
}

function EthOverview({ tf }: { tf: string }) {
  const config = useConfig()
  const ethOnly = config.data?.runtimeProfile === 'eth-scalping'
  const [canvasBox, canvasWidth] = useWidth()
  const [params, setParams] = useSearchParams()
  const decisionScanner = ethOnly ? focusId(params) : undefined
  const [showAllDecisions, setShowAllDecisions] = useState(false)
  const signalLimit = ethOnly && showAllDecisions ? 30 : 8
  const candles = useEthCandles(tf)
  const prices = candles.data && normalizeCandles(candles.data)
  const signals = useQuery({
    queryKey: ['eth-scalping', 'signals', tf, signalLimit, decisionScanner],
    queryFn: () => api.signals({ symbol, tf, limit: signalLimit, scanner: decisionScanner }),
    refetchInterval: 30_000,
  })
  const closed = useEthJournal(tf, 'closed', true, decisionScanner),
    open = useEthJournal(tf, 'open', !ethOnly, decisionScanner),
    pending = useEthJournal(tf, 'pending', ethOnly, decisionScanner)
  const last = prices?.at(-1)
  const summary = closed.data?.summary
  const incomplete = !!(summary?.accountingPending || summary?.unknownNet)
  const net = incomplete ? null : summary?.net
  const book = `Paper book · ${tf}`
  const tradeLink = (r: { id: number; status: string; scannerId?: string }) =>
    `/eth-scalping/journal?tf=${tf}&trade=${r.id}&status=${r.status}` +
    (ethOnly && r.scannerId ? '&scanner=' + encodeURIComponent(r.scannerId) : '')
  // Where enabled scanners run ETHUSD, from the configuration; null when it names no frame, so nothing is claimed.
  const frames = scannedFrames(config.data, symbol)
  const quiet = (query: typeof open) => query.data !== undefined && query.data.rows.length === 0
  const notScanned = !ethOnly && !!frames && !frames.includes(tf) && quiet(open) && quiet(closed)
  const noSignals = signals.data !== undefined && signals.data.length === 0
  const market = (
    <section className="panel eth-market" aria-label="ETH price chart">
      <header className="panel-head">
        <DeskPrice fallback={last?.close} />
        {ethOnly ? (
          <Link className="btn btn-sm" to={ethLink('chart', tf, decisionScanner)}>
            Vela · {tf} ↗
          </Link>
        ) : (
          <Pill tone="muted">{tf} candles</Pill>
        )}
      </header>
      <div className="panel-body nopad" ref={canvasBox}>
        <QueryState
          isLoading={candles.isLoading}
          isError={candles.isError}
          error={candles.error}
          data={prices}
          skeleton="chart"
          skeletonHeight={320}
          empty="No candles available for this market and timeframe."
          onRetry={() => candles.refetch()}
        >
          {(bars) => (
            // Wide panels draw at their own width (less the canvas padding); narrow ones scale the default down.
            <MarketCanvas
              key={tf}
              bars={bars}
              positions={[]}
              symbol={symbol}
              width={Math.max(ethOnly ? 365 : 900, canvasWidth - 6)}
              height={ethOnly ? 212 : undefined}
            />
          )}
        </QueryState>
      </div>
    </section>
  )
  return (
    <>
      {!ethOnly && market}
      {notScanned && (
        <Callout tone="info" title={`The paper account scans ETHUSD on ${frameList(frames)} only.`}>
          No open paper positions and no paper trades closed in the last 24 hours on {tf}
          {noSignals ? ', and no recent signals' : ''}.
          {!ethOnly && ' Script-following shadow plans below cover this frame.'}
        </Callout>
      )}
      <section aria-label="Paper performance over the last 24 hours">
        <StatGrid min={160}>
          <Stat
            label="Net after fees · 24h"
            value={incomplete ? 'Pending' : fmtPnl(summary?.net)}
            tone={isNum(net) && net !== 0 ? (net > 0 ? 'gain' : 'loss') : undefined}
            sub={incomplete ? `${book} · accounting not final` : book}
          />
          <Stat label="Closed trades · 24h" value={summary?.closed ?? '—'} sub={book} />
          <Stat
            label="Win rate · 24h"
            value={incomplete ? 'Pending' : fmtPct(summary?.winRate)}
            sub={incomplete ? `${book} · accounting not final` : book}
          />
          {ethOnly ? (
            <Stat
              label="Commission · 24h"
              value={isNum(summary?.commission) ? '$' + fmtMoney(summary.commission) : '—'}
              sub={book}
            />
          ) : (
            <Stat label="Open positions" value={open.data?.total ?? '—'} sub={book} />
          )}
        </StatGrid>
      </section>
      {!(notScanned && noSignals) && (
        <div className={notScanned ? 'stack' : ethOnly ? 'eth-desk-grid' : 'grid-2-1'}>
          {!notScanned && (
            <div className="stack">
              {ethOnly ? (
                <>
                  {market}
                  <EthPaperPositions key={tf + (decisionScanner ?? '')} tf={tf} scanner={decisionScanner} />
                  <Section variant="panel" title="Pending entries" hint={tf}>
                    <QueryState {...pending} data={pending.data} onRetry={() => pending.refetch()}>
                      {(data) =>
                        data.rows.length ? (
                          <ul className="eth-list">
                            {data.rows.map((r) => (
                              <li key={r.id}>
                                <div className="eth-list-main">
                                  <Link to={tradeLink(r)}>{r.scannerName}</Link>
                                  <div className="cluster">
                                    <SidePill side={sideOf(r.side)} />
                                    {r.pending?.price != null
                                      ? 'Limit ' + fmtRecordedPrice(r.pending.price)
                                      : 'Waiting for fill'}
                                  </div>
                                </div>
                                {r.pending?.expiresAt != null && (
                                  <Time t={r.pending.expiresAt} mode="datetime" />
                                )}
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <EmptyState title={`No pending entries on ${tf}.`} />
                        )
                      }
                    </QueryState>
                  </Section>
                </>
              ) : (
                <Section variant="panel" pad={false} title="Paper positions" hint={`Open on ${tf}`}>
                  <QueryState
                    isLoading={open.isLoading}
                    isError={open.isError}
                    error={open.error}
                    data={open.data}
                    skeleton="table"
                    skeletonRows={2}
                    skeletonCols={5}
                    onRetry={() => open.refetch()}
                  >
                    {(data) =>
                      data.rows.length ? (
                        <div className="table-wrap">
                          <table className="table">
                            <caption className="sr-only">Open ETHUSD paper positions on {tf}</caption>
                            <thead>
                              <tr>
                                <th>Scanner</th>
                                <th>Side</th>
                                <th>Opened</th>
                                <th className="num">Entry</th>
                                <th className="num">Stop</th>
                              </tr>
                            </thead>
                            <tbody>
                              {data.rows.map((r) => (
                                <tr key={r.id}>
                                  <td className="eth-cell-wrap">
                                    <Link to={tradeLink(r)}>{r.scannerName}</Link>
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
                      ) : (
                        <EmptyState title={`No open ETHUSD positions on ${tf}.`} />
                      )
                    }
                  </QueryState>
                </Section>
              )}
              <Section
                variant="panel"
                pad={false}
                title="Closed trades"
                hint="Latest 12 · last 24h"
                actions={
                  ethOnly && (
                    <Link
                      className="btn btn-sm"
                      to={ethLink('journal', tf, decisionScanner) + '&status=closed'}
                    >
                      Open journal
                    </Link>
                  )
                }
              >
                <QueryState
                  isLoading={closed.isLoading}
                  isError={closed.isError}
                  error={closed.error}
                  data={closed.data}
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
                            ETHUSD paper trades closed on {tf} in the last 24 hours
                          </caption>
                          <thead>
                            <tr>
                              <th>Scanner</th>
                              <th className="num">Net after fees</th>
                              <th>Side</th>
                              <th>Exit reason</th>
                              <th>Closed</th>
                            </tr>
                          </thead>
                          <tbody>
                            {data.rows.map((r) => (
                              <tr key={r.id}>
                                <td className="eth-cell-wrap">
                                  <Link to={tradeLink(r)}>{r.scannerName}</Link>
                                </td>
                                <td className="num mono" data-label="Net after fees">
                                  {r.accountingPending ? (
                                    <Pill tone="warn">Pending</Pill>
                                  ) : (
                                    <Pnl value={r.net} />
                                  )}
                                </td>
                                <td data-label="Side">
                                  <SidePill side={sideOf(r.side)} />
                                </td>
                                <td data-label="Exit reason">
                                  <ExitReasonPill reason={r.exitReason} />
                                </td>
                                <td data-label="Closed">
                                  <Time t={r.exitAt} mode="datetime" />
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <EmptyState title={`No closed ETHUSD trades on ${tf} in the last 24 hours.`} />
                    )
                  }
                </QueryState>
              </Section>
            </div>
          )}
          <div id="paper-decisions">
            <Section
              variant="panel"
              title="Scanner signals"
              hint={`Latest ${signalLimit} on ${tf}`}
              actions={
                ethOnly ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setShowAllDecisions(!showAllDecisions)}
                  >
                    {showAllDecisions ? 'Show fewer' : 'More decisions'}
                  </button>
                ) : (
                  <Link className="btn btn-sm" to={`/signals?symbol=${symbol}&tf=${tf}`}>
                    Full decision feed
                  </Link>
                )
              }
            >
              {decisionScanner && (
                <div className="cluster eth-decision-filter">
                  <span className="muted small">{decisionScanner}</span>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() =>
                      setParams((current) => {
                        const next = new URLSearchParams(current)
                        next.delete('decisionScanner')
                        next.delete('scanner')
                        return next
                      })
                    }
                  >
                    Clear scanner filter
                  </button>
                </div>
              )}
              <QueryState
                isLoading={signals.isLoading}
                isError={signals.isError}
                error={signals.error}
                data={signals.data}
                skeletonRows={4}
                empty={`No ETHUSD signals recorded on ${tf}.`}
                onRetry={() => signals.refetch()}
              >
                {(rows) => (
                  <ul className="eth-list">
                    {rows.slice(0, signalLimit).map((s) => {
                      // "rejected: fee risk …" reads as a short outcome plus the recorded reason in full.
                      const [outcome, reason] = actionParts(s.action)
                      return (
                        <li key={s.id}>
                          <div className="eth-list-main">
                            {ethOnly ? (
                              <Link to={ethLink('chart', tf, s.scannerId)}>{s.scannerName} ↗</Link>
                            ) : (
                              <b>{s.scannerName}</b>
                            )}
                            <span className="muted small">
                              {s.kind} · <SidePill side={s.side} /> · <Time t={s.at} mode="datetime" />
                            </span>
                            <ActionPill action={outcome} />
                            {reason && <span className="muted small">{reason}</span>}
                          </div>
                          <SignalTimelineButton id={s.id} />
                        </li>
                      )
                    })}
                  </ul>
                )}
              </QueryState>
            </Section>
          </div>
        </div>
      )}
      {!ethOnly && <EthShadowPlans tf={tf} />}
      {!ethOnly && <EthWillySignals tf={tf} />}
      {!ethOnly && <EthScriptTrades tf={tf} />}
    </>
  )
}
