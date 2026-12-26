import { useQuery } from '@tanstack/react-query'
import { EthReadings } from './EthReadings'
import { useMemo, useState } from 'react'
import { focusId, ethLink } from '../lib/ethWorkspace'
import { normalizeCandles } from '../chart/candleQuality'
import { Link, useSearchParams } from 'react-router-dom'
import { api } from '../api/client'
import type { Candle } from '../api/types'
import { EthPriceAlerts } from '../components/EthPriceAlerts'
import { MarketCanvas } from '../components/MarketCanvas'
import { EmptyState, Pill, QueryState, Section, Stat, StatGrid, Time, Toolbar } from '../components/kit'
import { fmtInt, fmtPct, fmtRecordedPrice } from '../lib/format'
import { ETH_SCALPING_FRAMES, tfMs } from '../lib/timeframes'
import { useNow } from '../lib/useNow'
import { useLiveTick } from '../sse/prices'

const KEY = 'vnedge.eth-watched-frames'
const symbol = 'ETHUSD'

function watchedFrames(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]')
    return Array.isArray(saved) ? ETH_SCALPING_FRAMES.filter((tf) => saved.includes(tf)) : []
  } catch {
    return []
  }
}

function continuous(bars: Candle[], tf: string, count: number) {
  const tail = bars.slice(-count)
  return tail.length === count && tail.every((b, i) => !i || b.time - tail[i - 1].time === tfMs(tf))
}

function frameMetrics(bars: Candle[], tf: string) {
  const last = bars.at(-1)
  if (!last || !(last.close > 0 && last.open > 0)) return { range: null, change: null, atr: null }
  const tail = bars.slice(-15)
  const trueRanges = tail
    .slice(1)
    .map((bar, i) =>
      Math.max(bar.high - bar.low, Math.abs(bar.high - tail[i].close), Math.abs(bar.low - tail[i].close)),
    )
  return {
    range: ((last.high - last.low) / last.close) * 100,
    change: ((last.close - last.open) / last.open) * 100,
    atr: continuous(bars, tf, 15)
      ? (trueRanges.reduce((sum, r) => sum + r, 0) / 14 / last.close) * 100
      : null,
  }
}

function LatestEthPrice() {
  const tick = useLiveTick(symbol)
  return (
    <Stat label={tick.stale ? 'Last received trade' : 'Latest trade'} value={fmtRecordedPrice(tick.price)} />
  )
}

export default function EthMarketScanner() {
  const focus = focusId(useSearchParams()[0])
  const market = useQuery({
    queryKey: ['eth-paper', 'market'],
    queryFn: api.ethMarketFrames,
    refetchInterval: 20_000,
  })
  const [watched, setWatched] = useState(watchedFrames)
  const [onlyWatched, setOnlyWatched] = useState(false)
  const [sort, setSort] = useState('frame')
  const now = useNow(10_000)
  const frames = useMemo(
    () =>
      (market.data?.frames ?? []).map((frame) => {
        const bars = normalizeCandles(frame.bars).filter((b) => b.time + tfMs(frame.tf) <= now)
        return { ...frame, bars, ...frameMetrics(bars, frame.tf) }
      }),
    [market.data, now],
  )
  const rows = frames
    .filter((frame) => !onlyWatched || watched.includes(frame.tf))
    .sort((a, b) => {
      if (sort === 'range') return (b.range ?? -Infinity) - (a.range ?? -Infinity)
      if (sort === 'atr') return (b.atr ?? -Infinity) - (a.atr ?? -Infinity)
      return tfMs(a.tf) - tfMs(b.tf)
    })
  const dayBars = frames.find((f) => f.tf === '15m')?.bars ?? []
  const dayComplete =
    continuous(dayBars, '15m', 96) && (dayBars.at(-1)?.time ?? 0) + tfMs('15m') > now - tfMs('15m') - 30_000
  const save = (tf: string) => {
    const next = watched.includes(tf) ? watched.filter((x) => x !== tf) : [...watched, tf]
    setWatched(next)
    try {
      localStorage.setItem(KEY, JSON.stringify(next))
    } catch {
      /* Use the watchlist for this session. */
    }
  }
  return (
    <>
      <StatGrid min={160}>
        <LatestEthPrice />
        <Stat
          label="24h high · closed bars"
          value={dayComplete ? fmtRecordedPrice(Math.max(...dayBars.map((b) => b.high))) : '—'}
        />
        <Stat
          label="24h low · closed bars"
          value={dayComplete ? fmtRecordedPrice(Math.min(...dayBars.map((b) => b.low))) : '—'}
        />
      </StatGrid>
      <EthReadings />
      <Section
        title="ETH across timeframes"
        hint="Closed candles · volatility and reported volume"
        actions={
          <Toolbar>
            <label className="field-inline">
              <span className="chips-label">Sort by</span>
              <select className="select" value={sort} onChange={(e) => setSort(e.target.value)}>
                <option value="frame">Timeframe</option>
                <option value="range">Latest candle range</option>
                <option value="atr">Average true range %</option>
              </select>
            </label>
            <button
              type="button"
              className="btn btn-sm"
              aria-pressed={onlyWatched}
              onClick={() => setOnlyWatched(!onlyWatched)}
            >
              Watchlist only
            </button>
          </Toolbar>
        }
      >
        <QueryState {...market} data={market.data} onRetry={() => market.refetch()}>
          {() =>
            rows.length ? (
              <div className="eth-market-grid">
                {rows.map((row) => {
                  const bars = row.bars.slice(-28)
                  const latest = bars.at(-1)
                  const maxVol = Math.max(1, ...bars.map((b) => b.volume))
                  const stale = !latest || now - (latest.time + tfMs(row.tf)) > tfMs(row.tf) + 30_000
                  return (
                    <Section
                      key={row.tf}
                      variant="panel"
                      title={`ETHUSD · ${row.tf}`}
                      hint={latest && <Time t={latest.time + tfMs(row.tf)} mode="datetime" />}
                      actions={
                        <button
                          type="button"
                          className="btn btn-sm"
                          aria-pressed={watched.includes(row.tf)}
                          onClick={() => save(row.tf)}
                        >
                          {watched.includes(row.tf) ? `Unwatch ${row.tf}` : `Watch ${row.tf}`}
                        </button>
                      }
                    >
                      <div className="stack">
                        {stale && (
                          <Pill tone="warn">{latest ? 'Closed data delayed' : 'Waiting for candles'}</Pill>
                        )}
                        <MarketCanvas symbol={symbol} bars={bars} positions={[]} width={475} height={165} />
                        {latest && (
                          <>
                            <div
                              className="eth-volume-bars"
                              role="img"
                              aria-label={`Reported volume on the last ${bars.length} closed candles`}
                            >
                              {bars.map((b) => (
                                <span
                                  key={b.time}
                                  className={b.close >= b.open ? 'gain' : 'loss'}
                                  style={{ height: `${Math.max(2, (b.volume / maxVol) * 100)}%` }}
                                />
                              ))}
                            </div>
                            <dl className="eth-position-facts">
                              <div>
                                <dt>Change</dt>
                                <dd>{fmtPct(row.change, 2, true)}</dd>
                              </div>
                              <div>
                                <dt>Range</dt>
                                <dd>{fmtPct(row.range, 2)}</dd>
                              </div>
                              <div>
                                <dt>ATR % · 14</dt>
                                <dd>{fmtPct(row.atr, 2)}</dd>
                              </div>
                              <div>
                                <dt>Volume</dt>
                                <dd>{fmtInt(latest.volume)}</dd>
                              </div>
                            </dl>
                          </>
                        )}
                        <div className="cluster">
                          <Link className="btn btn-sm" to={ethLink('chart', row.tf, focus)}>
                            Open {row.tf} in Vela
                          </Link>
                          <Link className="btn btn-sm" to={ethLink('willy', row.tf, focus)}>
                            Willy on {row.tf}
                          </Link>
                        </div>
                      </div>
                    </Section>
                  )
                })}
              </div>
            ) : (
              <EmptyState
                title={onlyWatched ? 'Watch a timeframe to show it here.' : 'No market frames are available.'}
              />
            )
          }
        </QueryState>
      </Section>
      <div className="grid-2">
        <EthDepthPanel />
        <EthPriceAlerts />
      </div>
    </>
  )
}

function EthDepthPanel() {
  const query = useQuery({
    queryKey: ['eth-paper', 'depth'],
    queryFn: api.ethDisplayDepth,
    refetchInterval: 8_000,
    retry: false,
  })
  const now = useNow(4_000)
  return (
    <Section variant="panel" title="ETH order book" hint="Displayed size · top 20 levels per side">
      <QueryState {...query} data={query.data} onRetry={() => query.refetch()}>
        {({ book }) => {
          if (!book || now - book.exchangeAt > 15_000)
            return <EmptyState title="Waiting for fresh order-book depth." />
          const bid = book.bids[0].price,
            ask = book.asks[0].price
          const spread = ((ask - bid) / ((bid + ask) / 2)) * 10_000
          const biggest = (levels: typeof book.bids) =>
            [...levels].sort((a, b) => b.size - a.size).slice(0, 3)
          return (
            <div className="stack">
              <div className="cluster">
                <span className="mono">
                  {fmtRecordedPrice(bid)} / {fmtRecordedPrice(ask)}
                </span>
                <Pill tone="muted">{spread.toFixed(2)} bps spread</Pill>
                <Time t={book.receivedAt} mode="datetime" />
              </div>
              <div className="eth-depth-levels">
                {[
                  { title: 'Largest bids', rows: biggest(book.bids), tone: 'gain' },
                  { title: 'Largest asks', rows: biggest(book.asks), tone: 'loss' },
                ].map((side) => (
                  <div key={side.title} className="stack">
                    <b>{side.title}</b>
                    {side.rows.map((level) => (
                      <div className="eth-depth-row" key={level.price}>
                        <span className={`mono ${side.tone}`}>{fmtRecordedPrice(level.price)}</span>
                        <span className="mono">{fmtInt(level.size)}</span>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          )
        }}
      </QueryState>
    </Section>
  )
}
