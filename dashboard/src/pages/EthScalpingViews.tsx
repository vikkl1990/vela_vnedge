import { lazy, Suspense, useState, type ReactNode } from 'react'
import { istDate } from '../../../shared/platformBook'
import { EthTools } from './EthControls'
import { useQuery } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router-dom'
import { api } from '../api/client'
import { useConfig, useEthAllocations, useHealth, useRisk, useScannerIndex } from '../api/queries'
import { frameEntryNote, frameEntryState } from '../lib/ethEntryState'
import { DrawdownLock } from '../components/DrawdownLock'
import { EthSelectorPanel } from './EthSelectorPanel'
import type { Health } from '../api/types'
import {
  BookChip,
  Callout,
  DataTable,
  EmptyState,
  Loading,
  Pill,
  Pnl,
  QueryState,
  Section,
  TabPanel,
  Tabs,
  Time,
  Toolbar,
} from '../components/kit'
import { TradeDiagnosticsTable } from '../components/TradeDiagnostics'
import { ethLink, focusId } from '../lib/ethWorkspace'
import { useBook } from '../lib/bookScope'
import { positionCap } from '../lib/ethPlans'
import { fmtInt, fmtMoney, fmtPct, fmtRecordedPrice, isNum } from '../lib/format'
import { ETH_SCALPING_FRAMES } from '../lib/timeframes'
import { shownJournalBook } from '../lib/journalFilters'

const symbol = 'ETHUSD'
const Journal = lazy(() => import('../components/TradeJournal').then((m) => ({ default: m.TradeJournal })))
const Backtest = lazy(() => import('./Lab').then((m) => ({ default: m.BacktestSection })))

export function EthJournal() {
  const [exportOpen, setExportOpen] = useState(false)
  const [params] = useSearchParams()
  const { scope } = useBook()
  // This is a Paper workspace: the journal opens on Paper whatever the dashboard's book scope is, and only its own
  // book tabs move it. The label reads the same rule, so it names the book actually shown.
  const paperOnly = useConfig().data?.runtimeProfile === 'eth-scalping'
  const book = paperOnly ? 'paper' : shownJournalBook(params, scope, 'paper')
  return (
    <>
      <Toolbar
        end={
          <button type="button" className="btn btn-sm" onClick={() => setExportOpen(true)}>
            Export journal
          </button>
        }
      >
        <span className="cluster" role="group" aria-label="Journal book shown">
          <span className="chips-label">Showing</span>
          <BookChip book={book} />
          <span className="muted small">{symbol} journal</span>
        </span>
      </Toolbar>
      <Suspense fallback={<Loading kind="table" label="Loading trades" />}>
        <Journal
          fixedSymbol={symbol}
          defaultBook="paper"
          paperOnly={paperOnly}
          exportOpen={exportOpen}
          onExportClose={() => setExportOpen(false)}
        />
      </Suspense>
    </>
  )
}

const researchTabs = [
  { id: 'retreat', label: 'Retreat evidence' },
  { id: 'losses', label: 'Loss analysis' },
  { id: 'backtest', label: 'Backtest' },
] as const
type ResearchTab = (typeof researchTabs)[number]['id']

export function EthResearch({ tf }: { tf: string }) {
  const [tab, setTab] = useState<ResearchTab>('retreat')
  return (
    <>
      <Tabs
        value={tab}
        onChange={setTab}
        items={[...researchTabs]}
        label="Research view"
        idPrefix="eth-research"
      />
      <TabPanel id="retreat" value={tab} idPrefix="eth-research">
        <EthRetreat tf={tf} />
      </TabPanel>
      <TabPanel id="losses" value={tab} idPrefix="eth-research">
        <EthLosses tf={tf} />
      </TabPanel>
      <TabPanel id="backtest" value={tab} idPrefix="eth-research">
        <Suspense fallback={<Loading kind="cards" rows={2} label="Loading backtest" />}>
          <Backtest scope={{ symbol, tf }} />
        </Suspense>
      </TabPanel>
    </>
  )
}

function EthLosses({ tf }: { tf: string }) {
  const [date, setDate] = useState(() => istDate(Date.now()))
  const from = Date.parse(date + 'T00:00:00+05:30')
  const report = useQuery({
    queryKey: ['trade-diagnostics', date],
    queryFn: () => api.tradeDiagnostics(from, from + 86_400_000),
  })
  return (
    <Section variant="panel" title="Why trades lost" hint={`Paper book · ${symbol} · ${tf}`}>
      <div className="stack">
        <Toolbar>
          <label className="field-inline">
            <span className="chips-label">Paper exits on this IST date</span>
            <input
              className="input"
              type="date"
              value={date}
              onChange={(e) => {
                if (e.target.value) setDate(e.target.value)
              }}
            />
          </label>
        </Toolbar>
        <QueryState {...report} data={report.data} onRetry={() => report.refetch()}>
          {(data) => (
            <TradeDiagnosticsTable
              report={{
                ...data,
                groups: data.groups.filter((row) => row.symbol === symbol && row.tf === tf),
              }}
            />
          )}
        </QueryState>
      </div>
    </Section>
  )
}

function EthRetreat({ tf }: { tf: string }) {
  const [page, setPage] = useState(1)
  const [book, setBook] = useState('0')
  const params = new URLSearchParams({ search: symbol, tf, book, page: String(page), pageSize: '10' })
  const evidence = useQuery({
    queryKey: ['retreat-evidence', params.toString()],
    queryFn: () => api.retreatEvidence(params),
    refetchInterval: 60_000,
  })
  return (
    <Section
      variant="panel"
      title={`${symbol} retreat evidence · ${tf}`}
      hint="Read-only research evidence"
      actions={<BookChip book={book === '2' ? 'shadow' : 'paper'} />}
    >
      <div className="stack">
        <Toolbar>
          <label className="field-inline">
            <span className="chips-label">Control book</span>
            <select
              className="select"
              value={book}
              onChange={(e) => {
                setBook(e.target.value)
                setPage(1)
              }}
            >
              <option value="0">Paper account</option>
              <option value="2">Shadow research</option>
            </select>
          </label>
        </Toolbar>
        <QueryState {...evidence} data={evidence.data} onRetry={() => evidence.refetch()}>
          {(data) => {
            const rows = data.groups.filter(
              (g) => g.symbol === symbol && g.tf === tf && g.book === Number(book),
            )
            // The server pages over every market whose name contains the search text, so only it knows if more follow.
            const more = page * data.pageSize < data.totalGroups
            const others = data.groups.length - rows.length
            return (
              <>
                {data.truncated && (
                  <Callout tone="danger" title="Report truncated">
                    The report exceeded its cohort limit.
                  </Callout>
                )}
                {rows.length ? (
                  <div className="table-wrap">
                    <table className="table eth-retreat">
                      <caption className="sr-only">
                        {symbol} retreat evidence cohorts on {tf}, page {page}
                      </caption>
                      <thead>
                        <tr>
                          <th>Cohort</th>
                          <th className="num">Verified</th>
                          <th className="num">Guard triggers</th>
                          <th className="num">Net after fees</th>
                          <th className="num">Under stress</th>
                          <th className="num">SLs avoided</th>
                          <th className="num">Winners cut short</th>
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((g) => {
                          const a = g.assessment
                          const measured = a.controls > 0
                          return (
                            <tr key={g.key}>
                              <td className="eth-cell-wrap">
                                <b>{g.scanner}</b>
                                <div className="muted small">{g.rule}</div>
                                <div className="muted small mono" title={g.policyId}>
                                  Policy {g.policyId.slice(0, 12)} · Source {g.sourceHash.slice(0, 12)}
                                </div>
                                <details className="eth-review">
                                  <summary>
                                    {a.reviewReady
                                      ? 'Research review screen passed'
                                      : 'Evidence review blockers'}
                                  </summary>
                                  {a.blockers.map((reason) => (
                                    <p key={reason}>{reason}</p>
                                  ))}
                                  {Object.entries(g.gaps).map(([gap, count]) => (
                                    <p key={gap}>
                                      {count} · {gap}
                                    </p>
                                  ))}
                                </details>
                              </td>
                              <td className="num mono">
                                {a.controls} / {g.closed}
                              </td>
                              <td className="num mono">{a.triggers}</td>
                              <td className="num mono">
                                {measured ? (
                                  <>
                                    <Pnl value={a.actualNet} /> → <Pnl value={a.candidateNet} />
                                  </>
                                ) : (
                                  <span className="muted">–</span>
                                )}
                              </td>
                              <td className="num mono">
                                {measured ? <Pnl value={a.stressNet} /> : <span className="muted">–</span>}
                              </td>
                              <td className="num mono">{measured ? a.stopsBefore - a.stopsAfter : '–'}</td>
                              <td className="num mono">{measured ? a.winnersCut : '–'}</td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <EmptyState
                    title={`No ${symbol} cohorts on this page.`}
                    hint={
                      more
                        ? `Markets whose name contains ${symbol} fill this page. A later page may hold ${symbol} cohorts.`
                        : 'This is the last page of the search.'
                    }
                  />
                )}
                <nav className="pagination" aria-label="Retreat evidence pages">
                  <span role="status">
                    Page {page} · {rows.length} {symbol} {rows.length === 1 ? 'cohort' : 'cohorts'} on this
                    page
                    {others > 0 &&
                      ` · ${others} from other markets matching the search ${others === 1 ? 'is' : 'are'} not shown`}
                  </span>
                  <div className="pagination-controls">
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={page === 1}
                      onClick={() => setPage(page - 1)}
                    >
                      Previous
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={!more}
                      onClick={() => setPage(page + 1)}
                    >
                      Next
                    </button>
                  </div>
                </nav>
                <p className="muted small eth-note">
                  {more
                    ? `The server has more pages of markets matching “${symbol}”; it does not report how many are ${symbol} itself.`
                    : 'No further pages on the server.'}
                </p>
              </>
            )
          }}
        </QueryState>
      </div>
    </Section>
  )
}

export function EthOperations({ tf }: { tf: string }) {
  const [params] = useSearchParams()
  const health = useHealth(),
    risk = useRisk(),
    config = useConfig(),
    scanners = useScannerIndex()
  const runs = useQuery({
    queryKey: ['run-health', 24],
    queryFn: () => api.runHealth(24),
    refetchInterval: 60_000,
  })
  const quality = useQuery({
    queryKey: ['execution-quality'],
    queryFn: api.executionQuality,
    refetchInterval: 60_000,
  })
  const degraded =
    health.error?.status === 503 &&
    health.error.body &&
    typeof health.error.body === 'object' &&
    'status' in health.error.body
      ? (health.error.body as Health)
      : undefined
  const h = health.isError ? degraded : health.data
  const isolation = h?.apiIsolation
  const depth = quality.data?.depth?.books.find((row) => row.symbol === symbol)
  const quote = quality.data?.quotes?.rows.find((row) => row.symbol === symbol)
  const ethOnly = config.data?.runtimeProfile === 'eth-scalping'
  const sizing = config.data?.ethScannerPaper
  const allocations = useEthAllocations(ethOnly)
  const models = scanners.data?.filter((row) => row.id.startsWith('machine-learning-rsi')) ?? []
  const timing = ethOnly ? undefined : quality.data?.timing
  return (
    <>
      {ethOnly && <EthTools tf={tf} />}
      {health.isError && (
        <Callout tone="danger">
          {degraded ? 'Engine degraded' : health.error?.message}
          {degraded?.runtime?.reason ? ' · ' + degraded.runtime.reason : ''}
        </Callout>
      )}
      <div className="grid-2">
        <Section variant="panel" title="Engine and feed">
          <dl className="kv-list">
            <Fact label="Execution mode">{h?.mode ?? '—'}</Fact>
            <Fact label="Market feed">
              {h?.feed ? (
                <Pill tone={h.feed.connected ? 'ok' : 'danger'}>
                  {h.feed.connected ? 'Connected' : 'Disconnected'}
                </Pill>
              ) : (
                '—'
              )}
            </Fact>
            <Fact label="Reporting mirror">
              {isolation ? (
                <Pill tone={isolation.engineFresh ? 'ok' : 'warn'}>
                  {isolation.engineFresh ? 'Fresh' : 'Stale'}
                </Pill>
              ) : (
                '—'
              )}
            </Fact>
            <Fact label="Ready candle windows" mono>
              {isolation?.windowsExpected
                ? `${isolation.windowsReady ?? '—'} / ${isolation.windowsExpected}`
                : '—'}
            </Fact>
            <Fact label="Worker queue" mono>
              {h?.worker?.queued ?? '—'}
            </Fact>
            <Fact label="ETH execution depth">
              {quality.isError ? (
                <Pill tone="warn">Unavailable</Pill>
              ) : depth ? (
                <Pill tone={depth.valid && depth.fresh ? 'ok' : 'warn'}>
                  {depth.valid && depth.fresh ? 'Fresh' : 'Stale or invalid'}
                </Pill>
              ) : (
                '—'
              )}
            </Fact>
            <Fact label="ETH bid / ask" mono>
              {!quality.isError && quote?.fresh
                ? `${fmtRecordedPrice(quote.bid)} / ${fmtRecordedPrice(quote.ask)}`
                : '—'}
            </Fact>
          </dl>
        </Section>
        <div className="stack">
          <Section variant="panel" title="Paper account risk" hint="Portfolio-wide limits">
            <QueryState
              isLoading={risk.isLoading}
              isError={risk.isError}
              error={risk.error}
              data={risk.data}
              skeletonRows={5}
              onRetry={() => risk.refetch()}
            >
              {(data) => (
                <dl className="kv-list">
                  <Fact label="Risk manager">{data.enabled ? 'Enabled' : 'Disabled'}</Fact>
                  <Fact label="Entry halt">
                    <Pill tone={data.halted ? 'danger' : 'ok'}>
                      {data.halted ? (data.haltReason ?? 'Halted') : 'Clear'}
                    </Pill>
                  </Fact>
                  {ethOnly && (
                    <Fact label="New entries now">
                      {(() => {
                        const free = data.ethPortfolio?.available
                        const min = sizing?.minMarginUsd
                        const short = isNum(free) && isNum(min) && free + 1e-8 < min
                        const state = data.drawdownLock?.locked
                          ? 'Locked by the drawdown lock'
                          : data.halted
                            ? 'Halted'
                            : data.day?.tripped || data.week?.tripped
                              ? 'Paused by a loss cap'
                              : short
                                ? `Blocked by margin · $${fmtMoney(free)} free, $${fmtMoney(min)} minimum`
                                : isNum(free) && isNum(min)
                                  ? 'Funded'
                                  : '—'
                        return (
                          <Pill tone={state === 'Funded' ? 'ok' : state === '—' ? 'neutral' : 'warn'}>
                            {state}
                          </Pill>
                        )
                      })()}
                    </Fact>
                  )}
                  <Fact label="Daily loss cap" mono>
                    {fmtPct(data.day?.limitPct)}
                  </Fact>
                  <Fact label="Weekly loss cap" mono>
                    {fmtPct(data.week?.limitPct)}
                  </Fact>
                  <Fact label="Drawdown from peak" mono>
                    {fmtPct(data.drawdownPct)}
                  </Fact>
                  {ethOnly && (
                    <Fact label="Drawdown lock">
                      <DrawdownLock lock={data.drawdownLock} />
                    </Fact>
                  )}
                  {data.sizing && data.sizing.startEquity > 0 && (
                    <Fact label="Below starting capital" mono>
                      {fmtPct(
                        Math.max(
                          0,
                          ((data.sizing.startEquity - data.equity) / data.sizing.startEquity) * 100,
                        ),
                      )}
                    </Fact>
                  )}
                  <Fact label="Position cap per symbol" mono={!!config.data?.risk?.maxPositionsPerSymbol}>
                    {positionCap(config.data?.risk?.maxPositionsPerSymbol)}
                  </Fact>
                  <Fact label="Position cap total" mono={!!config.data?.risk?.maxPositionsTotal}>
                    {positionCap(config.data?.risk?.maxPositionsTotal)}
                  </Fact>
                  {ethOnly && (
                    <>
                      {data.ethPortfolio && (
                        <>
                          <Fact label="Direction policy">
                            {data.ethPortfolio.independentSides
                              ? 'Independent by scanner and timeframe'
                              : 'One direction'}
                          </Fact>
                          <Fact label="ETH direction">
                            {data.ethPortfolio.long && data.ethPortfolio.short
                              ? 'Long and short'
                              : data.ethPortfolio.long
                                ? 'Long'
                                : data.ethPortfolio.short
                                  ? 'Short'
                                  : data.ethPortfolio.pendingMargin
                                    ? 'Reserved'
                                    : 'Flat'}
                          </Fact>
                          <Fact label="Long / short at entry" mono>
                            ${data.ethPortfolio.long.toFixed(2)} / ${data.ethPortfolio.short.toFixed(2)}
                          </Fact>
                          <Fact label="Gross / net at entry" mono>
                            ${data.ethPortfolio.gross.toFixed(2)} / ${data.ethPortfolio.net.toFixed(2)}
                          </Fact>
                          <Fact label="Open margin" mono>
                            ${data.ethPortfolio.openMargin.toFixed(2)}
                          </Fact>
                          <Fact label="Pending margin + fees" mono>
                            ${(data.ethPortfolio.pendingMargin + data.ethPortfolio.pendingFees).toFixed(2)}
                          </Fact>
                          <Fact label="Available before risk checks" mono>
                            ${data.ethPortfolio.available.toFixed(2)}
                          </Fact>
                        </>
                      )}
                      <Fact label="Per-scanner position cap" mono>
                        {positionCap(config.data?.risk?.perScannerMaxPositions)}
                      </Fact>
                      <Fact label="Re-entry cooldown">
                        {config.data?.risk?.reentryCooldownMinutes !== undefined
                          ? `${config.data.risk.reentryCooldownMinutes} min after a stop`
                          : '—'}
                      </Fact>
                    </>
                  )}
                </dl>
              )}
            </QueryState>
          </Section>
          {ethOnly && sizing && (
            <Section variant="panel" title="ETH scanner execution">
              <dl className="kv-list">
                <Fact label="Margin" mono>{`$${sizing.minMarginUsd}–$${sizing.maxMarginUsd}`}</Fact>
                <Fact label="Leverage" mono>
                  {sizing.minLeverage}×–{sizing.maxLeverage}×
                </Fact>
                <Fact label="Commission">
                  <Link to={ethLink('fills', tf, focusId(params)) + '#fee-schedule'}>
                    Delta India schedule
                  </Link>
                </Fact>
                <Fact label="Entry and exits">Scanner signals and levels</Fact>
                <Fact label="Opposing entries">
                  {!risk.data?.ethPortfolio
                    ? '—'
                    : risk.data.ethPortfolio.independentSides
                      ? 'Long and short run independently per scanner and timeframe'
                      : 'First funded direction across all frames'}
                </Fact>
                <Fact label="Entry orders">
                  {sizing?.limitEntry?.frames.length
                    ? `Resting limit on ${sizing.limitEntry.frames.join(', ')}, cancelled unfilled after ${Math.round(sizing.limitEntry.waitMs / 1000)} s. Market order on the other frames.`
                    : 'Market order on every frame'}
                </Fact>
                <Fact label="Frames that can enter">
                  {allocations.data
                    ? ETH_SCALPING_FRAMES.map((frame) => {
                        const note = frameEntryNote(frameEntryState(allocations.data.rows, frame))
                        return note ? `${frame}: ${note}` : `${frame}: on`
                      }).join(' · ')
                    : '—'}
                </Fact>
                <Fact label="Fill evidence">
                  {sizing?.limitEntry?.frames.length
                    ? 'Market: depth at or after order readiness. Limit: a public trade through the limit price.'
                    : 'Depth at or after order readiness'}
                </Fact>
                <Fact label="ML RSI">
                  {Object.entries(config.data?.scanners ?? {}).some(
                    ([id, s]) => id.startsWith('machine-learning-rsi') && s.enabled,
                  )
                    ? 'Allocated'
                    : 'Held'}
                </Fact>
                <Fact label="ATR and choppy-market entry filters">
                  {sizing.skipAtrAndChop
                    ? `Off for Willy scripts only. Zeiierman readings still need ATR of ${config.data?.risk?.regime?.enabled ? fmtPct(config.data.risk.regime.minAtrPct, 2) : 'the account setting'} or more.`
                    : 'Use account settings'}
                </Fact>
              </dl>
            </Section>
          )}
          {!ethOnly && (
            <Section variant="panel" title="ML RSI" hint="Scanner registry status">
              {scanners.data === undefined ? (
                scanners.isError ? (
                  <Callout tone="warn" title="Scanner index unavailable">
                    The scanner registry did not load, so ML RSI status is unknown.
                  </Callout>
                ) : (
                  <div role="status" aria-label="Loading the scanner index">
                    <Loading rows={2} />
                  </div>
                )
              ) : models.length ? (
                <ul className="eth-list">
                  {models.map((model) => (
                    <li key={model.id}>
                      <span>{model.name}</span>
                      <span className="cluster">
                        <Pill tone={model.enabled ? 'ok' : 'muted'}>
                          {model.enabled ? 'Enabled' : 'Disabled'}
                        </Pill>
                        {model.status !== 'ok' && <Pill tone="warn">{model.status}</Pill>}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <EmptyState
                  title="No ML RSI scanner in the registry."
                  hint="The scanner index loaded and holds no scanner whose id starts with machine-learning-rsi."
                />
              )}
            </Section>
          )}
        </div>
      </div>
      {ethOnly && (
        <Section
          variant="panel"
          title="Paper scanner schedule"
          hint="Configured ETH reader and entry status by timeframe"
        >
          <QueryState {...allocations} data={allocations.data} onRetry={() => allocations.refetch()}>
            {({ rows }) => {
              const current = rows.filter((row) => row.tf === tf)
              const counts = ETH_SCALPING_FRAMES.map(
                (frame) => `${frame} · ${rows.filter((row) => row.tf === frame).length}`,
              )
              return (
                <div className="stack">
                  <div className="cluster">
                    {counts.map((label) => (
                      <Pill key={label} tone="neutral">
                        {label}
                      </Pill>
                    ))}
                  </div>
                  <DataTable
                    rows={current}
                    rowKey={(row) => row.scannerId}
                    filterKey={tf}
                    pageSize={12}
                    cardBreakpoint={900}
                    emptyLabel={`No configured Paper allocations on ${tf}.`}
                    columns={[
                      {
                        key: 'scanner',
                        header: 'Scanner',
                        render: (row) => (
                          <Link
                            to={'/eth-scalping/willy?' + new URLSearchParams({ tf, scanner: row.scannerId })}
                          >
                            {row.name}
                          </Link>
                        ),
                      },
                      {
                        key: 'status',
                        header: 'Scanner status',
                        render: (row) => (
                          <Pill tone={row.scheduled ? 'ok' : 'warn'}>
                            {row.scheduled ? 'Scheduled' : (row.held ?? 'Unavailable')}
                          </Pill>
                        ),
                      },
                      {
                        key: 'entry',
                        header: 'Entry control',
                        render: (row) => (
                          <Pill tone={row.paused || risk.data?.halted ? 'warn' : 'neutral'}>
                            {risk.data?.halted
                              ? 'Account halted'
                              : row.paused
                                ? 'Paused'
                                : row.scheduled
                                  ? 'Enabled'
                                  : 'Enabled · not running'}
                          </Pill>
                        ),
                      },
                      {
                        key: 'decisions',
                        header: 'History',
                        render: (row) => (
                          <Link
                            to={
                              '/eth-scalping/decisions?' + new URLSearchParams({ tf, scanner: row.scannerId })
                            }
                          >
                            Decisions
                          </Link>
                        ),
                      },
                    ]}
                  />
                </div>
              )
            }}
          </QueryState>
        </Section>
      )}
      {ethOnly && <EthSelectorPanel />}
      <Section variant="panel" pad={false} title="ETH scanner runs" hint={`${tf} · last 24h`}>
        <QueryState
          {...runs}
          data={runs.data}
          skeleton="table"
          skeletonRows={3}
          skeletonCols={5}
          empty="No scanner runs recorded in the last 24 hours."
          onRetry={() => runs.refetch()}
        >
          {(data) => {
            const rows = data.filter((row) => row.symbol === symbol && row.tf === tf)
            return rows.length ? (
              <div className="table-wrap eth-run-table">
                <table className="table">
                  <caption className="sr-only">
                    {symbol} scanner runs on {tf} in the last 24 hours
                  </caption>
                  <thead>
                    <tr>
                      <th>Scanner</th>
                      <th className="num">Completed</th>
                      <th className="num">Failed</th>
                      <th className="num">Skipped</th>
                      <th>Last failure</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => (
                      <tr key={row.scannerId}>
                        <td>
                          <Link to={`/eth-scalping/chart?tf=${tf}&add=${encodeURIComponent(row.scannerId)}`}>
                            {scanners.data?.find((s) => s.id === row.scannerId)?.name ?? row.scannerId}
                          </Link>
                        </td>
                        <td className="num mono">{fmtInt(row.ok)}</td>
                        <td className={`num mono ${row.failed ? 'loss' : ''}`}>{fmtInt(row.failed)}</td>
                        <td className="num mono">{fmtInt(row.skipped)}</td>
                        <td>
                          {row.lastError ? (
                            <>
                              <Time t={row.lastFailAt} mode="datetime" /> · {row.lastError}
                            </>
                          ) : (
                            <span className="muted">–</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <EmptyState title={`No ${symbol} scanner runs recorded for ${tf} in the last 24 hours.`} />
            )
          }}
        </QueryState>
      </Section>
      {timing && (
        <Section
          variant="panel"
          pad={false}
          title="Timing across the bot"
          hint="Bot-wide recorded maxima across every market, not ETH only. ETH scanner results are shown above."
        >
          <div className="table-wrap">
            <table className="table">
              <caption className="sr-only">
                Slowest recorded scanner and operation timings across the bot
              </caption>
              <thead>
                <tr>
                  <th>Scanner or operation</th>
                  <th>Detail</th>
                  <th className="num">Dispatch and wait</th>
                  <th className="num">Worker or max</th>
                </tr>
              </thead>
              <tbody>
                {timing.scanners?.slice(0, 5).map((row) => (
                  <tr key={row.scannerId + ':' + row.tf}>
                    <td>
                      {row.scannerId} · {row.tf}
                    </td>
                    <td className="muted">{row.observations} observations</td>
                    <td className="num mono">{Math.round(row.maxDispatchAndWaitMs)} ms</td>
                    <td className="num mono">{Math.round(row.maxWorkerMs)} ms</td>
                  </tr>
                ))}
                {timing.operations?.slice(0, 5).map((row) => (
                  <tr key={JSON.stringify([row.operation, row.origin, row.sqlHash])}>
                    <td>{row.operation}</td>
                    <td className="muted">
                      {row.origin} · <Time t={row.lastAt} mode="datetime" />
                    </td>
                    <td className="num mono muted">–</td>
                    <td className="num mono">{Math.round(row.maxMs)} ms max</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      )}
      {!ethOnly && (
        <nav className="section-links" aria-label="Account tools">
          <Link to="/live">Live engine diagnostics</Link>
          <Link to="/signals/gates">Entry gates</Link>
          <Link to="/strategies/scanners">Scanner management</Link>
          <Link to="/strategies/incubator">Incubator</Link>
          <Link to="/settings">Account settings</Link>
          <Link to="/settings/logs">Logs</Link>
        </nav>
      )}
    </>
  )
}

function Fact({ label, mono, children }: { label: string; mono?: boolean; children: ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd className={mono ? 'mono' : undefined}>{children}</dd>
    </div>
  )
}
