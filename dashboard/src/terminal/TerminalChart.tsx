import { useQuery } from '@tanstack/react-query'
import { useMemo, useState, useRef, useEffect, type PointerEvent } from 'react'
import {
  type Bar,
  type Frame,
  type Market,
  type Level,
  frames,
  bands,
  decimal,
  size,
  clock,
  symbol,
  sec,
} from './market'
import { chartBars, type Instrument } from './useTerminal'

type Options = {
  bands: boolean
  volume: boolean
  levels: boolean
  scale: boolean
  density: boolean
  compare: boolean
}
type Props = {
  m: Market
  tf: Frame
  setFrame?: (f: Frame) => void
  inst: Instrument
  btc: Instrument
  now: number
  options: Options
  walls: Level[]
  alerts: number[]
  alertAt: (n: number) => void
}
function Plot({
  all,
  refBars,
  tf,
  options,
  walls,
  alerts,
  inst,
  alertAt,
  large,
}: { all: Bar[]; refBars?: Bar[]; large: boolean } & Pick<
  Props,
  'tf' | 'options' | 'walls' | 'alerts' | 'inst' | 'alertAt'
>) {
  const wrapper = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(420)
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null)
  const [anchor, setAnchor] = useState<{ price: number; i: number } | null>(null)
  const [count, setCount] = useState(large ? 160 : 80)
  useEffect(() => {
    const el = wrapper.current!
    const resize = new ResizeObserver((entries) =>
      setWidth(Math.max(230, Math.floor(entries[0].contentRect.width))),
    )
    resize.observe(el)
    return () => resize.disconnect()
  }, [])
  const w = width - 72,
    h = large ? Math.max(265, Math.min(660, window.innerHeight - 245)) : width < 440 ? 192 : 235
  const n = Math.min(all.length, count)
  const data = useMemo(
    () =>
      all.slice(-n).map((b, i) => ({ ...b, band: options.bands ? bands(all, all.length - n + i) : null })),
    [n, all, options.bands],
  )
  const last = data.at(-1)
  if (!last) return <div className="tm-empty">Waiting for candles…</div>
  const px = last.close
  let top = Math.max(...data.map((v) => Math.max(v.high, v.band?.[0] ?? v.high)))
  let bottom = Math.min(...data.map((v) => Math.min(v.low, v.band?.[2] ?? v.low)))
  if (options.scale) {
    top = Math.max(top, px * 1.03)
    bottom = Math.min(bottom, px * 0.97)
  }
  const pad = Math.max(px * 0.00005, (top - bottom) * 0.075)
  top += pad
  bottom -= pad
  const step = w / data.length,
    x = (i: number) => (i + 0.5) * step,
    y = (p: number) => 9 + ((top - p) / (top - bottom)) * (h - 19)
  const max = Math.max(...data.map((v) => v.volume), 1)
  const idx = cursor ? Math.max(0, Math.min(data.length - 1, Math.floor(cursor.x / step))) : data.length - 1
  const current = data[idx],
    at = cursor ? top - ((cursor.y - 9) / (h - 19)) * (top - bottom) : px
  const refs = new Map(refBars?.map((r) => [r.time, r.close]))
  const refFirst = refs.get(data[0].time)
  const line = (price: number, text: string, tone: string, key: string) =>
    price < bottom || price > top ? null : (
      <g key={key}>
        <line x1={0} x2={w} y1={y(price)} y2={y(price)} stroke={tone} strokeDasharray="5 4" opacity=".85" />
        <text x={4} y={y(price) - 3} fill={tone}>
          {text}
        </text>
      </g>
    )
  function point(e: PointerEvent<SVGSVGElement>) {
    const box = e.currentTarget.getBoundingClientRect()
    const x = Math.max(0, Math.min(w - 1, e.clientX - box.left)),
      py = Math.max(9, Math.min(h - 10, e.clientY - box.top))
    setCursor({ x, y: py })
    if (e.shiftKey || e.buttons === 4)
      setAnchor((a) => a ?? { price: top - ((py - 9) / (h - 19)) * (top - bottom), i: Math.floor(x / step) })
    else setAnchor(null)
  }
  return (
    <div ref={wrapper} className="tm-plot">
      <svg
        role="img"
        aria-label={'Candles ' + tf + ' in IST'}
        width="100%"
        height={h + 21}
        viewBox={'0 0 ' + width + ' ' + (h + 21)}
        onPointerMove={point}
        onPointerDown={point}
        onPointerLeave={() => {
          setCursor(null)
          setAnchor(null)
        }}
        onAuxClick={(e) => e.preventDefault()}
      >
        {[0.1, 0.35, 0.6, 0.85].map((k) => (
          <g key={k}>
            <path d={'M0 ' + y(top - k * (top - bottom)) + 'h' + w} stroke="var(--border)" />
            {Math.abs(y(top - k * (top - bottom)) - y(at)) > 18 && (
              <text x={w + 6} y={y(top - k * (top - bottom)) + 4}>
                {decimal(top - k * (top - bottom))}
              </text>
            )}
          </g>
        ))}
        {data.map((b, i) => {
          const color = b.close >= b.open ? 'var(--gain)' : 'var(--loss)'
          return (
            <g key={b.time} fill={color}>
              {options.volume && (
                <rect
                  x={i * step}
                  y={h - (40 * b.volume) / max}
                  width={Math.max(1, step - 1)}
                  height={(40 * b.volume) / max}
                  opacity=".28"
                />
              )}
              <line x1={x(i)} x2={x(i)} y1={y(b.high)} y2={y(b.low)} stroke={color} />
              <rect
                x={i * step + Math.min(0.6, step * 0.15)}
                width={Math.max(0.6, step - 1.2)}
                y={Math.min(y(b.open), y(b.close))}
                height={Math.max(1, Math.abs(y(b.open) - y(b.close)))}
              />
              {i % Math.ceil(76 / step) === 0 && x(i) < w - 26 && (
                <text fill="var(--muted)" x={Math.max(0, x(i) - 14)} y={h + 15}>
                  {clock(b.time, tf === '1d' || tf === '4h')}
                </text>
              )}
            </g>
          )
        })}
        {options.bands &&
          [0, 1, 2].map((k) => (
            <polyline
              key={k}
              points={data.map((c, i) => (c.band ? x(i) + ',' + y(c.band[k]) : '')).join(' ')}
              stroke={k === 1 ? 'var(--muted-2)' : 'var(--gain)'}
              strokeWidth="1.1"
              opacity=".75"
              fill="none"
            />
          ))}
        {options.compare && refFirst && (
          <polyline
            points={data
              .map((b, i) =>
                refs.has(b.time) ? x(i) + ',' + y((data[0].close * refs.get(b.time)!) / refFirst) : '',
              )
              .join(' ')}
            stroke="var(--warn)"
            strokeWidth="1.4"
            fill="none"
          />
        )}
        {options.scale &&
          [0.97, 1.03].map((i) => line(px * i, i > 1 ? '+3%' : '−3%', 'var(--warn)', 'scale' + i))}
        {options.levels &&
          inst.day && [
            line(inst.day.high, '24h high', 'var(--loss)', 'high'),
            line(inst.day.low, '24h low', 'var(--loss)', 'low'),
          ]}
        {options.levels && [
          line(Math.max(...data.map((r) => r.high)), '', 'var(--loss)', 'top'),
          line(Math.min(...data.map((r) => r.low)), '', 'var(--gain)', 'bottom'),
        ]}
        {options.density &&
          walls
            .slice(0, 5)
            .map((b) =>
              line(b.price, '', b.side === 'bid' ? 'var(--gain)' : 'var(--loss)', 'wall' + b.price),
            )}
        {alerts.map((v, i) => line(v, 'Alert', 'var(--warn)', 'a' + i))}
        {cursor && (
          <path
            stroke="var(--muted-2)"
            strokeDasharray="3 3"
            d={'M' + x(idx) + ' 0v' + h + ' M0 ' + cursor.y + 'h' + w}
          />
        )}
        {anchor && cursor && (
          <line
            x1={x(anchor.i)}
            y1={y(anchor.price)}
            x2={x(idx)}
            y2={cursor.y}
            stroke="var(--warn)"
            strokeWidth={2}
          />
        )}
        <path d={'M0 ' + y(px) + 'h' + w} stroke="var(--accent-3)" strokeDasharray="2 3" />
        <rect x={w} y={y(at) - 9} width={72} height={18} rx={3} fill="var(--surface-3)" />
        <text x={w + 4} y={y(at) + 4} fill="var(--text)">
          {decimal(at)}
        </text>
      </svg>
      <div className="tm-meta">
        <span>
          {clock(current.time, tf === '1d')} · {decimal(current.close)} · Vol {size(current.volume)}
        </span>
        {anchor && (
          <strong>
            {((at / anchor.price - 1) * 100).toFixed(3)}% · {Math.abs(idx - anchor.i)} bars
          </strong>
        )}
        <div>
          <button
            aria-label="Zoom out"
            disabled={count >= 240}
            onClick={() => setCount(Math.min(240, count + 25))}
          >
            −
          </button>
          <button
            aria-label="Zoom in"
            disabled={count <= 25}
            onClick={() => setCount(Math.max(25, count - 25))}
          >
            +
          </button>
          <button title="Set alert at last price" onClick={() => alertAt(px)}>
            + Alert
          </button>
        </div>
      </div>
      {large && (
        <div className="tm-meta">
          O {decimal(current.open)} · H {decimal(current.high)} · L {decimal(current.low)} · C{' '}
          {decimal(current.close)} · Shift or middle-drag to measure
        </div>
      )}
    </div>
  )
}
export default function TerminalChart(props: Props) {
  const { inst, m, tf, setFrame, now } = props
  const dlg = useRef<HTMLDialogElement>(null)
  const [big, setBig] = useState(false)
  const realtime = tf === '1m' || tf === '5m'
  const query = useQuery({
    queryKey: ['terminal-bars', m, tf],
    enabled: !realtime,
    queryFn: ({ signal }) => chartBars(m, tf, signal),
    refetchInterval: 5000,
    retry: false,
  })
  const all = realtime ? inst.bars[tf] : query.data
  const latest = all?.at(-1)
  const stale =
    !latest ||
    now - latest.time > sec(tf) * 1000 + 8000 ||
    (realtime ? now - inst.last > 10000 : now - query.dataUpdatedAt > 15000)
  const title = symbol(m) + (m === 'spot' ? ' spot' : ' futures')
  function expand() {
    setBig(true)
    dlg.current?.showModal()
  }
  const inner = (large: boolean) => (
    <>
      <div className="tm-line">
        <b>{title}</b>
        {setFrame ? (
          <select
            aria-label={title + ' timeframe'}
            value={tf}
            onChange={(e) => setFrame(e.target.value as Frame)}
          >
            {frames.map((f) => (
              <option key={f}>{f}</option>
            ))}
          </select>
        ) : (
          <span>{tf}</span>
        )}
        <span className={stale ? 'tm-warn' : latest.close >= latest.open ? 'gain' : 'loss'}>
          {latest ? (stale ? 'Delayed · ' : '') + decimal(latest.close) : 'Connecting'}
        </span>
        {large ? (
          <button onClick={() => dlg.current?.close()}>Close</button>
        ) : (
          <button aria-label={'Expand ' + title + ' ' + tf} onClick={expand}>
            ⤢
          </button>
        )}
      </div>
      {latest && all ? (
        <Plot
          {...props}
          key={m + tf}
          large={large}
          refBars={m === 'btc' ? undefined : props.btc.bars[tf]}
          all={all}
        />
      ) : (
        <div className="tm-empty">
          {query.isError ? 'Candles unavailable' : 'Waiting for exchange candles…'}
        </div>
      )}
    </>
  )
  return (
    <article
      className="tm-card tm-chart"
      onContextMenu={(e) => {
        e.preventDefault()
        if (!big) expand()
      }}
    >
      {inner(false)}
      <dialog ref={dlg} onClose={() => setBig(false)}>
        {big && inner(true)}
      </dialog>
    </article>
  )
}
