import { triggerDetail } from '../lib/ethTrigger'
import { istDate } from '../../../shared/platformBook'
import { dailyJournalLink, ethLink } from '../lib/ethWorkspace'
import { useQuery } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router-dom'
import { willyContract } from '../../../shared/willyContracts'
import { api } from '../api/client'
import type { EthPaperQuery } from '../api/ethPaper'
import { useConfig } from '../api/queries'
import { SignalTimelineButton } from '../components/SignalTimeline'
import { TradeDiagnosticsTable } from '../components/TradeDiagnostics'
import {
  ActionPill,
  Callout,
  DataTable,
  ExitReasonPill,
  Pill,
  QueryState,
  Section,
  SidePill,
  Stat,
  StatGrid,
  Time,
  Toolbar,
} from '../components/kit'
import { fmtMoney, fmtPct, fmtPnlUsd, fmtRecordedPrice } from '../lib/format'
import { entryModel } from '../lib/fillSource'
import { rewardLabel, skippedLabel } from '../lib/selectorNote'
import { contextNote, costly } from '../lib/signalContext'
import { useNow } from '../lib/useNow'

const reportLimitNote = 'Showing the latest 200 matches. Choose a scanner or timeframe to narrow the report.'
type Report = 'decisions' | 'fills' | 'performance'

/** The day and scanner stay shareable as navigation filters. Reports use IST days. */
function usePaperReport(tf: string, report: Report) {
  const [params, setParams] = useSearchParams()
  const today = istDate(useNow(60_000))
  const date = params.get('date') || today
  const scanner = params.get('scanner') || ''
  const byFrame = report === 'decisions' || params.get('frames') === 'selected'
  const scopedTf = byFrame ? tf : undefined
  const q: EthPaperQuery = { date, scanner: scanner || undefined, tf: scopedTf }
  const cfg = useConfig()
  const readers = Object.entries(cfg.data?.scanners ?? {})
    .filter(([id, cfg]) => willyContract(id) && cfg.enabled && cfg.pairs?.some((p) => p.symbol === 'ETHUSD'))
    .map(([id]) => ({ id, name: willyContract(id)?.name ?? id }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
  const set = (key: string, value: string) => {
    setParams((current) => {
      const next = new URLSearchParams(current)
      if (value) next.set(key, value)
      else next.delete(key)
      return next
    })
  }
  const toolbar = (
    <Toolbar>
      <label className="field-inline">
        <span className="chips-label">Trading day (IST)</span>
        <input
          type="date"
          className="input"
          max={today}
          value={date}
          onChange={(event) => set('date', event.target.value)}
        />
      </label>
      {report !== 'decisions' && (
        <label className="field-inline">
          <span className="chips-label">Include</span>
          <select
            aria-label="Include timeframes"
            className="select"
            value={byFrame ? 'selected' : 'all'}
            onChange={(event) => set('frames', event.target.value === 'selected' ? 'selected' : '')}
          >
            <option value="all">All scalp frames</option>
            <option value="selected">{tf} only</option>
          </select>
        </label>
      )}
      <label className="field-inline">
        <span className="chips-label">Scanner</span>
        <select
          aria-label="Scanner"
          className="select eth-report-scanner"
          value={scanner}
          onChange={(e) => set('scanner', e.target.value)}
        >
          <option value="">All scanners</option>
          {scanner && !readers.some((r) => r.id === scanner) && <option value={scanner}>{scanner}</option>}
          {readers.map((r) => (
            <option key={r.id} value={r.id}>
              {readers.some((other) => other.id !== r.id && other.name === r.name) ? r.id : r.name}
            </option>
          ))}
        </select>
      </label>
      {report === 'decisions' && (
        <label className="field-inline">
          <span className="chips-label">Show</span>
          <select
            aria-label="Show"
            className="select"
            value={params.get('mode') || 'all'}
            onChange={(e) => set('mode', e.target.value)}
          >
            <option value="all">All decisions and context</option>
            <option value="trades">Entries and exits only</option>
            <option value="rejected">Rejected entries</option>
            <option value="gates">Gate receipts</option>
          </select>
        </label>
      )}
    </Toolbar>
  )
  return { q, toolbar, mode: params.get('mode') ?? 'all' }
}

function journalLink(id: number, tf: string, scanner: string, status = 'all') {
  return '/eth-scalping/journal?' + new URLSearchParams({ tf, trade: String(id), status, scanner })
}

export function EthPaperDecisions({ tf }: { tf: string }) {
  const { q, toolbar, mode } = usePaperReport(tf, 'decisions')
  const gates = useQuery({
    queryKey: ['eth-paper', 'gates', q],
    queryFn: () => api.ethPaperGates(q),
    enabled: mode === 'gates',
    refetchInterval: 45_000,
  })
  const signals = useQuery({
    queryKey: ['eth-paper', 'decisions', mode, q],
    queryFn: () =>
      api.ethPaperDecisions({
        ...q,
        outcome: mode === 'rejected' || mode === 'trades' ? mode : undefined,
      }),
    enabled: mode !== 'gates',
    refetchInterval: 45_000,
  })
  return (
    <Section variant="panel" title="Scanner decisions" hint={`ETHUSD · ${tf}`}>
      {toolbar}
      {mode === 'gates' ? (
        <QueryState {...gates} data={gates.data} onRetry={() => gates.refetch()}>
          {(page) => (
            <>
              {page.truncated && <Callout tone="info">{reportLimitNote}</Callout>}
              <DataTable
                rows={page.rows}
                rowKey={(r) => r.id}
                filterKey={JSON.stringify(q)}
                pageSize={12}
                cardBreakpoint={920}
                emptyLabel="No gate receipts match this day, scanner, and timeframe."
                columns={[
                  {
                    key: 'scanner',
                    header: 'Scanner',
                    render: (r) => willyContract(r.scannerId)?.name ?? r.scannerId,
                  },
                  { key: 'time', header: 'Observed', render: (r) => <Time t={r.at} mode="datetime" /> },
                  { key: 'side', header: 'Side', render: (r) => <SidePill side={r.side} /> },
                  {
                    key: 'reason',
                    header: 'Gate reason',
                    render: (r) => (
                      <>
                        {r.reason} <Pill tone="muted">{r.stage}</Pill>
                      </>
                    ),
                  },
                  {
                    key: 'timeline',
                    header: 'Timeline',
                    render: (r) => (r.signalId ? <SignalTimelineButton id={r.signalId} /> : '—'),
                  },
                ]}
              />
            </>
          )}
        </QueryState>
      ) : (
        <QueryState {...signals} data={signals.data} onRetry={() => signals.refetch()}>
          {(page) => (
            <>
              {page.truncated && <Callout tone="info">{reportLimitNote}</Callout>}
              <DataTable
                rows={page.rows}
                rowKey={(r) => r.id}
                filterKey={JSON.stringify([q, mode])}
                pageSize={12}
                cardBreakpoint={1040}
                emptyLabel={
                  mode === 'rejected'
                    ? 'No rejected entries match these filters.'
                    : 'No decisions match these filters.'
                }
                columns={[
                  {
                    key: 'scanner',
                    header: 'Scanner',
                    render: (r) => (
                      <div className="stack">
                        <Link to={ethLink('willy', r.tf, r.scannerId)}>
                          {willyContract(r.scannerId)?.name ?? r.scannerName}
                        </Link>
                        <Link
                          className="small"
                          to={ethLink('overview', r.tf, r.scannerId) + '&activity=Decisions'}
                        >
                          Desk ↗
                        </Link>
                      </div>
                    ),
                  },
                  { key: 'time', header: 'Received', render: (r) => <Time t={r.at} mode="datetime" /> },
                  {
                    key: 'side',
                    header: 'Signal',
                    render: (r) => (
                      <>
                        {r.kind} <SidePill side={r.side} />
                      </>
                    ),
                  },
                  {
                    key: 'price',
                    header: 'Reported price',
                    mobile: 'detail',
                    numeric: true,
                    // An information row reports no price; that is not a missing one.
                    render: (r) => (r.price == null && r.kind === 'info' ? '–' : fmtRecordedPrice(r.price)),
                  },
                  {
                    key: 'reward',
                    header: 'Reward after costs',
                    mobile: 'detail',
                    numeric: true,
                    title: 'Distance to the first target per unit of risk, both after round-trip fees',
                    render: (r) => (r.kind === 'entry' ? rewardLabel(r.selector) : '–'),
                  },
                  {
                    key: 'decision',
                    header: 'Decision',
                    render: (r) => {
                      const split = r.action.indexOf(':')
                      const outcome = split < 0 ? r.action : r.action.slice(0, split)
                      return (
                        <>
                          <ActionPill action={outcome} />{' '}
                          {triggerDetail(r) && <span className="eth-reason">{triggerDetail(r)}</span>}
                          {skippedLabel(r.selector, !!r.positionId) && (
                            <div className="muted small">{skippedLabel(r.selector, !!r.positionId)}</div>
                          )}
                          {r.kind === 'entry' && contextNote(r.context, r.side) && (
                            <div className={'small ' + (costly(r.context) ? 'loss' : 'muted')}>
                              {contextNote(r.context, r.side)}
                            </div>
                          )}
                        </>
                      )
                    },
                  },
                  {
                    key: 'details',
                    header: 'Review',
                    render: (r) => (
                      <div className="cluster">
                        <SignalTimelineButton id={r.id} />
                        {r.positionId && <Link to={journalLink(r.positionId, r.tf, r.scannerId)}>Trade</Link>}
                      </div>
                    ),
                  },
                ]}
              />
            </>
          )}
        </QueryState>
      )}
    </Section>
  )
}

export function EthPaperFills({ tf }: { tf: string }) {
  const { q, toolbar } = usePaperReport(tf, 'fills')
  const fills = useQuery({
    queryKey: ['eth-paper', 'fills', q],
    queryFn: () => api.ethPaperFills(q),
    refetchInterval: 30_000,
  })
  return (
    <Section
      variant="panel"
      title="Order fills"
      hint="Paper ledger · confirmed fill prices"
      actions={
        <Link className="btn btn-sm" to={ethLink('overview', tf, q.scanner)}>
          Open positions and pending entries
        </Link>
      }
    >
      <EthPaperFeeSchedule />
      {toolbar}
      <QueryState {...fills} data={fills.data} onRetry={() => fills.refetch()}>
        {(page) => (
          <>
            {page.truncated && <Callout tone="info">{reportLimitNote}</Callout>}
            <DataTable
              rows={page.rows}
              rowKey={(r) => r.id}
              filterKey={JSON.stringify(q)}
              pageSize={12}
              cardBreakpoint={1050}
              emptyLabel="No Paper fills match these filters."
              columns={[
                {
                  key: 'scanner',
                  header: 'Scanner',
                  render: (r) => (
                    <>
                      {willyContract(r.scannerId)?.name ?? r.scannerName} <Pill tone="muted">{r.tf}</Pill>
                    </>
                  ),
                },
                { key: 'time', header: 'Filled', render: (r) => <Time t={r.at} mode="datetime" /> },
                {
                  key: 'reason',
                  header: 'Order',
                  render: (r) => (
                    <>
                      <span>{r.side.toUpperCase()}</span>{' '}
                      {r.reason === 'entry' ? (
                        <Pill tone="neutral">Entry</Pill>
                      ) : (
                        <ExitReasonPill reason={r.reason} />
                      )}
                    </>
                  ),
                },
                {
                  key: 'fill',
                  header: 'Price / qty',
                  numeric: true,
                  render: (r) => `${fmtRecordedPrice(r.price)} / ${fmtRecordedPrice(r.qty)}`,
                },
                {
                  key: 'fees',
                  header: 'Fee paid',
                  numeric: true,
                  render: (r) =>
                    r.accountingPending ? (
                      'Pending'
                    ) : (
                      <div>
                        ${fmtMoney(r.fee, 4)}
                        {r.feeWaived === true && (
                          <div className="small">
                            <Pill tone="ok">Scalper waiver</Pill>
                            {r.feeDiscount != null && (
                              <span className="muted"> saved ${fmtMoney(r.feeDiscount, 4)}</span>
                            )}
                          </div>
                        )}
                      </div>
                    ),
                },
                {
                  key: 'source',
                  header: 'Price source',
                  mobile: 'detail',
                  render: (r) => (
                    <>
                      {r.priceSource ? entryModel(r.priceSource) : 'Unrecorded'}
                      {r.role && <div className="muted small">{r.role}</div>}
                    </>
                  ),
                },
                {
                  key: 'ledger',
                  header: 'Evidence',
                  render: (r) => (
                    <>
                      <Link to={journalLink(r.positionId, r.tf, r.scannerId, r.positionStatus)}>
                        Trade #{r.positionId}
                      </Link>{' '}
                      <Link to={ethLink('chart', r.tf, r.scannerId)}>Chart ↗</Link>{' '}
                      <Link to={ethLink('overview', r.tf, r.scannerId) + '&activity=Fills'}>Desk ↗</Link>
                    </>
                  ),
                },
              ]}
            />
          </>
        )}
      </QueryState>
    </Section>
  )
}

function EthPaperFeeSchedule() {
  const fees = useQuery({
    queryKey: ['eth-paper', 'fee-schedule'],
    queryFn: api.ethFeeSchedule,
    staleTime: 60_000,
  })
  return (
    <div id="fee-schedule" className="eth-fee-schedule">
      <Section title="Delta India fee model" hint="ETHUSD perpetual · percentages of filled notional">
        <QueryState
          {...fees}
          data={fees.data}
          onRetry={() => fees.refetch()}
          skeleton="cards"
          skeletonRows={1}
        >
          {(s) => (
            <div className="stack">
              <StatGrid min={140}>
                <Stat
                  label="Maker · incl. GST"
                  value={fmtPct(s.makerWithTaxPct, 4)}
                  sub={`${fmtPct(s.makerPct, 2)} before GST`}
                />
                <Stat
                  label="Taker · incl. GST"
                  value={fmtPct(s.takerWithTaxPct, 4)}
                  sub={`${fmtPct(s.takerPct, 2)} before GST`}
                />
                <Stat
                  label="Liquidation · incl. GST"
                  value={fmtPct(s.liquidationWithTaxPct, 4)}
                  sub="Isolated margin · new Paper positions"
                />
                <Stat
                  label="GST on fees"
                  value={fmtPct(s.taxPct, 0)}
                  sub={s.source === 'delta-product' ? 'Delta contract rates' : 'Configured fallback rates'}
                />
              </StatGrid>
              <div className="cluster">
                <b>Scalper Offer</b>
                <Pill tone={s.offer === 'exchange-verified' ? 'ok' : 'muted'}>
                  {s.offer === 'exchange-verified'
                    ? 'Exchange verified'
                    : s.offer === 'enrollment-recorded'
                      ? 'Enrollment recorded'
                      : 'Full fees'}
                </Pill>
                <span className="small muted">
                  {s.offer === 'exchange-verified' || s.offer === 'enrollment-recorded'
                    ? `Eligible full and partial exits within ${s.windowMinutes} minutes have zero closing fees. Entry fees still apply.`
                    : 'Regular maker or taker fees apply on entry and exit.'}
                </span>
              </div>
            </div>
          )}
        </QueryState>
      </Section>
    </div>
  )
}

export function EthPaperPerformance({ tf }: { tf: string }) {
  const { q, toolbar } = usePaperReport(tf, 'performance')
  const performance = useQuery({
    queryKey: ['eth-paper', 'performance', q],
    queryFn: () => api.ethPaperPerformance(q),
    refetchInterval: 60_000,
  })
  return (
    <Section variant="panel" title="Daily Paper P&L" hint="ETHUSD · by closing date in IST">
      <div className="stack">
        {toolbar}
        <p className="small muted">
          A trade counts in full on the day its last leg closes, including profit and fees from partial exits
          on earlier days. Orders &amp; fills lists each leg on the day it filled, so the two differ on those
          days.
        </p>
        <QueryState {...performance} data={performance.data} onRetry={() => performance.refetch()}>
          {(report) => (
            <>
              <StatGrid min={150}>
                <Stat
                  label="Net after fees"
                  value={fmtPnlUsd(report.summary.net)}
                  sub={report.truncated ? 'Reported subset' : undefined}
                />
                <Stat label="Gross trading P&L" value={fmtPnlUsd(report.summary.gross)} />
                <Stat
                  label="Commission"
                  value={
                    report.summary.commission === null
                      ? 'Unknown'
                      : '$' + fmtMoney(report.summary.commission, 4)
                  }
                />
                <Stat label="Funding" value={fmtPnlUsd(report.summary.funding)} />
                <Stat
                  label="Closed trades"
                  value={report.summary.closes}
                  sub={`${report.summary.wins} wins · ${report.summary.losses} losses`}
                />
                <Stat label="Stop-loss exits" value={report.summary.stops} />
              </StatGrid>
              <Section title="Why trades lost" hint="By scanner, timeframe, and effective policy">
                <TradeDiagnosticsTable report={report} />
              </Section>
              <Link className="btn btn-sm" to={dailyJournalLink(q)}>
                Review trade journal
              </Link>
            </>
          )}
        </QueryState>
      </div>
    </Section>
  )
}
