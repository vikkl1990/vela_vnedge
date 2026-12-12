import type { NativeIndicatorContext, NativeIndicatorDescriptor, NativeIndicatorOutput } from '@luxalgo/vela'
import type { Band } from './densities'

/**
 * Decision 362: densities drawn on the chart, after ScalpBoard's density lines. Each large resting order of the chart's
 * market is a line at its price from the bar where this browser first saw it (so the line's start reads the order's
 * age) running to the right edge, coloured by band: Delta India solid, Binance dashed. A label at the right names the
 * venue, size, band and age. Display only: a line cannot be dragged into an order.
 */
export const DENSITY_LEVELS = 'vnedge.density-levels'

export interface DensityLine {
  key: string
  venue: 'binance' | 'delta'
  side: 'bid' | 'ask'
  price: number
  value: number
  band: Band
  /** When this browser first saw the order, epoch ms. */
  first: number
  /** "≥ 20 min", "4 min"… */
  age: string | null
}
export interface DensityOverlayPayload {
  symbol: string
  lines: DensityLine[]
}

export const BAND_COLOR: Record<Band, string> = { small: '#8b949e', medium: '#e0b04a', large: '#a371f7' }
const WIDTH: Record<Band, number> = { small: 1, medium: 2, large: 3 }

const usd = (v: number) =>
  v >= 1e9
    ? `${(v / 1e9).toFixed(2)}B`
    : v >= 1e6
      ? `${(v / 1e6).toFixed(2)}M`
      : v >= 1e3
        ? `${(v / 1e3).toFixed(0)}K`
        : v.toFixed(0)

/** The lines and labels for one payload against the chart's bars; nothing for another market or an empty chart. */
export function densityOverlayOutput(
  ctx: Pick<NativeIndicatorContext, 'id' | 'symbol' | 'bars'>,
  p: DensityOverlayPayload,
): NativeIndicatorOutput {
  const out: Required<Pick<NativeIndicatorOutput, 'lines' | 'labels'>> = { lines: [], labels: [] }
  if (ctx.symbol.replace(/^delta:/, '') !== p.symbol || !Array.isArray(p.lines)) return out
  const bars = ctx.bars()
  const last = bars[bars.length - 1]
  if (!last) return out
  const step = bars.length > 1 ? last.time - bars[bars.length - 2].time : 60_000
  const firstBar = bars[0].time,
    right = last.time + step
  for (const l of p.lines) {
    if (!(l.price > 0) || !(l.band in BAND_COLOR)) continue
    // the bar the order was first seen in, never before the loaded history or after the last bar
    const left = Math.min(last.time, Math.max(firstBar, l.first - (l.first % step)))
    const color = BAND_COLOR[l.band]
    out.lines.push({
      id: `${ctx.id}:${l.key}`,
      paneId: '',
      xloc: 'bar_time',
      x1: left,
      y1: l.price,
      x2: right,
      y2: l.price,
      extend: 'right',
      color: color + (l.venue === 'binance' ? 'b3' : ''),
      invisible: false,
      width: WIDTH[l.band],
      style: l.venue === 'binance' ? 'dashed' : 'solid',
      arrowLeft: false,
      arrowRight: false,
      overlay: true,
    })
    out.labels.push({
      id: `${ctx.id}:${l.key}:label`,
      paneId: '',
      xloc: 'bar_time',
      x: right,
      y: l.price,
      yloc: 'price',
      text: `${l.venue === 'binance' ? 'Binance' : 'Delta'} ${l.side} $${usd(l.value)} ${l.band}${l.age ? ` · ${l.age}` : ''}`,
      style: 'label_left',
      color: color + '33',
      textColor: color,
      size: 'small',
      textAlign: 'left',
      fontFamily: 'monospace',
      tooltip: `${l.venue === 'binance' ? 'Binance futures' : 'Delta India'} ${l.side === 'bid' ? 'bid (below the price)' : 'ask (above the price)'}: $${usd(l.value)} resting, ${l.band} band${l.age ? `, resting ${l.age}` : ''}`,
      overlay: true,
    })
  }
  return out
}

export const densityLevelsIndicator: NativeIndicatorDescriptor = {
  type: DENSITY_LEVELS,
  title: 'Densities',
  paneHint: 'price',
  overlay: true,
  multiInstance: false,
  legend: false,
  inputsSchema: () => [],
  defaultInputs: () => ({}),
  create() {
    let context: NativeIndicatorContext | null = null
    let payload = ''
    const paint = () => {
      if (!context) return
      let out: NativeIndicatorOutput = { lines: [], labels: [] }
      try {
        // live books only: a bar replay shows the past, and today's orders do not belong in it
        if (context.live) out = densityOverlayOutput(context, JSON.parse(payload) as DensityOverlayPayload)
      } catch {
        /* malformed display data must not break the chart */
      }
      context.emit(out)
    }
    return {
      start(c, inputs) {
        context = c
        payload = String(inputs.levels ?? '')
        paint()
      },
      setInputs(inputs) {
        const next = String(inputs.levels ?? '')
        if (next !== payload) {
          payload = next
          paint()
        }
      },
      // the lines run to the newest bar
      onBars: () => paint(),
      onViewport() {},
      suspend() {},
      resume: () => paint(),
      stop() {
        context = null
      },
    }
  },
}
