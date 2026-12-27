import { MemeQuant } from '../components/MemeQuant'
import { useMemeSnapshot } from '../api/paperFeeds'
import { fmtPct, fmtUsd as money } from '../lib/format'
import type { Vela } from '@luxalgo/vela'
import { useState, useEffect, useMemo } from 'react'
import { useQuery, useMutation } from '@tanstack/react-query'
import { useSearchParams, useLocation } from 'react-router-dom'
import { frames, type Bar, type Frame, type Desk, type Reading } from '../../../shared/meme'
import { VelaChart } from '../chart/VelaChart'
import { memeAverages, memeFillMarks } from '../chart/memeOverlay'
import { api } from '../api/client'
import { useNow } from '../lib/useNow'
import { useCanTrade } from '../auth/AuthGate'
import '../styles/pages/memeDesk.css'

const price = (x: number) => Number(x.toPrecision(6)).toLocaleString('en-US', { maximumFractionDigits: 10 })
const volume = (x: number) =>
  x.toLocaleString('en-US', {
    notation: 'compact',
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 1,
  })
const at = (t: number) => new Date(t).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata' })
const coin = (s: string) => s.replace(/USD$/, '')
const tone = (x: number) => (x > 0 ? 'mm-up' : x < 0 ? 'mm-down' : '')
const series = (xs: number[], w: number, h: number) => {
  const lo = Math.min(...xs),
    span = Math.max(...xs) - lo
  return xs
    .map((p, i) => (i * w) / (xs.length - 1) + ',' + (span ? h - ((p - lo) * h) / span : h / 2))
    .join(' ')
}
function Trace({ xs }: { xs: number[] }) {
  if (xs.length < 2) return <span>—</span>
  return (
    <svg
      className={'mm-trace ' + tone(xs.at(-1)! - xs[0])}
      viewBox="0 -3 86 30"
      aria-hidden="true"
      preserveAspectRatio="none"
    >
      <polyline
        points={series(xs, 86, 24)}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  )
}
function CandleReadout({ chart, bars }: { chart: Vela | null; bars: Bar[] }) {
  const [time, setTime] = useState<number | null>(null)
  const [zoomed, zoom] = useState(false)
  useEffect(() => chart?.renderer.onCrosshairMove((e) => setTime(e.ohlc?.time ?? null)), [chart])
  const b = bars.find((x) => x.time === time) ?? bars.at(-1)!
  return (
    <div className="mm-ohlc">
      <span>{at(b.time).slice(0, 5)} IST</span>
      <span>O {price(b.open)}</span>
      <span>H {price(b.high)}</span>
      <span>L {price(b.low)}</span>
      <span className={tone(b.close - b.open)}>C {price(b.close)}</span>
      <button
        disabled={!chart}
        onClick={() => {
          const from = (zoomed ? bars[0] : (bars.at(-32) ?? bars[0])).time
          chart?.setVisibleRange({ from, to: bars.at(-1)!.time })
          zoom(!zoomed)
        }}
      >
        {zoomed ? 'Show more' : 'Zoom in'}
      </button>
    </div>
  )
}

function Chart({ row, desk, compact = false }: { row: Reading; desk: Desk; compact?: boolean }) {
  const { symbol, tf } = row
  const [chart, setChart] = useState<Vela | null>(null)
  const q = useQuery({
    queryKey: ['meme-candles', symbol, tf, row.at],
    queryFn: async ({ signal }) => {
      const { bars } = await api.memeBars(symbol, tf, signal)
      // The desk and its candle file can advance on different HTTP requests.
      if (!bars.length || bars.at(-1)!.time + parseInt(tf) * 60000 !== row.at)
        throw Error('Candle snapshot changed')
      return bars
    },
    staleTime: 60000,
    gcTime: 65000,
    retry: 1,
    refetchInterval: (query) => (query.state.status === 'error' ? 4000 : false),
  })
  const bars = q.data
  const marks = useMemo(
    () => (bars && !compact ? memeFillMarks(desk.fills, symbol, tf, bars) : undefined),
    [bars, compact, desk.fills, symbol, tf],
  )
  return (
    <section className="mm-panel mm-chart">
      <header>
        <h2>
          {compact && <small>Compare </small>}
          {symbol} <small>· {tf}</small>
        </h2>
        <b>{price(row.price)}</b>
        <span className={tone(row.move)}>{fmtPct(row.move, 2, true)} / 5 bars</span>
        <div className="mm-key">
          <span style={{ color: '#ffbe57' }}>━ EMA 9</span>
          <span style={{ color: '#6eafff' }}>━ EMA 21</span>
        </div>
      </header>
      {bars ? (
        <div role="region" aria-label={`Vela chart · ${symbol} · ${tf} closed candles`}>
          {!compact && <CandleReadout chart={chart} bars={bars} />}
          <VelaChart
            onChartReady={setChart}
            symbol={symbol}
            tf={tf}
            height={compact ? 220 : 400}
            snapshot={{ bars, timezone: 'Asia/Kolkata', indicator: memeAverages }}
            marks={marks}
          />
        </div>
      ) : (
        <div className="mm-empty">Waiting for matching candles…</div>
      )}
      {!compact && (
        <footer>
          <span>↑ ↓ EMA crosses</span>
          <span>E · Entry</span>
          <span>X · Exit</span>
          <span>Vela · Closed through {at(row.at)} IST</span>
        </footer>
      )}
    </section>
  )
}
function Diagnostics({ r }: { r: Reading }) {
  const metrics: [string, number][] = [
    ['Momentum', r.momentum],
    ['Liquidity', r.liquidity],
    ['Risk', r.risk],
  ]
  return (
    <section className="mm-panel mm-diagnostics">
      <div className="mm-bars">
        {metrics.map(([k, n]) => (
          <div key={k}>
            <span>{k}</span>
            <b>{Math.round(n)}</b>
            <meter min="0" max="100" value={n} aria-label={k} />
          </div>
        ))}
      </div>
      <div className="mm-stats">
        {[
          ['RSI 14', r.rsi.toFixed(1)],
          ['Rel. volume', r.relative.toFixed(2) + '×'],
          ['Spread', r.spread.toFixed(1) + ' bp'],
          ['Imbalance', fmtPct(r.imbalance * 100, 2, true)],
          ['ATR 14', price(r.atr)],
          ['MACD', price(r.macd)],
        ].map(([k, n]) => (
          <div key={k}>
            <small>{k}</small>
            <strong>{n}</strong>
          </div>
        ))}
      </div>
    </section>
  )
}

type PickMarket = (symbol: string, tf: Frame) => void
type Command = (action: 'close' | 'pause' | 'resume', id?: string) => void
function Journal({
  desk,
  pick,
  command,
  busy,
  now,
}: {
  desk: Desk
  pick: PickMarket
  command?: Command
  busy: boolean
  now: number
}) {
  const [tab, setTab] = useState('Positions')
  const [confirm, setConfirm] = useState('')
  const [filter, setFilter] = useState('All scanners')
  const names = ['EMA 9/21', 'Momentum', 'Liquidity', 'Band reclaim']
  const cols =
    tab === 'Results'
      ? ['Scanner', 'Frame', 'Side', 'Entries', 'Closed', 'Win rate', 'Fees', 'Waivers', 'Realized net']
      : tab === 'Positions'
        ? ['Contract', 'Setup', 'Contracts', 'Entry', 'Stop / Target', 'Margin', 'Est. open P&L', 'Action']
        : tab === 'Fills'
          ? ['Contract', 'Setup', 'Time IST', 'Fill', 'Contracts', 'Depth', 'Margin', 'Fees', 'Net']
          : ['Contract', 'Scanner', 'Time IST', 'Score', 'Decision']
  const visible = (x: { scanner: string }) => filter === 'All scanners' || x.scanner === filter
  const market = (x: { symbol: string; tf: Frame; side: string }) => (
    <button
      className="mm-pick"
      onClick={() => {
        pick(x.symbol, x.tf)
        document.getElementById('meme-chart')?.scrollIntoView({ block: 'nearest' })
      }}
    >
      {coin(x.symbol)} · {x.tf} <span className={x.side === 'long' ? 'mm-up' : 'mm-down'}>{x.side}</span>
    </button>
  )
  const rows =
    tab === 'Results'
      ? (desk.totals ?? [])
          .filter(visible)
          .sort((a, b) => b.net - a.net || b.closed - a.closed || a.scanner.localeCompare(b.scanner))
          .map((r) => (
            <tr key={[r.scanner, r.tf, r.side].join('/')}>
              <td data-label={cols[0]}>{r.scanner}</td>
              <td data-label={cols[1]}>{r.tf}</td>
              <td data-label={cols[2]} className={r.side === 'long' ? 'mm-up' : 'mm-down'}>
                {r.side}
              </td>
              <td data-label={cols[3]}>{r.entries}</td>
              <td data-label={cols[4]}>{r.closed}</td>
              <td data-label={cols[5]}>{r.closed ? fmtPct((100 * r.wins) / r.closed, 1) : '—'}</td>
              <td data-label={cols[6]}>{money(r.fees, 4)}</td>
              <td data-label={cols[7]}>{r.waived}</td>
              <td data-label={cols[8]} className={tone(r.net)}>
                {r.closed ? money(r.net) : '—'}
              </td>
            </tr>
          ))
      : tab === 'Positions'
        ? desk.positions.filter(visible).map((p) => {
            const q = desk.quotes[p.symbol],
              long = p.side === 'long',
              v =
                q && now - q.at < 15000
                  ? (long ? q.bid - p.entry : p.entry - q.ask) * p.qty * p.asset.cv - p.fee
                  : null
            return (
              <tr key={p.id}>
                <td data-label={cols[0]}>{market(p)}</td>
                <td data-label={cols[1]}>{p.scanner}</td>
                <td data-label={cols[2]}>{p.qty}</td>
                <td data-label={cols[3]}>{price(p.entry)}</td>
                <td data-label={cols[4]}>
                  <span className="mm-down">{price(p.stop)}</span> /{' '}
                  <span className="mm-up">{price(p.target)}</span>
                </td>
                <td data-label={cols[5]}>
                  {money(p.margin)} · {p.leverage}×
                </td>
                <td data-label={cols[6]} className={tone(v ?? 0)}>
                  {v === null ? 'Stale' : money(v)}
                </td>
                <td data-label={cols[7]}>
                  {p.intent ? (
                    p.intent.reason + ' pending'
                  ) : !command ? (
                    'View only'
                  ) : confirm === p.id ? (
                    <>
                      <button
                        disabled={busy}
                        onClick={() => {
                          command('close', p.id)
                          setConfirm('')
                        }}
                      >
                        Confirm close
                      </button>{' '}
                      <button onClick={() => setConfirm('')}>Cancel</button>
                    </>
                  ) : (
                    <button disabled={busy} onClick={() => setConfirm(p.id)}>
                      Close
                    </button>
                  )}
                </td>
              </tr>
            )
          })
        : tab === 'Fills'
          ? desk.fills.filter(visible).map((f) => (
              <tr key={f.order}>
                <td data-label={cols[0]}>{market(f)}</td>
                <td data-label={cols[1]}>
                  {f.scanner} · {f.reason}
                </td>
                <td data-label={cols[2]}>{at(f.time)}</td>
                <td data-label={cols[3]}>{price(f.price)}</td>
                <td data-label={cols[4]}>{f.qty}</td>
                <td data-label={cols[5]} title={'Delta depth at ' + at(f.exchange) + ' IST'}>
                  {f.levels} lvl · {f.time - f.ready} ms
                </td>
                <td data-label={cols[6]}>
                  {money(f.margin)} · {f.leverage}×
                </td>
                <td data-label={cols[7]}>{f.waived ? 'Waived' : '$' + f.fee.toFixed(4)}</td>
                <td data-label={cols[8]} className={tone(f.net ?? 0)}>
                  {f.net === null ? '—' : money(f.net)}
                </td>
              </tr>
            ))
          : desk.signals.filter(visible).map((s) => (
              <tr key={s.id}>
                <td data-label={cols[0]}>{market(s)}</td>
                <td data-label={cols[1]}>{s.scanner}</td>
                <td data-label={cols[2]}>{at(s.at)}</td>
                <td data-label={cols[3]}>{Math.round(s.score)}</td>
                <td data-label={cols[4]} className={s.status === 'Filled' ? 'mm-up' : ''}>
                  {s.status}
                </td>
              </tr>
            ))
  return (
    <section className="mm-panel mm-journal" aria-label="Meme trade journal">
      <header>
        <div className="mm-switch">
          {['Positions', 'Fills', 'Signals', 'Results'].map((n) => (
            <button
              key={n}
              aria-pressed={tab === n}
              onClick={() => {
                setTab(n)
                setConfirm('')
              }}
            >
              {n}
              {n === 'Positions' ? ' ' + desk.positions.length : ''}
            </button>
          ))}
        </div>
        <select aria-label="Filter by scanner" value={filter} onChange={(e) => setFilter(e.target.value)}>
          {['All scanners', ...names].map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
      </header>
      {rows.length ? (
        <div className="mm-scroll">
          <table>
            <caption className="sr-only">Meme Paper table</caption>
            <thead>
              <tr>
                {cols.map((c) => (
                  <th key={c}>{c}</th>
                ))}
              </tr>
            </thead>
            <tbody>{rows}</tbody>
          </table>
        </div>
      ) : (
        <div className="mm-empty">No matching {tab.toLowerCase()}.</div>
      )}
      <footer>
        {tab === 'Positions'
          ? 'Open P&L uses the best exit quote less entry fees. Final fills depend on available depth.'
          : tab === 'Fills'
            ? 'Latest 100 fills · Depth shows levels used and time since the order became eligible.'
            : tab === 'Results'
              ? 'All recorded Meme Paper fills by scanner, frame and side. Win rate and net use closed trades. Fees include open entries.'
              : 'Latest 160 decisions · Each contract can hold one position at a time.'}
      </footer>
    </section>
  )
}

export default function MemeDesk() {
  useEffect(() => {
    document.title = 'Meme Paper · VN EDGE'
  }, [])
  const { state } = useLocation()
  const [params, setParams] = useSearchParams()
  const [search, find] = useState('')
  const [sort, setSort] = useState('Score')
  const allowed = useCanTrade(),
    clock = useNow()
  const q = useMemeSnapshot(clock)
  const m = useMutation({
    mutationFn: ({ action, id }: { action: 'pause' | 'resume' | 'close'; id?: string }) =>
      api.memeControl(action, id),
    onSuccess: async () => {
      await q.refetch()
    },
  })
  const d = q.data
  const now = q.now
  const tf = frames.find((f) => f === params.get('tf')) ?? '5m'
  const pick: PickMarket = (symbol, tf) => setParams({ symbol, tf }, { replace: true, state })
  if (!d)
    return (
      <main className="mm">
        <h1>Meme Paper</h1>
        <div role="status" className="mm-panel mm-empty">
          {q.isLoading
            ? 'Connecting to Delta India…'
            : 'Live view unavailable. Controls disabled while reconnecting.'}
        </div>
      </main>
    )
  const command: Command | undefined = allowed ? (action, id) => m.mutate({ action, id }) : undefined
  const fresh = (r: Reading) => now - r.at < parseInt(r.tf) * 60000 + 30000
  const current = d.rows.filter((r) => r.tf === tf && fresh(r))
  const scores = new Map(current.map((r) => [r.symbol, r]))
  const rank = (r?: Reading) =>
    !r
      ? -Infinity
      : sort === 'Liquidity'
        ? r.liquidity
        : sort === 'Momentum'
          ? r.momentum
          : sort === 'Low risk'
            ? -r.risk
            : sort === 'Volume'
              ? r.volume
              : r.score
  const ordered = d.symbols
    .slice()
    .sort((a, b) => rank(scores.get(b)) - rank(scores.get(a)) || a.localeCompare(b))
  const requested = params.get('symbol')
  const symbol =
    requested && d.symbols.includes(requested)
      ? requested
      : d.symbols.includes('DOGEUSD')
        ? 'DOGEUSD'
        : ordered[0]
  const row = scores.get(symbol)
  const compare = scores.get(symbol !== 'DOGEUSD' ? 'DOGEUSD' : (ordered.find((s) => s !== symbol) ?? ''))
  const quoted = d.quotes[symbol],
    quote = quoted && now - quoted.at < 15000 ? quoted : null
  const coverage = d.rows.filter(fresh).length
  const live = d.symbols.filter((s) => d.quotes[s] && now - d.quotes[s].at < 15000).length
  const ok = live > 0 && live === d.symbols.length && now - d.productsAt < 600000
  const numbers = [
    ['Cash', money(d.cash)],
    ['Available', money(d.available)],
    ['Realized net', money(d.net)],
    ['Fees paid', money(d.fees)],
    ['Win rate', d.closed ? ((100 * d.wins) / d.closed).toFixed(1) + '%' : '—'],
    ['Closed', d.closed],
  ]
  const matching = ordered.filter((s) => s.includes(search.trim().toUpperCase()))
  return (
    <main className="mm">
      <div className="mm-top">
        <div>
          <small className="mm-eyebrow">DELTA INDIA / PERPETUALS</small>
          <h1>
            Meme Paper{' '}
            <span className={'mm-dot ' + (ok ? 'mm-up' : 'mm-down')}>{ok ? 'Live' : 'Partial feed'}</span>
          </h1>
        </div>
        <div className="mm-actions">
          <span>
            {live}/{d.symbols.length} quotes · {coverage}/{5 * d.symbols.length} scans · {at(d.at)} IST
          </span>
          <span>
            {d.positions.length} open · {d.pending} pending
          </span>
          <b>{d.paused ? 'Entries paused' : 'Auto entries on'}</b>
          {command && (
            <button disabled={m.isPending} onClick={() => command(d.paused ? 'resume' : 'pause')}>
              {d.paused ? 'Resume entries' : 'Pause entries'}
            </button>
          )}
        </div>
      </div>
      {m.isError && (
        <div className="mm-warn" role="alert">
          Could not confirm this action. Check the latest positions before retrying.
        </div>
      )}
      {d.paused && <div className="mm-warn">Entries are paused. Existing stops and exits remain active.</div>}
      {(!ok || d.errors.length > 0) && (
        <div className="mm-warn">
          {d.errors.join(' · ') || 'Waiting for fresh Delta quotes and contracts.'}
        </div>
      )}
      <div className="mm-panel mm-stats mm-portfolio">
        {numbers.map(([k, value]) => (
          <div key={k}>
            <small>{k}</small>
            <strong className={k === 'Realized net' ? tone(d.net) : ''}>{value}</strong>
          </div>
        ))}
      </div>
      <MemeQuant data={d} now={now} />
      <div className="mm-tools" id="meme-chart">
        <select value={symbol ?? ''} aria-label="Chart contract" onChange={(e) => pick(e.target.value, tf)}>
          {d.symbols.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        <span className="mm-quote">
          {quote ? (
            <>
              <span className="mm-up">{price(quote.bid)}</span> /{' '}
              <span className="mm-down">{price(quote.ask)}</span> bid / ask
            </>
          ) : (
            'Awaiting quote'
          )}
        </span>
        <div className="mm-switch">
          {frames.map((f) => (
            <button aria-pressed={tf === f} key={f} onClick={() => pick(symbol, f)}>
              {f}
            </button>
          ))}
        </div>
      </div>
      <div className="mm-deck">
        <div className="mm-charts">
          {row ? (
            <>
              <Chart key={row.symbol + tf} row={row} desk={d} />
              <Diagnostics r={row} />
            </>
          ) : (
            <div className="mm-panel mm-empty">
              Waiting for verified {symbol} {tf} candles…
            </div>
          )}
          {compare && <Chart key={compare.symbol + tf} row={compare} desk={d} compact />}
        </div>
        <section className="mm-panel mm-ranking" aria-label="Market rankings">
          <header>
            <h2>
              Market ranks <small>{matching.length}</small>
            </h2>
            <input
              type="search"
              placeholder="Find coin"
              aria-label="Find coin"
              value={search}
              onChange={(e) => find(e.target.value)}
            />
            <select aria-label="Rank by" value={sort} onChange={(e) => setSort(e.target.value)}>
              {['Score', 'Momentum', 'Liquidity', 'Low risk', 'Volume'].map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </header>
          <div className="mm-cols">
            <span>Coin</span>
            <span>24 bars</span>
            <span>5 bars</span>
            <span>Vol 24h</span>
            <span>Risk</span>
            <span>Score</span>
          </div>
          <div className="mm-list">
            {matching.map((s) => {
              const r = scores.get(s)
              return (
                <button key={s} className="mm-cols" aria-pressed={s === symbol} onClick={() => pick(s, tf)}>
                  <b>
                    {coin(s)}
                    {d.positions.some((p) => p.symbol === s) && <sup title="Open position"> ●</sup>}
                  </b>
                  {r ? (
                    <>
                      <Trace xs={r.spark ?? []} />
                      <span className={tone(r.move)}>{fmtPct(r.move, 2, true)}</span>
                      <span>{volume(r.volume)}</span>
                      <span className={r.risk > 65 ? 'mm-down' : ''}>{Math.round(r.risk)}</span>
                      <span className="mm-score">
                        {Math.round(r.score)}
                        <meter value={r.score} min="0" max="100" aria-label={'Score for ' + s} />
                      </span>
                    </>
                  ) : (
                    <span>Waiting</span>
                  )}
                </button>
              )
            })}
            {!matching.length && <div className="mm-empty">No matching Delta contracts.</div>}
          </div>
        </section>
      </div>
      <Journal desk={d} pick={pick} command={command} busy={m.isPending} now={now} />
      <section className="mm-panel mm-matrix">
        <header>
          <h2>{coin(symbol)} scanner matrix</h2>
          <small>Last closed bar on each timeframe</small>
        </header>
        <div className="mm-scroll">
          <table>
            <caption className="sr-only">Meme Paper table</caption>
            <thead>
              <tr>
                <th>Scanner</th>
                {frames.map((f) => (
                  <th key={f}>{f}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {['EMA 9/21', 'Momentum', 'Liquidity', 'Band reclaim'].map((name) => (
                <tr key={name}>
                  <td>{name}</td>
                  {frames.map((f) => {
                    const rr = d.rows.find((a) => a.symbol === symbol && a.tf === f && fresh(a)),
                      t = rr?.triggers.find((t) => t.scanner === name)
                    return (
                      <td key={f}>
                        <button
                          title={f + ' · ' + name + ' · ' + (t ? t.side : rr ? 'Watching' : 'Waiting')}
                          className={t ? (t.side === 'long' ? 'mm-up' : 'mm-down') : ''}
                          aria-pressed={tf === f}
                          onClick={() => pick(symbol, f)}
                        >
                          <span className="mm-state-name">{t ? t.side : rr ? 'Watching' : 'Waiting'}</span>
                          <span className="mm-state-dot" aria-hidden="true">
                            {t ? (t.side === 'long' ? '▲' : '▼') : rr ? '•' : '—'}
                          </span>
                        </button>
                      </td>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <details>
          <summary>Scanner rules and Paper limits</summary>
          <p>
            Each closed candle with volume can trigger an EMA 9/21 cross, a 12-bar momentum breakout, a volume
            surge with order-book imbalance, or a reversal after sweeping a range and Bollinger band. Rank
            combines momentum strength and liquidity with a risk deduction. Scores describe current
            conditions.
          </p>
          <p>
            The separate $1,000 Paper account uses 5× leverage and $50–$100 per trade. Each stop sits one tick
            beyond the last five candles. Planned risk is capped at 1% per trade and 5% combined. Exits target
            2R, the stop or 12 bars. A maximum of 10 positions can be open. New entries stop below $700 cash.
            Fills require fresh full-size depth after 750 ms. Slippage can increase losses.
          </p>
          <p>
            Fees use the product taker rate plus 18% tax. The simulation assumes enrollment in the scalper
            offer. Eligible exits within 15 minutes are waived. Funding and liquidation are excluded. No real
            orders are sent.
          </p>
        </details>
      </section>
    </main>
  )
}
