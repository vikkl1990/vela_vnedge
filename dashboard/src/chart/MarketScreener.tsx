import { useQuery } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { api } from '../api/client'
import { fmtPrice } from '../lib/format'
import { binanceSymbol, compact } from './liveMarket'
import {
  STAT_OF,
  binanceFor,
  parseBinanceDay,
  pct,
  sortRows,
  type BinanceDay,
  type SortKey,
} from './screener'
import {
  STAT_PERIODS,
  STAT_TIMEFRAMES,
  candleStats,
  fetchKlines,
  type CandleStats,
  type StatTimeframe,
} from './screenerStats'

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

/** Candle columns (decision 360), from Binance futures candles on the chosen timeframe and period. */
const STAT_COLUMNS: Array<{ key: SortKey; label: string; title: string; show: (s: CandleStats) => string }> =
  [
    {
      key: 'natr',
      label: 'NATR',
      title: "Volatility: Wilder's average true range over the period, percent of price",
      show: (s) => (s.natr == null ? '—' : `${s.natr.toFixed(2)}%`),
    },
    {
      key: 'rangeP',
      label: 'Range',
      title: 'Highest high to lowest low over the period',
      show: (s) => (s.rangePct == null ? '—' : `${s.rangePct.toFixed(2)}%`),
    },
    {
      key: 'corr',
      label: 'BTC corr',
      title:
        "Correlation of the coin's candle returns with Bitcoin's over the period: 1 moves with it, 0 on its own, −1 against",
      show: (s) => (s.corr == null ? '—' : s.corr.toFixed(2)),
    },
    {
      key: 'trades',
      label: 'Trades',
      title: 'Trades on Binance futures over the period',
      show: (s) => (s.trades == null ? '—' : compact(s.trades)),
    },
    {
      key: 'tradeSpike',
      label: 'Trades ×',
      title: 'Trades in the last closed candle over the average of the period before it',
      show: (s) => (s.tradeSpike == null ? '—' : `${s.tradeSpike.toFixed(1)}×`),
    },
    {
      key: 'volume',
      label: 'Volume',
      title: 'Traded value on Binance futures over the period, USDT',
      show: (s) => (s.volume == null ? '—' : compact(s.volume)),
    },
    {
      key: 'volumeSpike',
      label: 'Volume ×',
      title: 'Traded value of the last closed candle over the average of the period before it',
      show: (s) => (s.volumeSpike == null ? '—' : `${s.volumeSpike.toFixed(1)}×`),
    },
  ]
const DEFAULT_STATS: SortKey[] = ['natr', 'corr', 'tradeSpike', 'volumeSpike']
const STATS_KEY = 'vn.chart.screenerStats'
const loadStats = (): { tf: StatTimeframe; period: number; cols: SortKey[] } => {
  const fallback = { tf: '5m' as StatTimeframe, period: 14, cols: DEFAULT_STATS }
  try {
    const v = JSON.parse(localStorage.getItem(STATS_KEY) ?? 'null')
    return v && v.tf in STAT_TIMEFRAMES && Array.isArray(v.cols) ? { ...fallback, ...v } : fallback
  } catch {
    return fallback
  }
}
/** A spike of 2× or more stands out. */
const hot = (v: number | null) => (v != null && v >= 2 ? 'ms-hot' : '')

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
  const [statSettings, setStatSettings] = useState(loadStats)
  const { tf, period, cols } = statSettings
  const updateStats = (patch: Partial<typeof statSettings>) => {
    const next = { ...statSettings, ...patch }
    setStatSettings(next)
    try {
      localStorage.setItem(STATS_KEY, JSON.stringify(next))
    } catch {
      /* a private window has no storage; the choice lasts for the visit */
    }
  }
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
  const all = useMemo(() => q.data?.rows ?? [], [q.data])
  const inScope = scope === 'bot' ? all.filter((r) => r.tracked) : all
  // Binance candles for the markets in view that are listed there, and Bitcoin's for the correlation
  const wanted = [
    ...new Set([
      'BTCUSDT',
      ...inScope
        .map((r) => binanceSymbol(r.symbol))
        .filter((s): s is string => !!s && (!b.isSuccess || binance.has(s))),
    ]),
  ].sort()
  const k = useQuery({
    queryKey: ['binance-klines', tf, wanted.join()],
    queryFn: async () => ({ at: Date.now(), klines: await fetchKlines(wanted, tf) }),
    refetchInterval: open ? 60_000 : false,
    enabled: open && cols.length > 0 && inScope.length > 0 && (b.isSuccess || b.isError),
    retry: false,
  })
  const stats = useMemo(() => {
    const out = new Map<string, CandleStats>()
    if (!k.data) return out
    const btc = k.data.klines.get('BTCUSDT') ?? null
    for (const r of all) {
      const s = binanceSymbol(r.symbol),
        kl = s ? k.data.klines.get(s) : undefined
      if (kl) out.set(r.symbol, candleStats(kl, btc, period, STAT_TIMEFRAMES[tf], k.data.at))
    }
    return out
  }, [k.data, all, period, tf])
  const statCols = STAT_COLUMNS.filter((c) => cols.includes(c.key))
  const columns = [...COLUMNS, ...statCols]
  const shown = sortRows(inScope, sort.key, sort.descending, binance, stats)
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
  const toggleCol = (key: SortKey) => {
    const on = cols.includes(key)
    updateStats({ cols: on ? cols.filter((c) => c !== key) : [...cols, key] })
    if (on && sort.key === key) setSort({ key: 'ch5', descending: true })
  }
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
          <div className="row gap" style={{ flexWrap: 'wrap' }}>
            <label className="field-inline">
              <span className="chips-label">Candles</span>
              <select
                className="select"
                aria-label="Candle timeframe"
                value={tf}
                onChange={(e) => updateStats({ tf: e.target.value as StatTimeframe })}
              >
                {Object.keys(STAT_TIMEFRAMES).map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            </label>
            <label className="field-inline">
              <span className="chips-label">Period</span>
              <select
                className="select"
                aria-label="Candle period"
                value={period}
                onChange={(e) => updateStats({ period: Number(e.target.value) })}
              >
                {STAT_PERIODS.map((p) => (
                  <option key={p} value={p}>
                    {p} candles
                  </option>
                ))}
              </select>
            </label>
            <span className="seg" role="group" aria-label="Candle columns">
              {STAT_COLUMNS.map((c) => (
                <button
                  key={c.key}
                  className={`btn btn-xs ${cols.includes(c.key) ? 'btn-on' : ''}`}
                  onClick={() => toggleCol(c.key)}
                  aria-pressed={cols.includes(c.key)}
                  title={c.title}
                >
                  {c.label}
                </button>
              ))}
            </span>
          </div>
          <p className="small muted">
            Click a column to rank by it; moves rank by size in either direction. Click a market to open it on
            the chart. The 5-minute tape columns cover the markets the bot follows. Binance volume shows how
            deep the same coin is on the reference market; a blank means it is not listed there.
            {q.data && q.data.historyMinutes < 60
              ? ` The server has watched prices for ${Math.floor(q.data.historyMinutes)} minutes, so longer moves fill in as it runs.`
              : ''}
            {statCols.length
              ? ` The candle columns (${statCols.map((c) => c.label).join(', ')}) come from Binance futures ${tf} candles over the last ${period} closed candles; the spikes compare the last closed candle with the average of the ${period} before it. They refresh once a minute.`
              : ''}
            {b.isError ? ' Binance figures could not be loaded on this network.' : ''}
            {k.isFetching && !k.data ? ' Reading Binance candles…' : ''}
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
                    {columns.map((c) => (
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
                        {statCols.map((c) => {
                          const st = stats.get(r.symbol),
                            field = STAT_OF[c.key]!
                          return (
                            <td
                              key={c.key}
                              className={`mono ${field === 'tradeSpike' || field === 'volumeSpike' ? hot(st?.[field] ?? null) : ''}`}
                            >
                              {st ? c.show(st) : '—'}
                            </td>
                          )
                        })}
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
