import { useEffect, useState } from 'react'
import {
  bar,
  merge,
  markets,
  orderBook,
  sec,
  symbol,
  totals,
  type Bar,
  type Book,
  type Market,
  type Frame,
  type Print,
} from './market'

type Day = { high: number; low: number; volume: number; change: number; at: number }
export type Instrument = {
  bars: Partial<Record<Frame, Bar[]>>
  samples: number[]
  derivativeAt?: number
  last: number
  day?: Day
  depth?: Book
  wide?: Book
  interest?: number
  funding?: number
}
function instrument(): Instrument {
  return { bars: {}, last: 0, samples: [] }
}
const blank = () => ({
  eth: instrument(),
  spot: instrument(),
  btc: instrument(),
  tape: totals([], 0),
  start: 0,
  now: 0,
  printed: 0,
})
type Feed = ReturnType<typeof blank>
const api = (m: Market) =>
  m === 'spot' ? 'https://api.binance.com/api/v3/' : 'https://fapi.binance.com/fapi/v1/'
const spot = 'wss://stream.binance.com:443/stream?streams='
const future = 'wss://fstream.binance.com/'
function subscriptions(spot: boolean, frames: Frame[]) {
  return markets
    .filter((m) => (m === 'spot') === spot)
    .flatMap((m) => {
      const pair = symbol(m).toLowerCase()
      return [
        ...frames.map((tf) => pair + '@kline_' + tf),
        pair + '@ticker',
        pair + '@aggTrade',
        ...(spot ? [pair + '@depth20@100ms'] : []),
      ]
    })
    .join('/')
}
// Keep the market stream alive through chart changes. A reconnect starts a new tape window.
function connect(publish: (f: Feed) => void) {
  const data = blank()
  const abort = new AbortController()
  const { signal } = abort
  const timers = new Set<number>()
  function after(fn: () => void, ms: number) {
    if (signal.aborted) return
    const id = window.setTimeout(() => {
      timers.delete(id)
      fn()
    }, ms)
    timers.add(id)
  }
  let tape: Print[] = [],
    prevId = 0
  function reset() {
    tape = []
    data.start = 0
    data.printed = 0
    prevId = 0
  }
  async function rest(m: Market, path: string) {
    const response = await fetch(api(m) + path, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(6500)]),
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    })
    if (!response.ok) throw Error(String(response.status))
    return response.json()
  }
  async function history(m: Market, tf: Frame) {
    const rows: unknown = await rest(m, 'klines?symbol=' + symbol(m) + '&interval=' + tf + '&limit=240')
    if (!Array.isArray(rows) || signal.aborted) return
    const seq = rows.map(bar).filter((x): x is Bar => !!x)
    if (seq.length < 2 || seq.some((v, i) => i && v.time !== seq[i - 1].time + sec(tf) * 1000)) return
    let next = seq
    const current = data[m].bars[tf] ?? []
    for (const update of current) if (update.time >= seq[seq.length - 1].time) next = merge(next, update, tf)
    data[m].bars[tf] = next
  }
  function repeat(fn: () => Promise<void>, ms: number) {
    async function run() {
      if (signal.aborted) return
      try {
        await fn()
        after(run, ms)
      } catch (e) {
        after(run, /429|418/.test(String(e)) ? 120000 : Math.max(8000, ms))
      }
    }
    void run()
  }
  for (const m of markets) {
    for (const tf of ['1m', '5m'] as const)
      repeat(async () => {
        if ((data[m].bars[tf]?.length ?? 0) < 195 || Date.now() - data[m].last > 9000) await history(m, tf)
      }, 10000)
    repeat(async () => {
      const d = await rest(m, 'depth?symbol=' + symbol(m) + '&limit=500')
      const b = orderBook(d.bids, d.asks, Number(d.E ?? Date.now()))
      if (b && Math.abs(Date.now() - b.at) < 6000) data[m].wide = b
    }, 5000)
    if (m !== 'spot')
      repeat(async () => {
        const [f, i] = await Promise.all([
          rest(m, 'premiumIndex?symbol=' + symbol(m)),
          rest(m, 'openInterest?symbol=' + symbol(m)),
        ])
        data[m].derivativeAt = Date.now()
        if (i.symbol === symbol(m) && Number(i.openInterest) > 0) data[m].interest = Number(i.openInterest)
        if (f.symbol === symbol(m) && Number.isFinite(Number(f.lastFundingRate)))
          data[m].funding = Number(f.lastFundingRate) * 100
      }, 30000)
  }
  function socket(url: string, kind: 'spot' | 'book' | 'market') {
    let retry = 1000
    function open() {
      if (signal.aborted) return
      let ws: WebSocket
      try {
        ws = new WebSocket(url)
      } catch {
        after(open, 10000)
        return
      }
      const stop = () => ws.close()
      signal.addEventListener('abort', stop, { once: true })
      let last = Date.now()
      const watchdog = window.setInterval(() => {
        if (Date.now() - last > 15000) ws.close()
      }, 5000)
      ws.onclose = () => {
        clearInterval(watchdog)
        signal.removeEventListener('abort', stop)
        if (kind === 'market') reset()
        if (kind !== 'book')
          for (const m of markets)
            if ((kind === 'spot') === (m === 'spot')) {
              data[m].last = 0
              data[m].samples = []
            }
        after(open, retry)
        retry = Math.min(30000, retry * 2)
      }
      ws.onmessage = (ev) => {
        if (signal.aborted) return
        try {
          const { stream, data: d } = JSON.parse(ev.data)
          const now = Date.now()
          if (!d || typeof stream !== 'string' || (d.E && Math.abs(now - d.E) > 10000)) return
          const m: Market = kind === 'spot' ? 'spot' : stream.startsWith('btcusdt@') ? 'btc' : 'eth'
          if (!stream.startsWith(symbol(m).toLowerCase() + '@') || (d.s && d.s !== symbol(m))) return
          last = now
          retry = 1000
          const inst = data[m]
          if (stream.includes('@depth20')) {
            const book = orderBook(d.bids ?? d.b, d.asks ?? d.a, Number(d.E ?? now))
            if (book && book.at >= (inst.depth?.at ?? 0)) inst.depth = book
          } else if (stream.endsWith('@ticker')) {
            if ([d.h, d.l, d.q].every((v) => Number(v) > 0) && Number.isFinite(+d.P))
              inst.day = { high: +d.h, low: +d.l, volume: +d.q, change: +d.P, at: now }
          } else if (d.k) {
            const k = d.k,
              tf = k.i as Frame,
              next = bar([k.t, k.o, k.h, k.l, k.c, null, null, k.q, k.n])
            if (
              !next ||
              !stream.endsWith('@kline_' + tf) ||
              !['1m', '5m'].includes(tf) ||
              next.time > now + 2000 ||
              next.time + sec(tf) * 1000 < now - 10000
            )
              return
            inst.bars[tf] = merge(inst.bars[tf] ?? [], next, tf)
            if (tf === '1m') inst.last = now
          } else if (stream.endsWith('@aggTrade')) {
            if (!Number.isFinite(+d.p) || !(d.p > 0 && d.q > 0 && Math.abs(now - d.T) < 10000)) return
            if (inst.samples.length < 5000) inst.samples.push(+d.p)
            if (m !== 'eth') return
            if (!(
              d.p > 0 &&
              d.q > 0 &&
              Number.isSafeInteger(d.a) &&
              d.a > prevId &&
              Number.isSafeInteger(d.T) &&
              Math.abs(now - d.T) < 10000 &&
              typeof d.m === 'boolean'
            ))
              return
            if (prevId && d.a !== prevId + 1) reset()
            if (!data.start) data.start = now
            data.printed = now
            prevId = d.a
            tape.push({
              at: d.T,
              value: d.p * d.q,
              buy: !d.m,
              count: Number.isSafeInteger(d.l - d.f) && d.l >= d.f ? d.l - d.f + 1 : 1,
            })
            if (tape.length > 100000) {
              tape = tape.slice(-90000)
              data.start = now
            }
          }
        } catch {
          /* Ignore malformed display data. */
        }
      }
    }
    open()
  }
  socket(spot + subscriptions(true, ['1m', '5m']), 'spot')
  socket(future + 'market/stream?streams=' + subscriptions(false, ['1m', '5m']), 'market')
  socket(future + 'public/stream?streams=ethusdt@depth20@100ms/btcusdt@depth20@100ms', 'book')
  function snapshot(m: Market, now: number) {
    const item = data[m]
    const samples = item.samples
    item.samples = []
    const recent = now - (item.derivativeAt ?? 0) < 60000
    return {
      ...item,
      samples,
      interest: recent ? item.interest : undefined,
      funding: recent ? item.funding : undefined,
      bars: { ...item.bars },
      day: item.day && now - item.day.at < 15000 ? item.day : undefined,
      depth: item.depth && now - item.depth.at < 4500 ? item.depth : undefined,
      wide: item.wide && now - item.wide.at < 12000 ? item.wide : undefined,
    }
  }
  const publishId = window.setInterval(() => {
    const now = Date.now()
    if (data.printed && now - data.printed > 10000) reset()
    tape = tape.filter((p) => p.at > now - 300000)
    publish({
      ...data,
      now,
      eth: snapshot('eth', now),
      spot: snapshot('spot', now),
      btc: snapshot('btc', now),
      tape: totals(tape, now),
    })
  }, 500)
  return () => {
    abort.abort()
    clearInterval(publishId)
    timers.forEach((id) => clearTimeout(id))
  }
}
export function useTerminal() {
  const [data, setData] = useState(blank)
  useEffect(() => connect(setData), [])
  return data
}
// Longer intervals load the current, forming bar directly from the public exchange.
export async function chartBars(m: Market, tf: Frame, signal: AbortSignal) {
  const res = await fetch(api(m) + 'klines?symbol=' + symbol(m) + '&interval=' + tf + '&limit=240', {
    signal,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  })
  if (!res.ok) throw Error('Market unavailable')
  const rows: unknown = await res.json()
  if (!Array.isArray(rows)) throw Error('Missing candles')
  return rows.map(bar).filter((x): x is Bar => !!x)
}
