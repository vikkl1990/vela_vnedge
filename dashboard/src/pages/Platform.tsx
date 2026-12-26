import { useEffect, useState, type ReactNode } from 'react'
import { combined, deskName, useBook } from '../lib/platformBook'
import { istDate } from '../../../shared/platformBook'
import { fmtMoney, fmtPnlUsd } from '../lib/format'
import { Link } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { api } from '../api/client'
import { useDeskSnapshot, useMemeSnapshot } from '../api/paperFeeds'
import { useConfig, useEthAllocations, usePositions, useRisk, useHealth, useStats } from '../api/queries'
import { frameEntryState } from '../lib/ethEntryState'
import { ETH_SCALPING_FRAMES } from '../lib/timeframes'
import { useNow } from '../lib/useNow'
import { fmtUsd as usd } from '../lib/format'
import { activity, clock, usdc, type Account } from '../lib/platformActivity'
import { frames } from '../../../shared/meme'
import DeskControl from '../components/DeskControl'
import { MemeQuant } from '../components/MemeQuant'
import '../styles/pages/platform.css'

function AccountPanel({
  desk,
  market,
  values,
  at,
  state,
  controls,
  children,
}: {
  desk: Account
  market: string
  values: [string, string | number][]
  at?: number
  state: string
  controls?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="pf-account" data-desk={desk} aria-label={desk + ' account'}>
      <div className="pf-pair">
        <h2>{desk}</h2>
        <span className="pf-state" data-ok={!!at}>
          {at ? state : 'Reconnecting'}
        </span>
      </div>
      <span>{market}</span>
      {at ? (
        <dl>
          {values.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p role="status">Waiting for current Paper data. Controls are unavailable.</p>
      )}
      <div className="pf-pair pf-controls">
        {children}
        {at && controls}
      </div>
      <small>{at ? 'Updated ' + clock(at) + ' IST' : 'Snapshot unavailable'}</small>
    </section>
  )
}

/** One total for the IST day across the four desks, from the same book the Journal and Performance pages read. */
function TodayRow({ now }: { now: number }) {
  const date = istDate(now)
  const book = useBook({ from: date, to: date, limit: 1 })
  const all = book.data ? combined(book.data.desks) : null
  const stale = book.isError || (book.dataUpdatedAt > 0 && now - book.dataUpdatedAt > 60_000)
  return (
    <section className="pf-today" aria-label="Today across all desks">
      <div>
        <span>Today · IST · all desks</span>
        <b className={!all ? '' : all.net > 0 ? 'gain' : all.net < 0 ? 'loss' : ''}>
          {all ? fmtPnlUsd(all.net) : book.isError ? 'Unavailable' : '…'}
        </b>
        <small>
          {all
            ? `${all.closed} closed · ${all.wins} won · fees $${fmtMoney(all.fees, 2)}` +
              (all.missing.length ? ` · without ${all.missing.join(', ')}` : '') +
              (stale ? ' · not updating' : '')
            : 'Net after fees, USDC counted as USD'}
        </small>
      </div>
      {book.data?.desks.map((d) => (
        <div key={d.desk}>
          <span>{deskName[d.desk]}</span>
          <b className={!d.ok ? '' : d.net > 0 ? 'gain' : d.net < 0 ? 'loss' : ''}>
            {d.ok ? fmtPnlUsd(d.net) : 'Unavailable'}
          </b>
          <small>{d.ok ? `${d.closed} closed · ${d.wins} won` : 'Not in the total'}</small>
        </div>
      ))}
      <nav>
        <Link to="/book/journal">Journal ↗</Link>
        <Link to="/book/performance">Performance ↗</Link>
      </nav>
    </section>
  )
}

export default function Platform() {
  useEffect(() => {
    document.title = 'Paper platform · VN EDGE'
  }, [])
  const now = useNow()
  const ethView = useDeskSnapshot('eth', now).view
  const solView = useDeskSnapshot('solana', now).view
  const eth = ethView?.desk === 'eth' ? ethView : null
  const sol = solView?.desk === 'solana' && solView.mode === 'paper' ? solView : null
  const spot = sol?.paper
  const meme = useMemeSnapshot(now)
  const m = meme.data
  const holdings = usePositions(),
    limits = useRisk(),
    feed = useHealth(),
    stats = useStats()
  const positions =
    eth && holdings.isSuccess && now - holdings.dataUpdatedAt < 15000
      ? holdings.data.filter((p) => p.symbol === 'ETHUSD' && p.qtyOpen > 0)
      : null
  const risk = eth && limits.isSuccess && now - limits.dataUpdatedAt < 15000 ? limits.data : null
  const wallet = risk?.ethPortfolio
  const trendView = useQuery({
    queryKey: ['trend-paper'],
    queryFn: ({ signal }) => api.deskTrend(signal),
    refetchInterval: 5000,
    retry: false,
  })
  // The service publishes every 5 s; older than 30 s is shown as reconnecting, not as current.
  const trend = trendView.data && now - trendView.data.at < 30_000 ? trendView.data : null
  const limited = risk?.day?.tripped || risk?.week?.tripped || !!risk?.drawdownLock?.locked
  const allocations = useEthAllocations(!!eth).data?.rows
  // Frames where at least one assigned scanner may still place an entry.
  const entering = allocations && ETH_SCALPING_FRAMES.filter((f) => frameEntryState(allocations, f)?.open)
  const floor = useConfig().data?.ethScannerPaper?.minMarginUsd
  const unfunded = wallet != null && floor != null && wallet.available + 1e-8 < floor
  const connected = feed.isSuccess && feed.data.feed.connected && now - feed.dataUpdatedAt < 50000
  const live = m?.symbols.filter((x) => m.quotes[x] && meme.now - m.quotes[x].at < 15000).length
  const rows = activity(eth, positions, m, sol)
  const [tab, select] = useState<keyof typeof rows>('Signals')
  const [desk, scope] = useState('All')
  const [tf, frame] = useState('All')
  const [search, find] = useState('')
  const [count, more] = useState(20)
  const visible = rows[tab].filter(
    (r) =>
      (desk === 'All' || desk === r.desk) &&
      (tf === 'All' || tf === r.tf) &&
      [r.symbol, r.scanner, r.status, r.value, r.side]
        .join(' ')
        .toLowerCase()
        .includes(search.trim().toLowerCase()),
  )
  const unknown = [
    !eth || !positions || !risk ? 'ETH' : '',
    !m ? 'Meme' : '',
    !spot ? 'Solana' : '',
    !trend ? 'Trend' : '',
  ].filter(Boolean)
  return (
    <main className="pf eth-only-main">
      <div className="pf-body">
        <div className="pf-pair pf-heading">
          <div>
            <h1>Paper platform</h1>
            <p>Four independent accounts. ETH and Scalper share one balance.</p>
          </div>
          <div className="pf-shortcuts">
            <Link to="/eth-scalping/scanners">Scanners</Link>
            <Link to="/eth-scalping/chart">Vela chart</Link>
            <Link to="/eth-scalping/operations">Operations</Link>
          </div>
        </div>
        <div className="pf-accounts">
          <AccountPanel
            desk="ETH"
            market="ETHUSD · Delta India scalper"
            at={eth?.at}
            state={
              !connected
                ? 'Feed unavailable'
                : !risk
                  ? 'Checking risk'
                  : risk.halted || limited
                    ? 'Entries paused'
                    : unfunded
                      ? 'Entries blocked · margin'
                      : entering && entering.length < ETH_SCALPING_FRAMES.length
                        ? entering.length
                          ? 'Auto entries · ' + entering.join(', ') + ' only'
                          : 'No frame can enter'
                        : 'Auto entries'
            }
            values={[
              ['Wallet', usd(wallet?.wallet)],
              ['Available', usd(wallet?.available)],
              [
                'Realized net',
                stats.isSuccess && now - stats.dataUpdatedAt < 50000 ? usd(stats.data.closedPnl) : '—',
              ],
              ['Open', positions?.length ?? '—'],
            ]}
            controls={
              risk && connected && <DeskControl desk="ETH" paused={risk.halted} limited={!!limited} />
            }
          >
            <Link to="/eth-scalping">ETH Scalper ↗</Link>
            <Link to="/eth-scalping/account">Account ↗</Link>
          </AccountPanel>
          <AccountPanel
            desk="Meme"
            market={
              m
                ? live + ' / ' + m.symbols.length + ' quotes · Delta India perpetuals'
                : 'Delta India perpetuals'
            }
            at={m?.at}
            state={
              m?.paused
                ? 'Entries paused'
                : !live || live !== m?.symbols.length
                  ? 'Partial feed'
                  : m.errors.length
                    ? `Auto entries · ${m.errors.length} data ${m.errors.length === 1 ? 'retry' : 'retries'}`
                    : 'Auto entries'
            }
            values={
              m
                ? [
                    ['Cash', usd(m.cash)],
                    ['Available', usd(m.available)],
                    ['Realized net', usd(m.net)],
                    ['Open / pending', m.positions.length + ' / ' + m.pending],
                  ]
                : []
            }
            controls={m && <DeskControl desk="Meme" paused={m.paused} />}
          >
            <Link to="/desks/meme">Meme terminal ↗</Link>
          </AccountPanel>
          <AccountPanel
            desk="Solana"
            market={
              sol
                ? 'Raydium spot · ' +
                  sol.rows.length +
                  (sol.rows.length === 1 ? ' checked pool' : ' checked pools')
                : 'Raydium spot · USDC'
            }
            at={spot ? sol?.at : undefined}
            state={
              spot?.paused
                ? 'Entries paused'
                : spot?.pending
                  ? 'Order pending'
                  : spot?.unpriced
                    ? 'Unpriced'
                    : 'Auto entries'
            }
            values={
              spot && sol
                ? [
                    ['Cash', usdc(spot.cash)],
                    ['Eligible pools', sol.rows.filter((r) => r.gate === 'Candidate').length],
                    ['Realized net', usdc(spot.net)],
                    ['Open / pending', Number(!!spot.entry) + ' / ' + Number(!!spot.pending)],
                  ]
                : []
            }
            controls={
              spot && (
                <DeskControl
                  desk="Solana"
                  paused={spot.paused}
                  entrySlot={spot.pending ? undefined : spot.entry?.slot}
                />
              )
            }
          >
            <Link to="/desks/solana">Solana terminal ↗</Link>
          </AccountPanel>
          <AccountPanel
            desk="Trend"
            market={
              'Daily breakout · ' +
              (trend ? trend.rows.length + ' Delta India perpetuals' : 'Delta India perpetuals')
            }
            at={trend?.at}
            state={
              trend && trend.rows.some((r) => r.blocked)
                ? 'Auto entries · ' + trend.rows.filter((r) => r.blocked).length + ' coins blocked'
                : 'Auto entries'
            }
            values={
              trend
                ? [
                    ['Balance', usd(trend.balance)],
                    ['Equity', trend.equity == null ? '—' : usd(trend.equity)],
                    ['Realized net', usd(trend.net)],
                    ['Open', trend.positions.length],
                  ]
                : []
            }
          >
            <Link to="/desks/trend">Trend desk ↗</Link>
          </AccountPanel>
        </div>
        <TodayRow now={now} />
        {unknown.length > 0 && (
          <div className="pf-warn" role="status">
            Partial view · Waiting for {unknown.join(', ')} data. Missing balances and positions stay unknown.
          </div>
        )}
        {m && <MemeQuant data={m} now={meme.now} />}
        <section className="pf-activity" aria-label="Paper activity">
          <div className="pf-tools pf-pair">
            <div className="pf-tabs">
              {(['Signals', 'Positions', 'Journal'] as const).map((k) => (
                <button
                  key={k}
                  aria-pressed={tab === k}
                  onClick={() => {
                    select(k)
                    more(20)
                  }}
                >
                  {k}
                </button>
              ))}
            </div>
            <div className="pf-filter">
              <select
                aria-label="Filter account"
                value={desk}
                onChange={(e) => {
                  scope(e.target.value)
                  more(20)
                }}
              >
                {['All', 'ETH', 'Meme', 'Solana'].map((v) => (
                  <option key={v} value={v}>
                    {v === 'All' ? 'All accounts' : v}
                  </option>
                ))}
              </select>
              <select
                aria-label="Filter timeframe"
                value={tf}
                onChange={(e) => {
                  frame(e.target.value)
                  more(20)
                }}
              >
                {['All', ...frames, 'Spot'].map((v) => (
                  <option key={v} value={v}>
                    {v === 'All' ? 'All frames' : v}
                  </option>
                ))}
              </select>
              <input
                type="search"
                aria-label="Search activity"
                value={search}
                onChange={(e) => {
                  find(e.target.value)
                  more(20)
                }}
                placeholder="Symbol, scanner or reason"
              />
            </div>
          </div>
          <div className="pf-caption">
            {Math.min(count, visible.length)} of {visible.length} ·{' '}
            {tab === 'Journal'
              ? 'Recent confirmed Paper fills · Fees shown per fill, net on final exit'
              : tab === 'Signals'
                ? 'Recent scanner decisions and current Solana pool checks'
                : 'Current Paper holdings'}{' '}
            · IST
          </div>
          <div className="pf-grid pf-labels">
            <span>Account / market</span>
            <span>Time</span>
            <span>Scanner</span>
            <span>Side</span>
            <span>{tab === 'Signals' ? 'Decision' : 'Status'}</span>
            <span>
              {tab === 'Journal'
                ? 'Fill and costs'
                : tab === 'Positions'
                  ? 'Entry and protection'
                  : 'Reading'}
            </span>
          </div>
          {visible.slice(0, count).map((r) => (
            <details className="pf-row" data-desk={r.desk} key={r.key}>
              <summary className="pf-grid">
                <span>
                  <b>{r.symbol}</b>
                  <small>
                    {r.desk} · {r.tf}
                  </small>
                </span>
                <span>{clock(r.at)}</span>
                <span>{r.scanner}</span>
                <span
                  className={r.side === 'scan' ? '' : ['buy', 'long'].includes(r.side) ? 'pf-up' : 'pf-down'}
                >
                  {r.side.toUpperCase()}
                </span>
                <strong>{r.status}</strong>
                <span>{r.value}</span>
              </summary>
              <div className="pf-detail">
                {r.notes.map((n, i) => (
                  <span key={i}>{n}</span>
                ))}
                <div className="pf-shortcuts">
                  <Link to={r.path}>
                    {r.desk === 'Solana' ? 'Pool evidence' : r.desk === 'ETH' ? 'Vela chart' : 'Meme chart'} ↗
                  </Link>
                  {r.trade && <Link to={r.trade}>Trade details ↗</Link>}
                </div>
              </div>
            </details>
          ))}
          {!visible.length && (
            <p className="pf-empty">
              No matching {tab === 'Journal' ? 'fills' : tab.toLowerCase()} in the available data.
            </p>
          )}
          {visible.length > count && (
            <button className="btn pf-more" onClick={() => more(count + 30)}>
              Show more
            </button>
          )}
        </section>
      </div>
    </main>
  )
}
