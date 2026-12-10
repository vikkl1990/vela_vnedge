import { useQuery } from '@tanstack/react-query'
import { lazy, Suspense } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { api } from '../api/client'
import { MarketCanvas } from '../components/MarketCanvas'
import { fmtDateTime, fmtPct, fmtPnl, fmtRecordedPrice, pnlClass } from '../lib/format'
import { useLiveTick } from '../sse/prices'
import { SignalTimelineButton } from '../components/SignalTimeline'
import { EthOperations, EthResearch, EthJournal } from './EthScalpingViews'
import './ethScalping.css'

const EthWilly = lazy(() => import('./EthWilly'))
const EthChart = lazy(() => import('./ChartPage').then(({ ChartPage }) => ({ default: ChartPage })))
const views = [
  ['overview', 'Overview'],
  ['willy', 'Willy Algo'],
  ['chart', 'Vela chart'],
  ['journal', 'Trade journal'],
  ['research', 'Research'],
  ['operations', 'Operations'],
] as const

const symbol = 'ETHUSD'
const frames = ['1m', '3m', '5m', '15m', '30m']
function useEthJournal(tf: string, status: 'closed' | 'open') {
  return useQuery({
    queryKey: ['eth-scalping', 'journal', tf, status],
    queryFn: () =>
      api.journal({
        symbol,
        tf,
        book: 'paper',
        status,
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
  const requestedView = useParams().view
  const view = views.some(([id]) => id === requestedView) ? requestedView : 'overview'
  const selected = params.get('tf') ?? ''
  const tf = frames.includes(selected) ? selected : '15m'
  return (
    <main className="eth-desk">
      <header className="eth-top">
        <Link to="/">VN Edge</Link>
        <span>ETHUSD · Paper workspace</span>
      </header>
      <div className="eth-heading">
        <h1>ETH scalping</h1>
        {(view === 'overview' || view === 'research' || view === 'operations' || view === 'willy') && (
          <div className="eth-frames" role="group" aria-label="Scalping timeframe">
            {frames.map((frame) => (
              <button
                key={frame}
                aria-pressed={frame === tf}
                onClick={() =>
                  setParams((current) => {
                    const next = new URLSearchParams(current)
                    next.set('tf', frame)
                    return next
                  })
                }
              >
                {frame}
              </button>
            ))}
          </div>
        )}
      </div>
      <nav className="eth-nav" aria-label="ETH workspace">
        {views.map(([id, label]) => (
          <Link
            key={id}
            aria-current={id === view ? 'page' : undefined}
            to={`/eth-scalping${id === 'overview' ? '' : '/' + id}?tf=${tf}`}
          >
            {label}
          </Link>
        ))}
      </nav>
      {view === 'overview' && <EthOverview tf={tf} />}
      {view === 'chart' && (
        <Suspense fallback={<p>Loading Vela chart…</p>}>
          <EthChart fixedSymbol={symbol} />
        </Suspense>
      )}
      {view === 'willy' && (
        <Suspense fallback={<p>Loading Willy Algo scanners…</p>}>
          <EthWilly tf={tf} />
        </Suspense>
      )}
      {view === 'journal' && <EthJournal />}
      {view === 'research' && <EthResearch key={tf} tf={tf} />}
      {view === 'operations' && <EthOperations tf={tf} />}
    </main>
  )
}

function EthOverview({ tf }: { tf: string }) {
  const candles = useQuery({
    queryKey: ['eth-scalping', 'candles', tf],
    queryFn: ({ signal }) => api.candles({ symbol, tf, limit: 80 }, signal),
    refetchInterval: 15_000,
  })
  const signals = useQuery({
    queryKey: ['eth-scalping', 'signals', tf],
    queryFn: () => api.signals({ symbol, tf, limit: 8 }),
    refetchInterval: 30_000,
  })
  const closed = useEthJournal(tf, 'closed'),
    open = useEthJournal(tf, 'open')
  const last = candles.data?.at(-1)
  const tick = useLiveTick(symbol, last?.close)
  const summary = closed.data?.summary
  const incomplete = !!(summary?.accountingPending || summary?.unknownNet)
  return (
    <>
      <section className="eth-market" aria-label="ETH price chart">
        <header>
          <div>
            <small>{tick.stale ? 'Last known price' : 'Latest trade price'}</small>
            <strong>{tick.price == null ? '—' : '$' + fmtRecordedPrice(tick.price)}</strong>
          </div>
          <span>{tf} candles</span>
        </header>
        {candles.isError && <p role="status">Candle refresh failed.</p>}
        {candles.isPending ? (
          <p>Loading candles…</p>
        ) : (
          <MarketCanvas key={tf} bars={candles.data ?? []} positions={[]} symbol={symbol} />
        )}
      </section>
      <section aria-label="Paper performance over the last 24 hours" className="eth-metrics">
        <div>
          <small>Net after fees · 24h</small>
          <strong className={pnlClass(incomplete ? null : summary?.net)}>
            {incomplete ? 'Pending' : fmtPnl(summary?.net)}
          </strong>
        </div>
        <div>
          <small>Closed trades · 24h</small>
          <strong>{summary?.closed ?? '—'}</strong>
        </div>
        <div>
          <small>Win rate · 24h</small>
          <strong>{incomplete ? 'Pending' : fmtPct(summary?.winRate)}</strong>
        </div>
        <div>
          <small>Open positions</small>
          <strong>{open.data?.total ?? '—'}</strong>
        </div>
      </section>
      <div className="eth-grid">
        <section>
          <h2>Paper positions</h2>
          {open.isError && <p role="status">Position refresh failed.</p>}
          {open.isPending && <p>Loading positions…</p>}
          {open.data?.total === 0 && <p>No open ETHUSD positions on {tf}.</p>}
          {open.data?.rows.map((r) => (
            <article key={r.id}>
              <div>
                <Link to={`/eth-scalping/journal?tf=${tf}&trade=${r.id}&status=${r.status}`}>
                  {r.scannerName}
                </Link>
                <small>
                  {r.side} · {fmtDateTime(r.entryAt)}
                </small>
              </div>
              <div>
                Entry {fmtRecordedPrice(r.entryPrice)}
                <small>Stop {fmtRecordedPrice(r.sl)}</small>
              </div>
            </article>
          ))}
          <h2>
            Closed trades <small>Last 24h · latest 12</small>
          </h2>
          {closed.isError && <p role="status">Trade history refresh failed.</p>}
          {closed.isPending && <p>Loading trades…</p>}
          {closed.data?.total === 0 && <p>No closed ETHUSD trades on {tf} in the last 24 hours.</p>}
          {closed.data?.rows.map((r) => (
            <article key={r.id}>
              <div>
                <Link to={`/eth-scalping/journal?tf=${tf}&trade=${r.id}&status=${r.status}`}>
                  {r.scannerName}
                </Link>
                <small>
                  {r.side} · {r.exitReason} · {fmtDateTime(r.exitAt)}
                </small>
                <small>
                  Entry {fmtRecordedPrice(r.entryPrice)} · Exit {fmtRecordedPrice(r.exitPrice)}
                </small>
              </div>
              <strong className={pnlClass(r.net)}>{r.accountingPending ? 'Pending' : fmtPnl(r.net)}</strong>
            </article>
          ))}
        </section>
        <section>
          <h2>
            Scanner signals{' '}
            <Link className="small" to={`/signals?symbol=${symbol}&tf=${tf}`}>
              Full decision feed
            </Link>
          </h2>
          {signals.isError && <p role="status">Signal refresh failed.</p>}
          {signals.isPending && <p>Loading signals…</p>}
          {signals.data?.length === 0 && <p>No ETHUSD signals recorded on {tf}.</p>}
          {signals.data?.map((s) => (
            <article key={s.id}>
              <div>
                <b>{s.scannerName}</b>
                <small>
                  {s.kind} · {s.side ?? '—'} · {fmtDateTime(s.at)}
                </small>
                <small>{s.action}</small>
                <SignalTimelineButton id={s.id} />
              </div>
            </article>
          ))}
        </section>
      </div>
    </>
  )
}
