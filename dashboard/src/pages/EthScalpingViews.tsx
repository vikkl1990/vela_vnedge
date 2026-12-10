import { lazy, Suspense, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { api } from '../api/client'
import { useConfig, useHealth, useRisk, useScannerIndex } from '../api/queries'
import type { Health } from '../api/types'
import { QueryState } from '../components/kit'
import { TradeDiagnosticsTable } from '../components/TradeDiagnostics'
import { fmtDateTime, fmtPct, fmtPnl, fmtRecordedPrice } from '../lib/format'

const symbol = 'ETHUSD'
const Journal = lazy(() => import('../components/TradeJournal').then((m) => ({ default: m.TradeJournal })))
const Backtest = lazy(() => import('./Lab').then((m) => ({ default: m.BacktestSection })))

export function EthJournal() {
  const [exportOpen, setExportOpen] = useState(false)
  return (
    <Suspense fallback={<p>Loading trades…</p>}>
      <button type="button" className="btn" onClick={() => setExportOpen(true)}>
        Export journal
      </button>
      <Journal fixedSymbol={symbol} exportOpen={exportOpen} onExportClose={() => setExportOpen(false)} />
    </Suspense>
  )
}

export function EthResearch({ tf }: { tf: string }) {
  const [tab, setTab] = useState('retreat')
  return (
    <>
      <div className="eth-frames eth-secondary" role="group" aria-label="Research view">
        {[
          ['retreat', 'Retreat evidence'],
          ['losses', 'Loss analysis'],
          ['backtest', 'Backtest'],
        ].map(([id, label]) => (
          <button key={id} aria-pressed={tab === id} onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
      </div>
      {tab === 'retreat' && <EthRetreat tf={tf} />}
      {tab === 'losses' && <EthLosses tf={tf} />}
      {tab === 'backtest' && (
        <Suspense fallback={<p>Loading backtest…</p>}>
          <Backtest scope={{ symbol, tf }} />
        </Suspense>
      )}
    </>
  )
}

function EthLosses({ tf }: { tf: string }) {
  const [date, setDate] = useState(() => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10))
  const from = Date.parse(date + 'T00:00:00+05:30')
  const report = useQuery({
    queryKey: ['trade-diagnostics', date],
    queryFn: () => api.tradeDiagnostics(from, from + 86_400_000),
  })
  return (
    <section className="eth-surface">
      <h2>Why trades lost</h2>
      <label>
        Paper exits on this IST date{' '}
        <input
          type="date"
          value={date}
          onChange={(e) => {
            if (e.target.value) setDate(e.target.value)
          }}
        />
      </label>
      <QueryState {...report} data={report.data} onRetry={() => report.refetch()}>
        {(data) => (
          <TradeDiagnosticsTable
            report={{ ...data, groups: data.groups.filter((row) => row.symbol === symbol && row.tf === tf) }}
          />
        )}
      </QueryState>
    </section>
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
    <section className="eth-surface">
      <h2>ETHUSD retreat evidence · {tf}</h2>
      <label>
        Control book{' '}
        <select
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
      <QueryState {...evidence} data={evidence.data} onRetry={() => evidence.refetch()}>
        {(data) => {
          const rows = data.groups.filter(
            (g) => g.symbol === symbol && g.tf === tf && g.book === Number(book),
          )
          return (
            <>
              {data.truncated && <p role="alert">The report exceeded its cohort limit.</p>}
              {!rows.length && <p>No ETHUSD cohorts on this evidence page.</p>}
              {rows.map((g) => {
                const a = g.assessment
                return (
                  <article key={g.key} className="eth-evidence">
                    <div>
                      <strong>{g.scanner}</strong>
                      <small>{g.rule}</small>
                      <small title={g.policyId}>
                        Policy {g.policyId.slice(0, 12)} · Source {g.sourceHash.slice(0, 12)}
                      </small>
                    </div>
                    <div>
                      <strong>
                        {a.controls} / {g.closed} verified
                      </strong>
                      <small>{a.triggers} guard triggers</small>
                    </div>
                    {a.controls > 0 && (
                      <div>
                        <strong>
                          {fmtPnl(a.actualNet)} → {fmtPnl(a.candidateNet)}
                        </strong>
                        <small>Net after fees · {fmtPnl(a.stressNet)} under stress</small>
                        <small>
                          {a.stopsBefore - a.stopsAfter} SLs avoided · {a.winnersCut} winners cut short
                        </small>
                      </div>
                    )}
                    <details>
                      <summary>
                        {a.reviewReady ? 'Research review screen passed' : 'Evidence review blockers'}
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
                  </article>
                )
              })}
              <nav className="eth-pagination" aria-label="Retreat evidence pages">
                <button className="btn" disabled={page === 1} onClick={() => setPage(page - 1)}>
                  Previous
                </button>
                <span>Page {page}</span>
                <button
                  className="btn"
                  disabled={page * data.pageSize >= data.totalGroups}
                  onClick={() => setPage(page + 1)}
                >
                  Next
                </button>
              </nav>
            </>
          )
        }}
      </QueryState>
    </section>
  )
}

export function EthOperations({ tf }: { tf: string }) {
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
  const models = scanners.data?.filter((row) => row.id.startsWith('machine-learning-rsi')) ?? []
  return (
    <>
      <div className="eth-grid">
        <section>
          <h2>Engine and feed</h2>
          {health.isError && (
            <p role="alert">
              {degraded ? 'Engine degraded' : health.error?.message}
              {degraded?.runtime?.reason ? ' · ' + degraded.runtime.reason : ''}
            </p>
          )}
          <dl className="eth-readings">
            <dt>Execution mode</dt>
            <dd>{h?.mode ?? '—'}</dd>
            <dt>Market feed</dt>
            <dd>{h?.feed ? (h.feed.connected ? 'Connected' : 'Disconnected') : '—'}</dd>
            <dt>Reporting mirror</dt>
            <dd>{isolation ? (isolation.engineFresh ? 'Fresh' : 'Stale') : '—'}</dd>
            <dt>Ready candle windows</dt>
            <dd>
              {isolation?.windowsExpected
                ? `${isolation.windowsReady ?? '—'} / ${isolation.windowsExpected}`
                : '—'}
            </dd>
            <dt>Worker queue</dt>
            <dd>{h?.worker?.queued ?? '—'}</dd>
            <dt>ETH execution depth</dt>
            <dd>
              {quality.isError
                ? 'Unavailable'
                : depth
                  ? depth.valid && depth.fresh
                    ? 'Fresh'
                    : 'Stale or invalid'
                  : '—'}
            </dd>
            <dt>ETH bid / ask</dt>
            <dd>
              {!quality.isError && quote?.fresh
                ? `${fmtRecordedPrice(quote.bid)} / ${fmtRecordedPrice(quote.ask)}`
                : '—'}
            </dd>
          </dl>
        </section>
        <section>
          <h2>Account risk</h2>
          {risk.isError && <p role="status">Risk data refresh failed.</p>}
          {risk.data && (
            <dl className="eth-readings">
              <dt>Risk manager</dt>
              <dd>{risk.data.enabled ? 'Enabled' : 'Disabled'}</dd>
              <dt>Entry halt</dt>
              <dd>{risk.data.halted ? (risk.data.haltReason ?? 'Halted') : 'Clear'}</dd>
              <dt>Daily loss cap</dt>
              <dd>{fmtPct(risk.data.day?.limitPct)}</dd>
              <dt>Weekly loss cap</dt>
              <dd>{fmtPct(risk.data.week?.limitPct)}</dd>
              <dt>Account drawdown</dt>
              <dd>{fmtPct(risk.data.drawdownPct)}</dd>
              <dt>Position cap per symbol</dt>
              <dd>{config.data?.risk?.maxPositionsPerSymbol ?? '—'}</dd>
              <dt>Position cap total</dt>
              <dd>{config.data?.risk?.maxPositionsTotal ?? '—'}</dd>
            </dl>
          )}
          <h2>ML RSI</h2>
          {scanners.isError && <p role="status">Scanner status refresh failed.</p>}
          {models.map((model) => (
            <p key={model.id}>
              {model.name} · {model.enabled ? 'Enabled' : 'Disabled'}
              {model.status !== 'ok' ? ' · ' + model.status : ''}
            </p>
          ))}
          {!models.length && <p>Scanner status unavailable.</p>}
        </section>
      </div>
      <section className="eth-surface">
        <h2>
          ETH scanner runs <small>{tf} · last 24h</small>
        </h2>
        <QueryState {...runs} data={runs.data} onRetry={() => runs.refetch()}>
          {(data) => {
            const rows = data.filter((row) => row.symbol === symbol && row.tf === tf)
            return rows.length ? (
              rows.map((row) => (
                <article key={row.scannerId}>
                  <div>
                    <Link to={`/eth-scalping/chart?tf=${tf}&add=${encodeURIComponent(row.scannerId)}`}>
                      {scanners.data?.find((s) => s.id === row.scannerId)?.name ?? row.scannerId}
                    </Link>
                    {row.lastError && (
                      <small>
                        {fmtDateTime(row.lastFailAt)} · {row.lastError}
                      </small>
                    )}
                  </div>
                  <small>
                    {row.ok} completed · {row.failed} failed · {row.skipped} skipped
                  </small>
                </article>
              ))
            ) : (
              <p>No ETHUSD scanner runs recorded for {tf} in the last 24 hours.</p>
            )
          }}
        </QueryState>
      </section>
      {quality.data?.timing && (
        <section className="eth-surface">
          <h2>Timing across the bot</h2>
          <small>Recorded maxima across markets. ETH scanner results are shown above.</small>
          {quality.data.timing.scanners?.slice(0, 5).map((row) => (
            <article key={row.scannerId + ':' + row.tf}>
              <div>
                <strong>
                  {row.scannerId} · {row.tf}
                </strong>
                <small>{row.observations} observations</small>
              </div>
              <small>
                Dispatch and wait {Math.round(row.maxDispatchAndWaitMs)} ms · Worker{' '}
                {Math.round(row.maxWorkerMs)} ms
              </small>
            </article>
          ))}
          {quality.data.timing.operations?.slice(0, 5).map((row) => (
            <article key={JSON.stringify([row.operation, row.origin, row.sqlHash])}>
              <div>
                <strong>{row.operation}</strong>
                <small>
                  {row.origin} · {fmtDateTime(row.lastAt)}
                </small>
              </div>
              <small>{Math.round(row.maxMs)} ms max</small>
            </article>
          ))}
        </section>
      )}
      <nav className="eth-nav" aria-label="Account tools">
        <Link to="/live">Live engine diagnostics</Link>
        <Link to="/signals/gates">Entry gates</Link>
        <Link to="/strategies/scanners">Scanner management</Link>
        <Link to="/strategies/incubator">Incubator</Link>
        <Link to="/settings">Account settings</Link>
        <Link to="/settings/logs">Logs</Link>
      </nav>
    </>
  )
}
