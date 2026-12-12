import '../styles/market.css'
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { fmtPrice } from '../lib/format'
import { gapBps, spreadBps } from './liveMarket'
import { LadderView, TradeLog } from './LiveMarketPanel'
import { useLevelGrade } from './densityFeed'
import { useBinanceFutures, useDeltaIndia } from './venueFeeds'

const STATUS = {
  connecting: 'Connecting…',
  live: 'Live',
  stale: 'Stale',
  unavailable: 'Unavailable',
} as const

/**
 * Decision 362: the terminal's order book for its chart's market. One venue at a time (Delta India, where the account
 * executes, by default; Binance as the deeper reference), the venue gap, and the ladder graded by the same density
 * bands and ages as the densities list. Both feeds stop when the tab is hidden. Display only.
 */
export function TerminalBook({ symbol, active }: { symbol: string; active: boolean }) {
  const [venue, setVenue] = useState<'delta' | 'binance'>('delta')
  const [show, setShow] = useState<'book' | 'trades'>('book')
  const [visible, setVisible] = useState(() => !document.hidden)
  useEffect(() => {
    const on = () => setVisible(!document.hidden)
    document.addEventListener('visibilitychange', on)
    return () => document.removeEventListener('visibilitychange', on)
  }, [])
  const on = active && visible
  // both venues stay on while the book is shown, for the gap between them
  const delta = useDeltaIndia(symbol, on)
  const binance = useBinanceFutures(symbol, on)
  const v = venue === 'delta' ? delta : binance
  const grade = useLevelGrade(venue, symbol, v.volume24h)
  const gap = gapBps(delta, binance)
  const spread = spreadBps(v)
  return (
    <div className="tb">
      <div className="tb-bar">
        <div className="scalp-seg" role="group" aria-label="Book venue">
          <button aria-pressed={venue === 'delta'} onClick={() => setVenue('delta')}>
            Delta
          </button>
          <button aria-pressed={venue === 'binance'} onClick={() => setVenue('binance')}>
            Binance
          </button>
        </div>
        <div className="scalp-seg" role="group" aria-label="Book detail">
          <button aria-pressed={show === 'book'} onClick={() => setShow('book')}>
            Book
          </button>
          <button aria-pressed={show === 'trades'} onClick={() => setShow('trades')}>
            Trades
          </button>
        </div>
        <span className={`lm-status lm-${v.status}`}>{STATUS[v.status]}</span>
      </div>
      <div className="tb-quote mono">
        <b>{v.last != null ? fmtPrice(v.last) : '—'}</b>
        <span className="small muted">
          {spread != null ? `spread ${spread.toFixed(1)} bps` : 'no quote'}
          {gap != null
            ? ` · Delta ${Math.abs(gap).toFixed(1)} bps ${gap >= 0 ? 'above' : 'below'} Binance`
            : ''}
        </span>
      </div>
      {v.note && <p className="small muted tb-note">{v.note}</p>}
      <div className="scalp-scroll tb-body">
        {show === 'trades' ? (
          <TradeLog trades={v.trades} />
        ) : v.ladder ? (
          <LadderView ladder={v.ladder} grade={grade} />
        ) : (
          <p className="terminal-empty">No order book yet.</p>
        )}
      </div>
      <p className="small muted tb-foot">
        S · M · L: density bands against the coin's base size on this venue.{' '}
        <Link to={`/chart?symbol=${symbol}#chart-live`}>Both venues and the tape on the chart page</Link>
      </p>
    </div>
  )
}
