import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import { api } from '../api/client'
import type { Candle } from '../api/types'
import type { Footprint } from '../api/orderFlow'
import type { EthDisplayDepth } from '../api/ethPaper'
import { normalizeCandles } from '../chart/candleQuality'
import { tfMs } from '../lib/timeframes'
import { useNow } from '../lib/useNow'
import '../styles/pages/auction.css'

// Order-flow lenses only. Price candles live in the Vela chart, the one chart for the desk.
const modes = ['TPO', 'Volume', 'Footprint', 'Depth 3D']
const fmt = (p: number) => p.toFixed(2)
const qty = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })
const clock = (at: number) =>
  new Date(at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })
const gain = 'var(--au-up)',
  loss = 'var(--au-down)',
  light = 'var(--au-gold)'
type Book = NonNullable<EthDisplayDepth['book']>
function profile(bars: Candle[], footprints: Footprint[], time: boolean) {
  const values = time
    ? bars.flatMap((b) => [b.low, b.high])
    : footprints.flatMap((f) => f.levels.map((l) => l.price))
  if (!values.length) return []
  const low = values.reduce((a, b) => Math.min(a, b)),
    high = values.reduce((a, b) => Math.max(a, b)),
    step = Math.max(0.05, Math.ceil(((high - low) / 22) * 20) / 20)
  const bins = Array.from({ length: Math.max(1, Math.ceil((high - low) / step)) }, (_, i) => ({
    price: low + (i + 0.5) * step,
    buy: 0,
    sell: 0,
    times: [] as number[],
  }))
  const index = (p: number) => Math.min(bins.length - 1, Math.max(0, Math.floor((p - low) / step)))
  if (time)
    bars.forEach((b, i) => {
      for (let r = index(b.low); r <= index(b.high); r++) {
        bins[r].times.push(i)
        bins[r].buy++
      }
    })
  else
    for (const f of footprints)
      for (const l of f.levels) {
        const row = bins[index(l.price)]
        row.buy += l.buyVolume
        row.sell += l.sellVolume
      }
  return bins.reverse()
}
function Profile({ bars, prints, time }: { bars: Candle[]; prints: Footprint[]; time: boolean }) {
  const bins = profile(bars, prints, time)
  const vol = bins.map((b) => b.buy + b.sell),
    max = Math.max(...vol)
  if (!bins.length || !max) return <Empty>Waiting for fully covered trade levels on this timeframe.</Empty>
  const poc = vol.indexOf(max),
    target = vol.reduce((a, b) => a + b, 0) * 0.7
  let top = poc,
    bottom = poc,
    total = max
  while (total < target && (top > 0 || bottom < bins.length - 1)) {
    if ((vol[top - 1] ?? -1) >= (vol[bottom + 1] ?? -1)) total += vol[--top]
    else total += vol[++bottom]
  }
  return (
    <div className="au-profile">
      <div className="au-meta">
        <b>POC {fmt(bins[poc].price)}</b>
        <span>VAH {fmt(bins[top].price)}</span>
        <span>VAL {fmt(bins[bottom].price)}</span>
        <span>{time ? 'Time blocks · early to late' : 'Buy / sell · covered prints'}</span>
      </div>
      {bins.map((b, i) => (
        <div
          key={i}
          className={'au-level ' + (i === poc ? 'peak' : '')}
          style={{ opacity: i >= top && i <= bottom ? 1 : 0.62 }}
        >
          <span>{fmt(b.price)}</span>
          <div style={{ width: (100 * vol[i]) / max + '%' }}>
            {time ? (
              b.times.map((j) => (
                <i
                  key={j}
                  style={{ background: 'hsl(' + (215 - (57 * j) / bars.length) + ' 79% 61%)' }}
                  title={clock(bars[j].time) + ' IST'}
                />
              ))
            ) : (
              <>
                <i style={{ flex: b.buy, background: gain }} />
                <i style={{ flex: b.sell, background: loss }} />
              </>
            )}
          </div>
          <b>{qty.format(vol[i])}</b>
        </div>
      ))}
    </div>
  )
}
function Empty({ children }: { children: React.ReactNode }) {
  return <div className="au-empty">{children}</div>
}
function Footprints({ prints }: { prints: Footprint[] }) {
  const last = prints.slice(-4)
  if (!last.length) return <Empty>No fully covered ETH footprint in this window.</Empty>
  return (
    <div className="au-foot">
      {last.map((f) => {
        const levels = f.levels.toSorted((a, b) => b.price - a.price)
        const max = Math.max(...levels.map((l) => l.buyVolume + l.sellVolume), 1)
        const buy = levels.reduce((s, l) => s + l.buyVolume, 0),
          sell = levels.reduce((s, l) => s + l.sellVolume, 0)
        const top = levels
          .toSorted((a, b) => b.buyVolume + b.sellVolume - a.buyVolume - a.sellVolume)
          .slice(0, 12)
          .sort((a, b) => b.price - a.price)
        return (
          <div key={f.openTime}>
            <strong>
              {clock(f.openTime)} IST{' '}
              <b style={{ color: buy >= sell ? gain : loss }}>Δ {qty.format(buy - sell)}</b>
            </strong>
            <small>Sell · Price · Buy</small>
            {top.map((l) => (
              <div key={l.price} className="au-print">
                <span
                  style={{
                    color: loss,
                    background:
                      'color-mix(in srgb, ' + loss + ' ' + (40 * l.sellVolume) / max + '%, transparent)',
                  }}
                >
                  {qty.format(l.sellVolume)}
                </span>
                <b style={{ color: l.buyVolume + l.sellVolume === max ? light : undefined }}>
                  {fmt(l.price)}
                </b>
                <span
                  style={{
                    color: gain,
                    background:
                      'color-mix(in srgb, ' + gain + ' ' + (40 * l.buyVolume) / max + '%, transparent)',
                  }}
                >
                  {qty.format(l.buyVolume)}
                </span>
              </div>
            ))}
          </div>
        )
      })}
    </div>
  )
}
function Terrain({ books }: { books: Book[] }) {
  const [rotation, setRotation] = useState(-65),
    [height, setHeight] = useState(100)
  const peak = Math.max(1, ...books.flatMap((b) => [...b.bids, ...b.asks].map((r) => r.size)))
  return (
    <>
      <div className="au-meta">
        <b>{books.length} snapshots</b>
        <label>
          Rotate{' '}
          <input
            aria-label="Rotate depth"
            type="range"
            value={rotation}
            min="-120"
            max="120"
            onChange={(e) => setRotation(Number(e.target.value))}
          />
        </label>
        <label>
          Height{' '}
          <input
            aria-label="Depth height"
            type="range"
            value={height}
            min="40"
            max="160"
            onChange={(e) => setHeight(Number(e.target.value))}
          />
        </label>
      </div>
      <svg
        role="img"
        aria-label="Bid and ask depth by level and sample time"
        className="au-chart"
        viewBox="0 0 860 325"
      >
        {Array.from({ length: 11 }, (_, j) => (
          <path
            key={j}
            stroke="var(--au-line)"
            d={'M' + (130 + j * 60 - rotation / 2) + ' 160 l' + rotation + ' 126'}
          />
        ))}
        {books.map((b, i) => {
          const z = books.length === 1 ? 1 : i / (books.length - 1),
            origin = 430 + rotation * (z - 0.5),
            y = 160 + 126 * z
          return (
            <g key={b.exchangeAt}>
              {[b.bids, b.asks].map((side, k) => {
                const sign = k ? 1 : -1,
                  color = k ? loss : gain
                const path =
                  'M' +
                  (origin + sign * 5) +
                  ' ' +
                  y +
                  ' ' +
                  side
                    .slice(0, 20)
                    .map(
                      (r, j) => 'L' + (origin + sign * (10 + j * 15)) + ' ' + (y - (height * r.size) / peak),
                    )
                    .join(' ')
                return (
                  <g key={k}>
                    <path d={path + 'V' + y + 'Z'} fill={color} fillOpacity=".09" />
                    <path
                      d={path}
                      stroke={color}
                      strokeOpacity={0.3 + z * 0.65}
                      strokeWidth={i === books.length - 1 ? 2.8 : 1}
                      fill="none"
                    />
                  </g>
                )
              })}
            </g>
          )
        })}
        <text x="75" y="315">
          BIDS
        </text>
        <text x="430" y="315" textAnchor="middle">
          Best quotes · newest in front
        </text>
        <text x="748" y="315">
          ASKS
        </text>
      </svg>
      <div className="au-note">
        Displayed contracts · up to 20 levels on each side · samples every 3s while visible
      </div>
    </>
  )
}
function Ladder({ book }: { book: Book | null }) {
  if (!book) return <Empty>Waiting for fresh two-sided depth.</Empty>
  const a = book.asks.slice(0, 6),
    b = book.bids.slice(0, 6)
  const total = (side: Book['asks']) => side.reduce((n, r) => n + r.size, 0)
  const share = (100 * total(b)) / (total(a) + total(b)),
    max = Math.max(...[...a, ...b].map((r) => r.size))
  const imb = (b[0].size - a[0].size) / (b[0].size + a[0].size)
  function levels(side: Book['asks'], color: string) {
    return side.map((r) => (
      <div className="au-row" key={r.price}>
        <i style={{ background: color, width: (r.size / max) * 100 + '%' }} />
        <b style={{ color }}>{fmt(r.price)}</b>
        <span>{qty.format(r.size)}</span>
      </div>
    ))
  }
  return (
    <aside className="au-ladder">
      <div className="au-pair">
        <strong>ETHUSD depth</strong>
        <small>Contracts</small>
      </div>
      {levels(a.reverse(), loss)}
      <div className="au-pair au-spread">
        <span>Spread {fmt(book.asks[0].price - b[0].price)}</span>
        <span title="Best level queue imbalance">Imbalance {imb.toFixed(2)}</span>
      </div>
      {levels(b, gain)}
      <div className="au-ratio">
        <i style={{ width: share + '%' }} />
      </div>
      <div className="au-pair">
        <b style={{ color: gain }}>Bid {share.toFixed(1)}%</b>
        <b style={{ color: loss }}>Ask {(100 - share).toFixed(1)}%</b>
      </div>
    </aside>
  )
}
function readTheme() {
  try {
    return localStorage.getItem('eth-auction-skin') || 'Midnight'
  } catch {
    return 'Midnight'
  }
}
export function EthAuction({ tf }: { tf: string }) {
  const [params, setParams] = useSearchParams()
  const now = useNow(3000)
  const choice = params.get('lens')
  const mode = choice && modes.includes(choice) ? choice : 'TPO'
  const [theme, skin] = useState(readTheme)
  const [windowSize, resize] = useState(48)
  const [offset, shift] = useState(0)
  const market = useQuery({
    queryKey: ['eth-paper', 'market'],
    queryFn: api.ethMarketFrames,
    refetchInterval: 15000,
    retry: false,
  })
  const depth = useQuery({
    queryKey: ['eth-paper', 'depth'],
    queryFn: api.ethDisplayDepth,
    refetchInterval: 3000,
    retry: false,
  })
  const raw = depth.data?.book
  const book =
    raw &&
    depth.isSuccess &&
    now - depth.dataUpdatedAt < 9000 &&
    now - raw.exchangeAt < 15000 &&
    depth.data!.at - raw.exchangeAt < 15000 &&
    raw.exchangeAt <= raw.receivedAt &&
    raw.receivedAt <= depth.data!.at &&
    raw.bids[0]?.price > 0 &&
    raw.asks[0]?.price > raw.bids[0].price &&
    [...raw.asks, ...raw.bids].every((v) => v.price > 0 && v.size > 0)
      ? raw
      : null
  const [samples, keep] = useState<Book[]>([])
  if (book && book.exchangeAt > (samples.at(-1)?.exchangeAt ?? 0)) {
    const last = samples.at(-1)
    keep(last && book.exchangeAt - last.exchangeAt < 15000 ? [...samples.slice(-35), book] : [book])
  }
  const frames = useMemo(
    () =>
      market.data?.frames.map((f) => ({
        ...f,
        bars: normalizeCandles(f.bars).filter(
          (b) => b.time % tfMs(f.tf) === 0 && b.time + tfMs(f.tf) <= market.data!.at,
        ),
      })) ?? [],
    [market.data],
  )
  const all = frames.find((f) => f.tf === tf)?.bars ?? []
  const skip = Math.min(offset, Math.max(0, all.length - 10))
  const bars = all.slice(Math.max(0, all.length - skip - windowSize), all.length - skip)
  const start = bars[0]?.time,
    end = bars.at(-1)?.time
  const prints = useQuery({
    queryKey: ['eth-auction', tf, start, end],
    enabled: (mode === 'Volume' || mode === 'Footprint') && bars.length > 0,
    queryFn: () =>
      api.footprints('ETHUSD', tf, { from: start, to: (end ?? 0) + tfMs(tf) - 1, limit: windowSize }),
    retry: false,
    staleTime: 15000,
    refetchInterval: 30000,
  })
  const valid =
    prints.data?.filter((p) => bars.some((b) => b.time === p.openTime) && p.levels.length > 0) ?? []
  const hasGaps = bars.some((b, i) => i > 0 && b.time !== bars[i - 1].time + tfMs(tf))
  const last = bars.at(-1)
  const fresh =
    market.isSuccess && now - market.dataUpdatedAt < 40000 && last && now - last.time < tfMs(tf) * 2 + 15000
  function change(k: string, v: string) {
    const next = new URLSearchParams(params)
    if (v) next.set(k, v)
    else next.delete(k)
    next.delete('page')
    setParams(next, { replace: true })
    shift(0)
  }
  return (
    <section className="au-root" data-skin={theme} aria-label="ETH market analytics">
      <div className="au-header">
        <div className="au-name">
          <i />
          <strong>ETHUSD</strong>
          <span>
            {tf} · {skip ? 'History' : fresh ? 'Closed bars' : 'Last observed'}
          </span>
          {last && <strong>{fmt(last.close)}</strong>}
        </div>
        <select
          aria-label="Analytics theme"
          value={theme}
          onChange={(e) => {
            skin(e.target.value)
            try {
              localStorage.setItem('eth-auction-skin', e.target.value)
            } catch {
              /* private session */
            }
          }}
        >
          {['Midnight', 'Carbon', 'Paper white'].map((t) => (
            <option key={t}>{t}</option>
          ))}
        </select>
      </div>
      <div className="au-header">
        <div className="au-group" aria-label="Market view">
          {modes.map((v) => (
            <button key={v} aria-pressed={mode === v} onClick={() => change('lens', v)}>
              {v}
            </button>
          ))}
        </div>
        <button onClick={() => change('lens', '')}>Back to Vela</button>
      </div>
      <div className="au-work">
        <div className="au-main">
          {mode === 'Depth 3D' ? (
            book ? (
              <Terrain books={samples} />
            ) : (
              <Empty>Waiting for a fresh ETH order book.</Empty>
            )
          ) : !last ? (
            <Empty>
              {market.isPending ? 'Loading closed bars…' : 'No closed ETH candles available for this frame.'}
            </Empty>
          ) : mode === 'TPO' ? (
            <Profile time bars={bars} prints={[]} />
          ) : prints.isError ? (
            <Empty>Trade-level data unavailable. No volume inferred.</Empty>
          ) : prints.isPending ? (
            <Empty>Loading measured prints…</Empty>
          ) : mode === 'Volume' ? (
            <Profile time={false} bars={bars} prints={valid} />
          ) : (
            <Footprints prints={valid} />
          )}
        </div>
        <Ladder book={book} />
      </div>
      <footer className="au-header">
        {mode !== 'Depth 3D' && (
          <div className="au-group">
            <button
              disabled={skip >= all.length - 10}
              aria-label="Earlier bars"
              onClick={() => shift(skip + 8)}
            >
              ‹
            </button>
            <button disabled={!skip} onClick={() => shift(0)}>
              Latest
            </button>
            {[24, 48].map((v) => (
              <button key={v} aria-pressed={windowSize === v} onClick={() => resize(v)}>
                {v} bars
              </button>
            ))}
          </div>
        )}
        <span>
          {mode === 'Volume' || mode === 'Footprint'
            ? valid.length + '/' + bars.length + ' covered bars · '
            : ''}
          {mode === 'Footprint' ? 'Last 4 covered · 12 largest levels · ' : ''}
          {mode === 'TPO' ? 'Candle ranges · ' : ''}
          {hasGaps && mode !== 'Depth 3D' ? 'Bar gaps · ' : ''}
          {last && mode !== 'Depth 3D' ? clock(last.time) + ' IST · ' : ''}
          {book ? 'Depth updated ' + clock(book.exchangeAt) + ' IST' : 'Depth unavailable'}
        </span>
      </footer>
    </section>
  )
}
