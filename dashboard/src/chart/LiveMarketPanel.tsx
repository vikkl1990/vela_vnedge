import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { api } from '../api/client'
import { fmtPrice } from '../lib/format'
import {
  TapeBuckets,
  binanceSymbol,
  buildLadder,
  buyShare,
  compact,
  gapBps,
  markLargePrints,
  spreadBps,
  windowLabel,
  type Ladder,
  type TradePrint,
  type VenueView,
} from './liveMarket'

const EMPTY: VenueView = {
  status: 'connecting',
  last: null,
  bid: null,
  ask: null,
  tape: [],
  ladder: null,
  trades: [],
}
const LOG = 50
const DEPTH = 12

/**
 * Binance USDT-perpetual tape and book, read by the browser from Binance's public stream (the bot's server is not
 * involved). The reference market: it is far deeper than Delta and usually moves first.
 */
function useBinanceFutures(deltaSymbol: string, enabled: boolean): VenueView {
  // the view carries the market it belongs to, so a symbol change shows "connecting" at once instead of the old market
  const [state, setState] = useState<{ symbol: string; view: VenueView } | null>(null)
  const symbol = binanceSymbol(deltaSymbol)
  useEffect(() => {
    if (!enabled || !symbol) return
    const buckets = new TapeBuckets()
    const prints: Array<Omit<TradePrint, 'large'>> = []
    const book = {
      last: null as number | null,
      bids: [] as Array<[number, number]>,
      asks: [] as Array<[number, number]>,
    }
    let closed = false,
      lastMessage = 0
    const sockets = new Set<WebSocket>(),
      retries = new Set<ReturnType<typeof setTimeout>>()
    const started = Date.now()
    const stream = symbol.toLowerCase()
    // Binance serves futures trades and order books from separate stream groups (/market and /public)
    const connect = (url: string) => {
      if (closed) return
      let ws: WebSocket
      try {
        ws = new WebSocket(url)
      } catch {
        return
      }
      sockets.add(ws)
      ws.onmessage = (ev) => {
        let d:
          | {
              e?: string
              p?: string
              q?: string
              T?: number
              m?: boolean
              b?: Array<[string, string]>
              a?: Array<[string, string]>
            }
          | undefined
        try {
          d = JSON.parse(String(ev.data))?.data
        } catch {
          return
        }
        if (!d) return
        lastMessage = Date.now()
        if (d.e === 'aggTrade') {
          const price = Number(d.p),
            qty = Number(d.q)
          if (price > 0 && qty > 0) {
            // m: the buyer was the maker, so the aggressor sold
            buckets.add(Number(d.T), d.m ? 'sell' : 'buy', price * qty)
            book.last = price
            prints.unshift({ at: Number(d.T), price, value: price * qty, side: d.m ? 'sell' : 'buy' })
            if (prints.length > LOG) prints.length = LOG
          }
        } else if (d.e === 'depthUpdate') {
          book.bids = (d.b ?? []).map((x): [number, number] => [Number(x[0]), Number(x[1])])
          book.asks = (d.a ?? []).map((x): [number, number] => [Number(x[0]), Number(x[1])])
        }
      }
      ws.onclose = () => {
        sockets.delete(ws)
        if (closed) return
        const t = setTimeout(() => {
          retries.delete(t)
          connect(url)
        }, 3000)
        retries.add(t)
      }
      ws.onerror = () => ws.close()
    }
    connect(`wss://fstream.binance.com/market/stream?streams=${stream}@aggTrade`)
    connect(`wss://fstream.binance.com/public/stream?streams=${stream}@depth20@100ms`)
    const tick = setInterval(() => {
      const now = Date.now()
      const ladder = book.bids.length || book.asks.length ? buildLadder(book.bids, book.asks, 1, DEPTH) : null
      const status: VenueView['status'] = lastMessage
        ? now - lastMessage < 5000
          ? 'live'
          : 'stale'
        : now - started > 8000
          ? 'unavailable'
          : 'connecting'
      const view: VenueView = {
        status,
        note:
          status === 'unavailable'
            ? `No data from Binance for ${symbol}: it is not listed there, or this network cannot reach Binance.`
            : undefined,
        last: book.last,
        bid: ladder?.bids[0]?.price ?? null,
        ask: ladder?.asks[0]?.price ?? null,
        tape: buckets.rows(now),
        ladder,
        trades: markLargePrints(prints),
      }
      setState({ symbol, view })
    }, 500)
    return () => {
      closed = true
      clearInterval(tick)
      for (const t of retries) clearTimeout(t)
      for (const ws of sockets) ws.close()
    }
  }, [symbol, enabled])
  if (!symbol)
    return {
      ...EMPTY,
      status: 'unavailable',
      note: `${deltaSymbol} has no Binance USDT perpetual to compare with.`,
    }
  return state?.symbol === symbol ? state.view : EMPTY
}

/** Delta India's tape and book, from the bot's own feed (GET /api/live/market). */
function useDeltaIndia(symbol: string, enabled: boolean): VenueView {
  const q = useQuery({
    queryKey: ['live-market', symbol],
    queryFn: () => api.liveMarket(symbol),
    refetchInterval: enabled ? 1000 : false,
    enabled,
  })
  const d = q.data
  if (q.isError)
    return { ...EMPTY, status: 'unavailable', note: `The bot's server did not answer: ${q.error.message}` }
  if (!d) return EMPTY
  const unit = d.contractValue ?? 1
  const ladder = d.book
    ? buildLadder(
        d.book.bids.map((l) => [l.price, l.size] as [number, number]),
        d.book.asks.map((l) => [l.price, l.size] as [number, number]),
        unit,
        DEPTH,
      )
    : null
  // both stamps are the server's clock: how old the book was when the server answered
  const fresh = d.book ? d.at - d.book.at < 15_000 : false
  return {
    status: fresh ? 'live' : d.book ? 'stale' : 'unavailable',
    note: !d.tracked
      ? `${symbol} is outside the bot's markets, so its tape is not recorded; the book is read every few seconds.`
      : !d.book
        ? 'No order book from Delta right now.'
        : d.contractValue == null
          ? 'Contract size unknown: amounts are price × contracts.'
          : undefined,
    last: d.tape.lastPrice,
    bid: d.quote?.bid ?? ladder?.bids[0]?.price ?? null,
    ask: d.quote?.ask ?? ladder?.asks[0]?.price ?? null,
    tape: d.tape.windows.map((w) => ({
      seconds: w.seconds,
      buy: w.buyValue * unit,
      sell: w.sellValue * unit,
      buyTrades: w.buyTrades,
      sellTrades: w.sellTrades,
    })),
    ladder,
    trades: markLargePrints(
      (d.tape.recent ?? []).map((p) => ({
        at: p.at,
        price: p.price,
        value: p.price * p.qty * unit,
        side: p.side,
      })),
    ),
  }
}

const STATUS: Record<VenueView['status'], string> = {
  connecting: 'Connecting…',
  live: 'Live',
  stale: 'Stale',
  unavailable: 'Unavailable',
}

function LadderView({ ladder }: { ladder: Ladder }) {
  const row = (side: 'ask' | 'bid', l: Ladder['bids'][number]) => (
    <tr key={`${side}${l.price}`} className={`lm-${side}${l.large ? ' lm-large' : ''}`}>
      <td className="mono">{fmtPrice(l.price)}</td>
      <td className="mono lm-size">
        <i style={{ width: `${Math.max(2, l.bar * 100)}%` }} aria-hidden />
        <span>{compact(l.value)}</span>
      </td>
      <td className="lm-flag">{l.large ? 'large' : ''}</td>
    </tr>
  )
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

function TradeLog({ trades }: { trades: TradePrint[] }) {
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

function VenueCard({ title, role, v }: { title: string; role: string; v: VenueView }) {
  const spread = spreadBps(v)
  const [show, setShow] = useState<'book' | 'trades'>('book')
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
        <LadderView ladder={v.ladder} />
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
            or hit the bid in each window. A level marked “large” holds at least four times the typical level
            on its side and a tenth of the depth shown there. Orders execute on Delta India; Binance is shown
            as the deeper reference market. This is context for your reading: it does not place or block
            orders.
          </p>
          <div className="lm-grid">
            <VenueCard title="Binance" role="USDT perpetual · reference" v={binance} />
            <VenueCard title="Delta India" role="USD perpetual · execution venue" v={delta} />
          </div>
        </>
      )}
    </section>
  )
}
