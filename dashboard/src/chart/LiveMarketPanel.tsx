import '../styles/market.css'
import { useEffect, useState } from 'react'
import { fmtPrice } from '../lib/format'
import {
  buyShare,
  compact,
  gapBps,
  spreadBps,
  windowLabel,
  type Ladder,
  type TradePrint,
  type VenueView,
} from './liveMarket'
import { ageLabel, type Band } from './densities'
import { useLevelGrade, useNow, type LevelGrade } from './densityFeed'
import { useBinanceFutures, useDeltaIndia } from './venueFeeds'

const STATUS: Record<VenueView['status'], string> = {
  connecting: 'Connecting…',
  live: 'Live',
  stale: 'Stale',
  unavailable: 'Unavailable',
}

const SHORT: Record<Band, string> = { small: 'S', medium: 'M', large: 'L' }

/**
 * The nearest levels of each side. With `grade`, a level is flagged by its density band (S, M, L) and, when the
 * densities feed has seen it rest, its age; without one (no volume, so no base), by the ladder's own "large" test.
 */
export function LadderView({ ladder, grade }: { ladder: Ladder; grade?: LevelGrade | null }) {
  const now = useNow(grade ? 5_000 : 0)
  const row = (side: 'ask' | 'bid', l: Ladder['bids'][number]) => {
    const g = grade?.(side, l.price, l.value) ?? null
    const big = g ? g.band !== null : l.large
    const age = g?.age ? ageLabel(g.age, now) : null
    return (
      <tr
        key={`${side}${l.price}`}
        className={`lm-${side}${big ? ' lm-large' : ''}${g?.band ? ` lm-${g.band}` : ''}`}
      >
        <td className="mono">{fmtPrice(l.price)}</td>
        <td className="mono lm-size">
          <i style={{ width: `${Math.max(2, l.bar * 100)}%` }} aria-hidden />
          <span>{compact(l.value)}</span>
        </td>
        <td
          className="lm-flag"
          title={g?.band ? `${g.band} density${age ? `, resting ${age}` : ''}` : undefined}
        >
          {g ? (
            g.band ? (
              <span className={`dn-band dn-${g.band}`}>{SHORT[g.band]}</span>
            ) : (
              ''
            )
          ) : l.large ? (
            'large'
          ) : (
            ''
          )}
          {age && <span className="mono small muted"> {age}</span>}
        </td>
      </tr>
    )
  }
  const total = ladder.bidTotal + ladder.askTotal
  return (
    <>
      <table className="lm-ladder" aria-label="Order book">
        <tbody>
          {[...ladder.asks].reverse().map((l) => row('ask', l))}
          <tr className="lm-mid">
            <td colSpan={3}>
              {total > 0
                ? `Shown depth: bids ${compact(ladder.bidTotal)} · asks ${compact(ladder.askTotal)} · ${Math.round((ladder.bidTotal / total) * 100)}% bid`
                : 'Empty book'}
            </td>
          </tr>
          {ladder.bids.map((l) => row('bid', l))}
        </tbody>
      </table>
    </>
  )
}

export function TradeLog({ trades }: { trades: TradePrint[] }) {
  if (!trades.length) return <p className="small muted">No trades yet.</p>
  const time = (t: number) => new Date(t).toLocaleTimeString(undefined, { hour12: false })
  return (
    <div className="lm-log">
      <table className="lm-ladder" aria-label="Trade log">
        <tbody>
          {trades.map((p, i) => (
            <tr
              key={`${p.at}-${i}`}
              className={`${p.side === 'buy' ? 'lm-bid' : p.side === 'sell' ? 'lm-ask' : ''}${p.large ? ' lm-large' : ''}`}
            >
              <td className="mono">{fmtPrice(p.price)}</td>
              <td className="mono lm-size">
                <span>{compact(p.value)}</span>
              </td>
              <td className="mono small muted lm-time">{time(p.at)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function VenueCard({
  title,
  role,
  v,
  venue,
  symbol,
}: {
  title: string
  role: string
  v: VenueView
  venue: 'binance' | 'delta'
  symbol: string
}) {
  const spread = spreadBps(v)
  const [show, setShow] = useState<'book' | 'trades'>('book')
  const grade = useLevelGrade(venue, symbol, v.volume24h)
  return (
    <div className="lm-venue">
      <div className="lm-head">
        <div>
          <h3>{title}</h3>
          <span className="small muted">{role}</span>
        </div>
        <span className={`lm-status lm-${v.status}`}>{STATUS[v.status]}</span>
      </div>
      <div className="lm-quote mono">
        <b>{v.last != null ? fmtPrice(v.last) : '—'}</b>
        <span className="small muted">
          {v.bid != null && v.ask != null ? `${fmtPrice(v.bid)} / ${fmtPrice(v.ask)}` : 'no quote'}
          {spread != null ? ` · spread ${spread.toFixed(1)} bps` : ''}
        </span>
      </div>
      {v.note && <p className="small muted lm-note">{v.note}</p>}
      <table className="lm-tape" aria-label={`${title} tape`}>
        <thead>
          <tr>
            <th>Last</th>
            <th>Bought</th>
            <th>Sold</th>
            <th>Balance</th>
            <th>Trades</th>
          </tr>
        </thead>
        <tbody>
          {v.tape.map((r) => {
            const share = buyShare(r)
            return (
              <tr key={r.seconds}>
                <td>{windowLabel(r.seconds)}</td>
                <td className="mono lm-buy">{compact(r.buy)}</td>
                <td className="mono lm-sell">{compact(r.sell)}</td>
                <td>
                  <div
                    className="lm-balance"
                    title={share == null ? 'No trades' : `${Math.round(share * 100)}% bought`}
                  >
                    {share != null && <i style={{ width: `${share * 100}%` }} />}
                  </div>
                </td>
                <td className="mono small muted">
                  {r.buyTrades} / {r.sellTrades}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      <span className="seg" role="group" aria-label={`${title} detail`}>
        <button
          className={`btn btn-xs ${show === 'book' ? 'btn-on' : ''}`}
          onClick={() => setShow('book')}
          aria-pressed={show === 'book'}
        >
          Order book
        </button>
        <button
          className={`btn btn-xs ${show === 'trades' ? 'btn-on' : ''}`}
          onClick={() => setShow('trades')}
          aria-pressed={show === 'trades'}
        >
          Trade log
        </button>
      </span>
      {show === 'trades' ? (
        <TradeLog trades={v.trades} />
      ) : v.ladder ? (
        <LadderView ladder={v.ladder} grade={grade} />
      ) : (
        <p className="small muted">No order book yet.</p>
      )}
    </div>
  )
}

/**
 * Decision 356: the live tape and order book of the chart's market on Binance futures (reference) and Delta India
 * (execution), side by side. Research context only: it does not place, size or block an order.
 */
export function LiveMarketPanel({ symbol }: { symbol: string }) {
  const [open, setOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem('vn.chart.liveMarket') !== 'closed'
    } catch {
      return true
    }
  })
  // a hidden tab stops both feeds; they resume when it is shown again
  const [visible, setVisible] = useState(() => !document.hidden)
  useEffect(() => {
    const on = () => setVisible(!document.hidden)
    document.addEventListener('visibilitychange', on)
    return () => document.removeEventListener('visibilitychange', on)
  }, [])
  const active = open && visible
  const binance = useBinanceFutures(symbol, active)
  const delta = useDeltaIndia(symbol, active)
  const gap = gapBps(delta, binance)
  const toggle = () => {
    const next = !open
    setOpen(next)
    try {
      localStorage.setItem('vn.chart.liveMarket', next ? 'open' : 'closed')
    } catch {
      /* a private window has no storage; the panel still toggles */
    }
  }
  return (
    <section
      id="chart-live"
      className="panel chart-section live-market"
      aria-label="Live tape and order book"
    >
      <div className="row gap" style={{ flexWrap: 'wrap' }}>
        <h2 style={{ margin: 0 }}>Live tape &amp; order book · {symbol}</h2>
        <button className="btn btn-xs" onClick={toggle} aria-expanded={open}>
          {open ? 'Hide' : 'Show'}
        </button>
        {open && (
          <span className="small muted">
            {gap == null
              ? 'Venue gap: waiting for both quotes'
              : `Delta is ${Math.abs(gap).toFixed(1)} bps ${gap >= 0 ? 'above' : 'below'} Binance`}
          </span>
        )}
      </div>
      {open && (
        <>
          <p className="small muted">
            Amounts are in USD / USDT. “Bought” and “Sold” are the volume of market orders that lifted the ask
            or hit the bid in each window. Book levels carry the density bands of the densities list (S, M, L:
            small, medium and large against the coin's base size on that venue), with how long the order has
            rested when the densities list has seen it; without the venue's volume, “large” marks a level
            holding four times the typical level on its side and a tenth of the depth shown. Orders execute on
            Delta India; Binance is shown as the deeper reference market. This is context for your reading: it
            does not place or block orders.
          </p>
          <div className="lm-grid">
            <VenueCard
              title="Binance"
              role="USDT perpetual · reference"
              v={binance}
              venue="binance"
              symbol={symbol}
            />
            <VenueCard
              title="Delta India"
              role="USD perpetual · execution venue"
              v={delta}
              venue="delta"
              symbol={symbol}
            />
          </div>
        </>
      )}
    </section>
  )
}
