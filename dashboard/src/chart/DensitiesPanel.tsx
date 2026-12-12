import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { api } from '../api/client'
import { fmtPrice } from '../lib/format'
import { binanceSymbol, compact, findDensities, type Density } from './liveMarket'
import { parseBinanceDay, type BinanceDay } from './screener'

const MINUTES = [0.5, 1, 2, 5, 10]
const DISTANCES = [0.5, 1, 2, 3]
const MULTIPLES = [2, 3, 5, 10]

/** Binance futures books for the given Delta markets, read by the browser, four at a time. */
async function binanceBooks(symbols: string[], day: Map<string, BinanceDay>): Promise<Density[]> {
  const out: Density[] = []
  const one = async (symbol: string) => {
    const b = binanceSymbol(symbol)
    if (!b) return
    try {
      const r = await fetch(`https://fapi.binance.com/fapi/v1/depth?symbol=${b}&limit=100`)
      if (!r.ok) return // not listed on Binance futures
      const j = (await r.json()) as { bids?: Array<[string, string]>; asks?: Array<[string, string]> }
      const num = (l?: Array<[string, string]>) =>
        (l ?? []).map((x): [number, number] => [Number(x[0]), Number(x[1])])
      out.push(
        ...findDensities(symbol, 'binance', num(j.bids), num(j.asks), 1, {
          maxDistPct: 3,
          minX: 1,
          volume24h: day.get(b)?.quoteVolume ?? null,
        }),
      )
    } catch {
      /* one market failing leaves the others */
    }
  }
  for (let i = 0; i < symbols.length; i += 4) await Promise.all(symbols.slice(i, i + 4).map(one))
  return out
}

/**
 * Decision 358: large resting orders near the price across the bot's markets, on Binance futures and Delta India,
 * ranked by how many minutes of that market's own volume it would take to fill them. A market opens on the chart
 * with one click. Research context only: it does not place, size or block an order.
 */
export function DensitiesPanel({ onSelect }: { onSelect: (symbol: string) => void }) {
  const [open, setOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem('vn.chart.densities') === 'open'
    } catch {
      return false
    }
  })
  const [venue, setVenue] = useState<'both' | 'binance' | 'delta'>('both')
  const [minMinutes, setMinMinutes] = useState(1)
  const [maxDist, setMaxDist] = useState(1)
  const [minX, setMinX] = useState(3)
  const delta = useQuery({
    queryKey: ['live-books'],
    queryFn: api.liveBooks,
    refetchInterval: open ? 15_000 : false,
    enabled: open,
  })
  // shared with the screener: Binance's 24-hour volumes, read by the browser once a minute
  const day = useQuery({
    queryKey: ['binance-24h'],
    queryFn: async () =>
      parseBinanceDay(await (await fetch('https://fapi.binance.com/fapi/v1/ticker/24hr')).json()),
    refetchInterval: open ? 60_000 : false,
    enabled: open,
    retry: false,
  })
  const symbols = (delta.data?.markets ?? []).map((m) => m.symbol)
  const binance = useQuery({
    queryKey: ['binance-books', symbols.join()],
    queryFn: () => binanceBooks(symbols, day.data ?? new Map()),
    refetchInterval: open ? 20_000 : false,
    enabled: open && symbols.length > 0 && (day.isSuccess || day.isError),
    retry: false,
  })
  const fromDelta = (delta.data?.markets ?? []).flatMap((m) =>
    m.book
      ? findDensities(
          m.symbol,
          'delta',
          m.book.bids.map((l): [number, number] => [l.price, l.size]),
          m.book.asks.map((l): [number, number] => [l.price, l.size]),
          m.contractValue ?? 1,
          { maxDistPct: 3, minX: 1, volume24h: m.turnover24h },
        )
      : [],
  )
  const rows = [...(venue !== 'binance' ? fromDelta : []), ...(venue !== 'delta' ? (binance.data ?? []) : [])]
    .filter((d) => d.distPct <= maxDist && d.x >= minX && (d.minutes ?? 0) >= minMinutes)
    .sort((a, b) => (b.minutes ?? 0) - (a.minutes ?? 0) || b.value - a.value)
    .slice(0, 60)
  const toggle = () => {
    const next = !open
    setOpen(next)
    try {
      localStorage.setItem('vn.chart.densities', next ? 'open' : 'closed')
    } catch {
      /* a private window has no storage; the panel still toggles */
    }
  }
  const select = <T extends string | number>(
    label: string,
    value: T,
    options: T[],
    set: (v: T) => void,
    show: (v: T) => string,
  ) => (
    <label className="field-inline">
      <span className="chips-label">{label}</span>
      <select
        className="select"
        aria-label={label}
        value={String(value)}
        onChange={(e) => set(options.find((o) => String(o) === e.target.value) ?? value)}
      >
        {options.map((o) => (
          <option key={String(o)} value={String(o)}>
            {show(o)}
          </option>
        ))}
      </select>
    </label>
  )
  return (
    <section id="chart-densities" className="panel chart-section densities" aria-label="Large resting orders">
      <div className="row gap" style={{ flexWrap: 'wrap' }}>
        <h2 style={{ margin: 0 }}>Densities · large resting orders</h2>
        <button className="btn btn-xs" onClick={toggle} aria-expanded={open}>
          {open ? 'Hide' : 'Show'}
        </button>
      </div>
      {open && (
        <>
          <div className="row gap" style={{ flexWrap: 'wrap' }}>
            {select('Venue', venue, ['both', 'binance', 'delta'], setVenue, (v) =>
              v === 'both' ? 'Binance and Delta' : v === 'binance' ? 'Binance' : 'Delta India',
            )}
            {select('Within', maxDist, DISTANCES, setMaxDist, (v) => `${v}% of price`)}
            {select('Fills in at least', minMinutes, MINUTES, setMinMinutes, (v) => `${v} min of volume`)}
            {select('Typical level ×', minX, MULTIPLES, setMinX, (v) => `${v}×`)}
          </div>
          <p className="small muted">
            Across the bot's markets: price levels holding several times the typical level on their side of
            the book, ranked by how many minutes of that market's own 24-hour volume (on the same venue) it
            would take to fill them, so a small coin's wall and Bitcoin's compare fairly. Large bids below the
            price can act as support and large asks above as resistance, until they are pulled or eaten. Delta
            books refresh every 15 seconds, Binance every 20. Click a market to open it on the chart.
            {binance.isError || day.isError ? ' Binance data could not be loaded on this network.' : ''}
          </p>
          {delta.isError ? (
            <p role="alert">Delta books could not be loaded: {delta.error.message}</p>
          ) : !delta.data ? (
            <p>Reading order books…</p>
          ) : !rows.length ? (
            <p className="small muted">No resting order matches these settings right now.</p>
          ) : (
            <div className="ms-scroll">
              <table className="ms-table">
                <thead>
                  <tr>
                    {['Market', 'Venue', 'Side', 'Price', 'Distance', 'Size', 'Fills in', '× typical'].map(
                      (h) => (
                        <th key={h}>
                          <span className="ms-th">{h}</span>
                        </th>
                      ),
                    )}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((d) => (
                    <tr key={`${d.venue}-${d.symbol}-${d.side}-${d.price}`}>
                      <td>
                        <button
                          className="ms-pick"
                          onClick={() => onSelect(d.symbol)}
                          title={`Open ${d.symbol} on the chart`}
                        >
                          {d.symbol}
                        </button>
                      </td>
                      <td>{d.venue === 'binance' ? 'Binance' : 'Delta India'}</td>
                      <td className={d.side === 'bid' ? 'ms-up' : 'ms-down'}>
                        {d.side === 'bid' ? 'Bid · below' : 'Ask · above'}
                      </td>
                      <td className="mono">{fmtPrice(d.price)}</td>
                      <td className="mono">{d.distPct.toFixed(2)}%</td>
                      <td className="mono">${compact(d.value)}</td>
                      <td className="mono">
                        {d.minutes == null
                          ? '—'
                          : d.minutes >= 10
                            ? `${d.minutes.toFixed(0)} min`
                            : `${d.minutes.toFixed(1)} min`}
                      </td>
                      <td className="mono">{d.x.toFixed(1)}×</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  )
}
