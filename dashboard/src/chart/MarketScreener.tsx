import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { api } from '../api/client'
import { fmtPrice } from '../lib/format'
import { compact } from './liveMarket'
import { binanceFor, parseBinanceDay, pct, sortRows, type BinanceDay, type SortKey } from './screener'

const NO_BINANCE = new Map<string, BinanceDay>()

const COLUMNS: Array<{ key: SortKey; label: string; title: string }> = [
  { key: 'symbol', label: 'Market', title: 'Delta India perpetual' },
  { key: 'ch5', label: '5m', title: 'Price change over the last 5 minutes' },
  { key: 'ch15', label: '15m', title: 'Price change over the last 15 minutes' },
  { key: 'ch60', label: '1h', title: 'Price change over the last hour' },
  { key: 'ch24', label: '24h', title: 'Price change over 24 hours' },
  { key: 'range5', label: '5m range', title: 'High to low traded on Delta in the last 5 minutes' },
  { key: 'tapeVolume', label: '5m volume', title: 'Market-order volume on Delta in the last 5 minutes, USD' },
  { key: 'tapeTrades', label: '5m trades', title: 'Trades on Delta in the last 5 minutes' },
  { key: 'turnover', label: 'Delta 24h', title: '24-hour turnover on Delta India, USD' },
  { key: 'binance', label: 'Binance 24h', title: '24-hour volume of the same coin on Binance futures, USDT' },
]

const tone = (v: number | null | undefined) => (v == null || v === 0 ? '' : v > 0 ? 'ms-up' : 'ms-down')

/**
 * Decision 357: Delta perpetuals ranked by what is moving and trading now; a row opens that market on the chart.
 * Research context only: it does not place, size or block an order.
 */
export function MarketScreener({ symbol, onSelect }: { symbol: string; onSelect: (symbol: string) => void }) {
  const [open, setOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem('vn.chart.screener') !== 'closed'
    } catch {
      return true
    }
  })
  const [scope, setScope] = useState<'bot' | 'all'>('bot')
  const [sort, setSort] = useState<{ key: SortKey; descending: boolean }>({ key: 'ch5', descending: true })
  const q = useQuery({
    queryKey: ['live-screener'],
    queryFn: api.liveScreener,
    refetchInterval: open ? 5000 : false,
    enabled: open,
  })
  // Binance's 24-hour figures, read by the browser from Binance's public API once a minute
  const b = useQuery({
    queryKey: ['binance-24h'],
    queryFn: async () =>
      parseBinanceDay(await (await fetch('https://fapi.binance.com/fapi/v1/ticker/24hr')).json()),
    refetchInterval: open ? 60_000 : false,
    enabled: open,
    retry: false,
  })
  const binance = b.data ?? NO_BINANCE
  const all = q.data?.rows ?? []
  const shown = sortRows(
    scope === 'bot' ? all.filter((r) => r.tracked) : all,
    sort.key,
    sort.descending,
    binance,
  )
  const toggle = () => {
    const next = !open
    setOpen(next)
    try {
      localStorage.setItem('vn.chart.screener', next ? 'open' : 'closed')
    } catch {
      /* a private window has no storage; the panel still toggles */
    }
  }
  const sortBy = (key: SortKey) =>
    setSort((s) =>
      s.key === key ? { key, descending: !s.descending } : { key, descending: key !== 'symbol' },
    )
  return (
    <section id="chart-screener" className="panel chart-section market-screener" aria-label="Market screener">
      <div className="row gap" style={{ flexWrap: 'wrap' }}>
        <h2 style={{ margin: 0 }}>Market screener</h2>
        <button className="btn btn-xs" onClick={toggle} aria-expanded={open}>
          {open ? 'Hide' : 'Show'}
        </button>
        {open && (
          <span className="seg" role="group" aria-label="Markets shown">
            <button
              className={`btn btn-xs ${scope === 'bot' ? 'btn-on' : ''}`}
              onClick={() => setScope('bot')}
              aria-pressed={scope === 'bot'}
            >
              Bot's markets
            </button>
            <button
              className={`btn btn-xs ${scope === 'all' ? 'btn-on' : ''}`}
              onClick={() => setScope('all')}
              aria-pressed={scope === 'all'}
            >
              All Delta perpetuals
            </button>
          </span>
        )}
      </div>
      {open && (
        <>
          <p className="small muted">
            Click a column to rank by it; moves rank by size in either direction. Click a market to open it on
            the chart. The 5-minute tape columns cover the markets the bot follows. Binance volume shows how
            deep the same coin is on the reference market; a blank means it is not listed there.
            {q.data && q.data.historyMinutes < 60
              ? ` The server has watched prices for ${Math.floor(q.data.historyMinutes)} minutes, so longer moves fill in as it runs.`
              : ''}
            {b.isError ? ' Binance figures could not be loaded on this network.' : ''}
          </p>
          {q.isError ? (
            <p role="alert">The screener could not be loaded: {q.error.message}</p>
          ) : !q.data ? (
            <p>Loading markets…</p>
          ) : (
            <div className="ms-scroll">
              <table className="ms-table">
                <thead>
                  <tr>
                    {COLUMNS.map((c) => (
                      <th
                        key={c.key}
                        aria-sort={
                          sort.key === c.key ? (sort.descending ? 'descending' : 'ascending') : 'none'
                        }
                      >
                        <button title={c.title} onClick={() => sortBy(c.key)}>
                          {c.label}
                          {sort.key === c.key ? (sort.descending ? ' ↓' : ' ↑') : ''}
                        </button>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {shown.map((r) => {
                    const t = r.tape5m,
                      total = t ? t.buy + t.sell : 0,
                      day = binanceFor(r.symbol, binance)
                    return (
                      <tr key={r.symbol} className={r.symbol === symbol ? 'ms-current' : ''}>
                        <td>
                          <button
                            className="ms-pick"
                            onClick={() => onSelect(r.symbol)}
                            title={`Open ${r.symbol} on the chart`}
                          >
                            {r.symbol}
                          </button>
                          <span className="mono small muted"> {fmtPrice(r.price)}</span>
                        </td>
                        <td className={`mono ${tone(r.ch5)}`}>{pct(r.ch5)}</td>
                        <td className={`mono ${tone(r.ch15)}`}>{pct(r.ch15)}</td>
                        <td className={`mono ${tone(r.ch60)}`}>{pct(r.ch60)}</td>
                        <td className={`mono ${tone(r.change24hPct)}`}>{pct(r.change24hPct, 1)}</td>
                        <td className="mono">{t?.rangePct != null ? `${t.rangePct.toFixed(2)}%` : '—'}</td>
                        <td className="mono">
                          {t ? (
                            <span className="ms-vol">
                              {compact(total)}
                              <i
                                className="ms-balance"
                                title={
                                  total > 0 ? `${Math.round((t.buy / total) * 100)}% bought` : 'No trades'
                                }
                              >
                                {total > 0 && <b style={{ width: `${(t.buy / total) * 100}%` }} />}
                              </i>
                            </span>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="mono">{t ? t.trades : '—'}</td>
                        <td className="mono">{compact(r.turnover24h)}</td>
                        <td className="mono">{day ? compact(day.quoteVolume) : '—'}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  )
}
