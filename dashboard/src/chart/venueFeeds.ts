import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { api } from '../api/client'
import {
  TapeBuckets,
  binanceSymbol,
  buildLadder,
  markLargePrints,
  type TradePrint,
  type VenueView,
} from './liveMarket'
import { useBinanceDay } from './densityFeed'

/**
 * Live feeds of one market on both venues (decisions 356 and 362), shared by the chart page's live panel and the
 * terminal's book: Binance futures from its public streams in the browser, Delta India from the bot's own feed.
 */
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
export const DEPTH = 12

/**
 * Binance USDT-perpetual tape and book, read by the browser from Binance's public stream (the bot's server is not
 * involved). The reference market: it is far deeper than Delta and usually moves first.
 */
export function useBinanceFutures(deltaSymbol: string, enabled: boolean): VenueView {
  // the view carries the market it belongs to, so a symbol change shows "connecting" at once instead of the old market
  const [state, setState] = useState<{ symbol: string; view: VenueView } | null>(null)
  const symbol = binanceSymbol(deltaSymbol)
  const day = useBinanceDay(enabled)
  const volume24h = (symbol && day.data?.get(symbol)?.quoteVolume) || null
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
  return state?.symbol === symbol ? { ...state.view, volume24h } : EMPTY
}

/** Delta India's tape and book, from the bot's own feed (GET /api/live/market). */
export function useDeltaIndia(symbol: string, enabled: boolean): VenueView {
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
    volume24h: d.turnover24h ?? null,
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
