import { useQuery } from '@tanstack/react-query'
import { lazy, Suspense, useEffect, useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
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
import { ethLink } from '../lib/ethWorkspace'
import { normalizeCandles } from '../chart/candleQuality'
import { useEthCandles } from '../api/useEthCandles'
import { EthStation } from './EthStation'
import { useEthJournal } from '../api/useEthJournal'
import { MarketCanvas } from '../components/MarketCanvas'
import { SignalTimelineButton } from '../components/SignalTimeline'
import { frameList, scannedFrames } from '../lib/ethPlans'
import { fmtPct, fmtPnl, fmtRecordedPrice, isNum } from '../lib/format'
import { ETH_SCALPING_FRAMES } from '../lib/timeframes'
import { useLiveTick } from '../sse/prices'
import { EthScriptTrades, EthShadowPlans, EthWillySignals } from './EthOverviewSections'
import { EthSignalsPage } from './EthSignalsPage'
import { EthDesk } from './EthDesk'
import { EthReadings } from './EthReadings'
import { EthJournal, EthOperations, EthResearch } from './EthScalpingViews'
import '../styles/pages/ethScalping.css'

const EthAccount = lazy(() => import('./PaperDesks').then(({ EthAccount }) => ({ default: EthAccount })))
const EthAgents = lazy(() => import('./EthAgents'))
const EthMarketScanner = lazy(() => import('./EthMarketScanner'))
const EthScannerDirectory = lazy(() => import('./EthScannerDirectory'))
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
const EthCockpit = lazy(() => import('./EthCockpit'))
const EthFamilies = lazy(() => import('./EthFamilies'))
const EthFunnel = lazy(() => import('./EthFunnel'))
const EthSetups = lazy(() => import('./EthSetups'))
const EthChart = lazy(() => import('./ChartPage').then(({ ChartPage }) => ({ default: ChartPage })))
const views = [
  ['overview', 'Overview'],
  ['account', 'Account'],
  ['cockpit', 'Cockpit'],
  ['funnel', 'Signal funnel'],
  ['setups', 'Setups'],
  ['agents', 'Agents'],
  ['market', 'Market scanner'],
  ['scanners', 'All scanners'],
  ['families', 'Scanner chart'],
  ['willy', 'Willy Algo'],
  ['chart', 'Vela chart'],
  ['lifecycle', 'Signal lifecycle'],
  ['decisions', 'Decisions'],
  ['fills', 'Orders & fills'],
  ['journal', 'Trade journal'],
  ['performance', 'Daily P&L'],
  ['research', 'Research'],
  ['operations', 'Operations'],
] as const
type View = (typeof views)[number][0]
/** The chart has its own Timeframe select and the journal its own filters, so the page control is not repeated there. */
const framed: readonly View[] = ['overview', 'willy', 'research', 'operations']

const symbol = 'ETHUSD'
/** Journal rows carry the side as recorded text; anything else renders as unknown. */
const sideOf = (side: string | null) => (side === 'long' || side === 'short' ? side : null)
/** A recorded action such as "rejected: fee risk too high" as its outcome and its reason. */
function actionParts(action: string | null | undefined): [string | null, string] {
  const at = action?.indexOf(':') ?? -1
  return !action || at < 1 ? [action ?? null, ''] : [action.slice(0, at), action.slice(at + 1).trim()]
}

export default function EthScalping() {
  const [params, setParams] = useSearchParams()
  const requested = useParams().view
  const ethOnly = useConfig().data?.runtimeProfile === 'eth-scalping'
  const availableViews = ethOnly
    ? views.filter(([id]) => id !== 'research')
    : views.filter(
        ([id]) =>
          id !== 'account' &&
          id !== 'families' &&
          id !== 'funnel' &&
          id !== 'setups' &&
          id !== 'cockpit' &&
          id !== 'scanners' &&
          id !== 'lifecycle' &&
          id !== 'agents' &&
          id !== 'market' &&
          id !== 'decisions' &&
          id !== 'fills' &&
          id !== 'performance',
      )
  // The Binance Live terminal was removed; its old address opens the Delta market scanner.
  const wanted = requested === 'control' ? 'market' : requested
  const view: View = availableViews.find(([id]) => id === wanted)?.[0] ?? 'overview'
  const selected = params.get('tf') ?? ''
  const tf = ETH_SCALPING_FRAMES.includes(selected) ? selected : '15m'
  const detail = (
    <>
      {view === 'scanners' && ethOnly && (
        <Suspense fallback={<Loading kind="cards" rows={3} label="Loading all scanners" />}>
          <EthScannerDirectory tf={tf} />
        </Suspense>
      )}
      {view === 'account' && ethOnly && (
        <Suspense fallback={<Loading kind="cards" rows={2} label="Loading the ETH account" />}>
          <EthAccount tf={tf} />
        </Suspense>
      )}
      {view === 'cockpit' && ethOnly && (
        <Suspense fallback={<Loading kind="cards" rows={2} label="Loading the cockpit" />}>
          <EthCockpit tf={tf} />
        </Suspense>
      )}
      {view === 'setups' && ethOnly && (
        <Suspense fallback={<Loading kind="cards" rows={2} label="Loading setups" />}>
          <EthSetups />
        </Suspense>
      )}
      {view === 'funnel' && ethOnly && (
        <Suspense fallback={<Loading kind="cards" rows={2} label="Loading the signal funnel" />}>
          <EthFunnel />
        </Suspense>
      )}
      {view === 'families' && ethOnly && (
        <Suspense fallback={<Loading kind="cards" rows={2} label="Loading the scanner chart" />}>
          <EthFamilies tf={tf} />
        </Suspense>
      )}
      {view === 'lifecycle' && <EthSignalsPage tf={tf} />}
      {view === 'agents' && ethOnly && (
        <Suspense fallback={<Loading kind="cards" rows={2} label="Loading ETH agents" />}>
          <EthAgents tf={tf} />
        </Suspense>
      )}
      {view === 'market' && (
        <Suspense fallback={<Loading kind="cards" rows={2} label="Loading the ETH market scanner" />}>
          <EthMarketScanner />
        </Suspense>
      )}
      {view === 'chart' && (
        <Suspense fallback={<Loading kind="chart" height={420} label="Loading the Vela chart" />}>
          {ethOnly && <EthReadings />}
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
    </>
  )
  if (ethOnly)
    return (
      <EthStation view={view} tf={tf}>
        {view === 'overview' ? <EthDesk tf={tf} /> : detail}
      </EthStation>
    )
  return (
    <div className="page eth-workspace">
      <PageHeader
        title="ETH scalping"
        subtitle="ETHUSD from 1m to 4h. Numbers come from the Paper book unless a view names another."
        meta={<Pill tone="muted">{symbol}</Pill>}
        actions={
          framed.includes(view) && (
            <div className="field-inline">
              <span className="chips-label">Timeframe</span>
              <ToggleGroup
                options={ETH_SCALPING_FRAMES}
                value={tf}
                ariaLabel="Scalping timeframe"
                onChange={(frame) => {
                  const next = new URLSearchParams(params)
                  next.set('tf', frame)
                  setParams(next)
                }}
              />
            </div>
          )
        }
        tabs={
          <nav className="hub-nav" aria-label="ETH workspace">
            {availableViews.map(([id, label]) => (
              <Link
                key={id}
                className="hub-link"
                aria-current={id === view ? 'page' : undefined}
                to={ethLink(id, tf)}
              >
                {label}
              </Link>
            ))}
          </nav>
        }
      />
      {view === 'overview' ? <EthOverview tf={tf} /> : detail}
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
  const [canvasBox, canvasWidth] = useWidth()
  const signalLimit = 8
  const candles = useEthCandles(tf)
  const prices = candles.data && normalizeCandles(candles.data)
  const signals = useQuery({
    queryKey: ['eth-scalping', 'signals', tf, signalLimit],
    queryFn: () => api.signals({ symbol, tf, limit: signalLimit }),
    refetchInterval: 30_000,
  })
  const closed = useEthJournal(tf, 'closed'),
    open = useEthJournal(tf, 'open')
  const last = prices?.at(-1)
  const summary = closed.data?.summary
  const incomplete = !!(summary?.accountingPending || summary?.unknownNet)
  const net = incomplete ? null : summary?.net
  const book = `Paper book · ${tf}`
  const tradeLink = (r: { id: number; status: string; scannerId?: string }) =>
    `/eth-scalping/journal?tf=${tf}&trade=${r.id}&status=${r.status}`
  // Where enabled scanners run ETHUSD, from the configuration; null when it names no frame, so nothing is claimed.
  const frames = scannedFrames(config.data, symbol)
  const quiet = (query: typeof open) => query.data !== undefined && query.data.rows.length === 0
  const notScanned = !!frames && !frames.includes(tf) && quiet(open) && quiet(closed)
  const noSignals = signals.data !== undefined && signals.data.length === 0
  const market = (
    <section className="panel eth-market" aria-label="ETH price chart">
      <header className="panel-head">
        <DeskPrice fallback={last?.close} />
        <Pill tone="muted">{tf} candles</Pill>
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
              width={Math.max(900, canvasWidth - 6)}
            />
          )}
        </QueryState>
      </div>
    </section>
  )
  return (
    <>
      {market}
      {notScanned && (
        <Callout tone="info" title={`The paper account scans ETHUSD on ${frameList(frames)} only.`}>
          No open paper positions and no paper trades closed in the last 24 hours on {tf}
          {noSignals ? ', and no recent signals' : ''}.
          {' Script-following shadow plans below cover this frame.'}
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
          <Stat label="Open positions" value={open.data?.total ?? '—'} sub={book} />
        </StatGrid>
      </section>
      {!(notScanned && noSignals) && (
        <div className={notScanned ? 'stack' : 'grid-2-1'}>
          {!notScanned && (
            <div className="stack">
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
              <Section variant="panel" pad={false} title="Closed trades" hint="Latest 12 · last 24h">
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
                <Link className="btn btn-sm" to={`/signals?symbol=${symbol}&tf=${tf}`}>
                  Full decision feed
                </Link>
              }
            >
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
                            <b>{s.scannerName}</b>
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
      <EthShadowPlans tf={tf} />
      <EthWillySignals tf={tf} />
      <EthScriptTrades tf={tf} />
    </>
  )
}
