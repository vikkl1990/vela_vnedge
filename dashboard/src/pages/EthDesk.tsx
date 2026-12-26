import { triggerDetail } from '../lib/ethTrigger'
import { lazy, Suspense, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { willyContract } from '../../../shared/willyContracts'
import { useConfig, useEthAllocations, usePositions, useRisk } from '../api/queries'
import { frameEntryLine, frameEntryState } from '../lib/ethEntryState'
import { useEthLiveBoard } from '../api/useEthLiveBoard'
import { useEthJournal } from '../api/useEthJournal'
import { Loading, Time, ToggleGroup } from '../components/kit'
import { ethLink, focusId } from '../lib/ethWorkspace'
import { fmtMoney, fmtPct, fmtPnlUsd, isNum, LOCAL_TZ } from '../lib/format'
import { EthContext } from './EthContext'
import { EthForming } from './EthForming'
import { EthLifecycle } from './EthLifecycle'
import { EthAuction } from './EthAuction'
import { EthActivity } from './EthActivity'

const Vela = lazy(() => import('./ChartPage').then((m) => ({ default: m.ChartPage })))
type Scope = { tf: string; scanner?: string }

function Metrics({ tf, scanner }: Scope) {
  const closed = useEthJournal(tf, 'closed', scanner)
  const paper = useConfig().data?.ethScannerPaper
  const limit = paper?.limitEntry
  const allocations = useEthAllocations()
  const entry = frameEntryState(allocations.data?.rows, tf)
  const risk = useRisk().data
  const free = risk?.ethPortfolio?.available
  // Same test as the Account page: under the minimum margin, no entry of any style can be funded.
  const unfunded =
    !!entry?.open && isNum(free) && isNum(paper?.minMarginUsd) && free + 1e-8 < paper.minMarginUsd
  const stopped = !!risk && (risk.halted || risk.day?.tripped || risk.week?.tripped)
  const positions = usePositions()
  const rows = positions.isSuccess
    ? positions.data.filter(
        (p) => p.symbol === 'ETHUSD' && p.tf === tf && (!scanner || scanner === p.scannerId),
      )
    : undefined
  const summary = closed.isSuccess ? closed.data.summary : undefined
  const incomplete = !!(summary?.accountingPending || summary?.unknownNet)
  const net = incomplete ? null : summary?.net
  const total = (key: 'unrealizedPnl' | 'margin') =>
    rows?.every((r) => isNum(r[key])) ? rows.reduce((sum, r) => sum + r[key]!, 0) : undefined
  const pnl = total('unrealizedPnl')
  const margin = total('margin')
  const tone = (v?: number | null) => (v ? (v > 0 ? 'gain' : 'loss') : '')
  const stats = [
    ['Open · ' + tf, rows?.length ?? '—', ''],
    ['Unrealized · ' + tf, fmtPnlUsd(pnl), tone(pnl)],
    ['Margin in use · ' + tf, isNum(margin) ? '$' + fmtMoney(margin) : '—', ''],
    // These four are this frame's trades only, like the three before them.
    [`Net after fees · ${tf} · 24h`, incomplete ? 'Pending' : fmtPnlUsd(net), tone(net)],
    [`Closed · ${tf} · 24h`, summary?.closed ?? '—', ''],
    [`Win rate · ${tf} · 24h`, incomplete ? 'Pending' : summary?.closed ? fmtPct(summary.winRate) : '—', ''],
    [
      `Fees · ${tf} · closed 24h`,
      isNum(summary?.commission) ? '$' + fmtMoney(summary.commission, 4) : '—',
      '',
    ],
  ] as const
  return (
    <>
      <dl className="station-stats" aria-label="Paper performance">
        {stats.map(([name, value, color]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd className={color}>{value}</dd>
          </div>
        ))}
      </dl>
      {/* Open figures and 24h figures are separate reads: state when each was taken. */}
      <p className="station-asof" aria-label="Figures read at">
        <span className={entry && !entry.open ? 'loss' : ''}>{frameEntryLine(tf, entry, limit)}</span>
        {!!entry?.open && stopped && <span className="loss">New entries paused by risk controls</span>}
        {unfunded && !stopped && (
          <span className="loss">
            Blocked now by margin: ${fmtMoney(free)} free, ${fmtMoney(paper.minMarginUsd)} minimum
          </span>
        )}
        {scanner && <span>Showing {nameOf(scanner)} only</span>}
        <span className={positions.isError ? 'loss' : ''}>
          Open positions{' '}
          {positions.dataUpdatedAt ? (
            <>
              as of <Time t={positions.dataUpdatedAt} />
              {positions.isError && ' · not updating'}
            </>
          ) : positions.isError ? (
            'unavailable'
          ) : (
            'loading'
          )}
        </span>
        <span className={closed.isError ? 'loss' : ''}>
          Closed trades · 24h{' '}
          {closed.dataUpdatedAt ? (
            <>
              as of <Time t={closed.dataUpdatedAt} />
              {closed.isError && ' · not updating'}
            </>
          ) : closed.isError ? (
            'unavailable'
          ) : (
            'loading'
          )}
        </span>
      </p>
    </>
  )
}

const nameOf = (id: string) => willyContract(id)?.name ?? id
function deskFocus(tf: string, scanner: string | undefined, params: URLSearchParams) {
  const keep = new URLSearchParams()
  for (const key of ['activity', 'lens']) {
    const value = params.get(key)
    if (value) keep.set(key, value)
  }
  return ethLink('overview', tf, scanner) + (keep.size ? '&' + keep : '')
}
const size = 6
function ScannerFeed({ tf, scanner }: Scope) {
  const { current, query } = useEthLiveBoard(tf, true)
  const [params] = useSearchParams()
  const [search, setSearch] = useState('')
  const [mode, setMode] = useState('All')
  const [page, setPage] = useState(0)
  const positions = usePositions()
  const open = new Set(
    positions.data?.filter((p) => p.symbol === 'ETHUSD' && p.tf === tf).map((p) => p.scannerId),
  )
  const rows = current?.rows ?? []
  const rank = (id: string, signals: number) => (scanner === id ? -1 : signals ? 0 : open.has(id) ? 1 : 2)
  const matches = rows
    .filter(
      (r) =>
        (mode === 'All' ||
          (mode === 'Signals' ? r.decisions.length || r.contexts?.length : open.has(r.scannerId))) &&
        (nameOf(r.scannerId) + ' ' + r.scannerId).toLowerCase().includes(search.toLowerCase().trim()),
    )
    .sort(
      (a, b) =>
        rank(a.scannerId, a.decisions.length) - rank(b.scannerId, b.decisions.length) ||
        (b.lastFill?.at ?? 0) - (a.lastFill?.at ?? 0) ||
        nameOf(a.scannerId).localeCompare(nameOf(b.scannerId)),
    )
  const last = Math.max(0, Math.ceil(matches.length / size) - 1)
  const index = Math.min(page, last)
  return (
    <section className="desk-scanners panel" aria-label="Scanner feed">
      <header className="station-row">
        <h2>
          Scanners{' '}
          <span>
            {tf} · {current ? rows.length : '—'}
          </span>
        </h2>
        <Link to={ethLink('scanners', tf)}>All scanners ↗</Link>
      </header>
      <EthForming
        key={tf + '/' + (scanner ?? '')}
        tf={tf}
        focus={scanner}
        ids={rows.filter((r) => r.source === 'live').map((r) => r.scannerId)}
      />
      <div className="desk-tools">
        <input
          type="search"
          className="input"
          aria-label="Search assigned scanners"
          placeholder="Find a scanner"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value)
            setPage(0)
          }}
        />
        <ToggleGroup
          options={['All', 'Signals', 'Open']}
          ariaLabel="Scanner feed filter"
          value={mode}
          onChange={(v) => {
            setMode(v)
            setPage(0)
          }}
        />
      </div>
      <div className="desk-scan-head">
        <span>
          Last {tf} close {current && <Time t={current.closeAt} />}
        </span>
        <span>Result / delay</span>
      </div>
      <div className="desk-scan-list">
        {matches.slice(index * size, (index + 1) * size).map((row) => {
          const id = row.scannerId
          const active = scanner === id
          const signal = row.decisions[0]
          const live = row.source === 'live'
          const delay = current && live && row.completedAt != null ? row.completedAt - current.closeAt : null
          const fill = row.lastFill
          const reason = [signal ? triggerDetail(signal) : '', ...(row.contexts ?? []).map(triggerDetail)]
            .filter(Boolean)
            .join(' · ')
          const lastResult =
            signal?.action?.split(':')[0] || (live ? (row.quiet ?? 'No signal') : (row.source ?? 'Waiting'))
          return (
            <Link
              key={id}
              className="desk-scan"
              title={id}
              aria-label={'Focus ' + nameOf(id)}
              aria-current={active ? 'true' : undefined}
              to={deskFocus(tf, id, params)}
            >
              <i className={live ? 'is-live' : ''} />
              <div>
                <b>{nameOf(id)}</b>
                <small>
                  {open.has(id) && <em>Position open · </em>}
                  {fill ? (
                    <>
                      Last fill #{fill.positionId}: {fill.reason} · <Time t={fill.at} />
                    </>
                  ) : (
                    'No fill in 24h'
                  )}
                </small>
              </div>
              <div>
                <b
                  title={reason || signal?.action || row.quiet || ''}
                  className={signal?.side === 'long' ? 'gain' : signal?.side === 'short' ? 'loss' : ''}
                >
                  {signal?.side} {lastResult}
                </b>
                <small>
                  {delay != null ? (
                    <>
                      <Time t={row.completedAt} /> · +{(delay / 1000).toFixed(2)}s
                    </>
                  ) : (
                    '—'
                  )}
                </small>
              </div>
              {reason && <span className="eth-reason">{reason}</span>}
            </Link>
          )
        })}
        {!matches.length && (
          <div className="desk-empty">
            {!current ? (
              query.isError ? (
                <button className="btn btn-sm" onClick={() => void query.refetch()}>
                  Retry scanner feed
                </button>
              ) : (
                'Waiting for a fresh close snapshot…'
              )
            ) : !rows.length ? (
              'No scanners assigned on ' + tf
            ) : mode === 'Open' && !positions.isSuccess ? (
              'Open positions unavailable'
            ) : (
              'No matching scanners'
            )}
          </div>
        )}
      </div>
      <footer className="station-row">
        <span>
          {current ? (matches.length === 1 ? '1 match' : matches.length + ' matches') : 'Connecting'}
        </span>
        <div className="cluster">
          <button
            className="btn btn-xs"
            aria-label="Previous scanners"
            disabled={!index}
            onClick={() => setPage(index - 1)}
          >
            ‹
          </button>
          {index + 1} / {last + 1}
          <button
            className="btn btn-xs"
            aria-label="Next scanners"
            disabled={index === last}
            onClick={() => setPage(index + 1)}
          >
            ›
          </button>
        </div>
      </footer>
    </section>
  )
}

export function EthDesk({ tf }: { tf: string }) {
  const [params] = useSearchParams()
  const scanner = focusId(params)
  return (
    <>
      <Metrics tf={tf} scanner={scanner} />
      {params.has('lens') && <EthAuction tf={tf} />}
      <div className="desk-work">
        <section className="desk-chart panel" aria-label="ETH price chart">
          <header className="station-row">
            <h2>
              Vela <span>{tf}</span>
            </h2>
            {scanner && (
              <Link
                className="station-focus"
                aria-label="Clear scanner focus"
                to={deskFocus(tf, undefined, params)}
              >
                {nameOf(scanner)} ×
              </Link>
            )}
            {!params.has('lens') && (
              <Link to={deskFocus(tf, scanner, params) + '&lens=TPO'}>Order flow ↗</Link>
            )}
            <span className="desk-clock">{LOCAL_TZ}</span>
            <Link to={ethLink('chart', tf, scanner)}>Full chart ↗</Link>
          </header>
          <Suspense fallback={<Loading kind="chart" height={345} label="Loading the Vela chart" />}>
            <Vela desk fixedSymbol="ETHUSD" key={tf} />
          </Suspense>
          <EthContext tf={tf} view="overview" />
        </section>
        <ScannerFeed key={tf} tf={tf} scanner={scanner} />
      </div>
      <EthLifecycle key={tf + '/' + (scanner ?? '')} tf={tf} scanner={scanner} />
      <EthActivity tf={tf} scanner={scanner} />
    </>
  )
}
