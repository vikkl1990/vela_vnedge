import type {
  NativeIndicatorContext,
  NativeIndicatorDescriptor,
  NativeIndicatorOutput,
  OHLCV,
  TimelineMark,
} from '@luxalgo/vela'
import { ema, step } from '../../../meme/scanners.ts'
import type { Bar, Frame, Receipt } from '../../../shared/meme.ts'

// Start both EMAs on the desk's first verified close, exactly as the scanner does.
export function memeOverlay(bars: readonly OHLCV[]): NativeIndicatorOutput {
  const closes = bars.map((b) => b.close)
  const fast = ema(closes, 9),
    slow = ema(closes, 21)
  const line = (period: number, values: number[], color: string) => ({
    kind: 'line' as const,
    id: 'meme-ema-' + period,
    title: 'EMA ' + period,
    paneId: '',
    points: bars.map(({ time }, i) => ({ time, value: values[i] })),
    style: { color, width: 2, lineStyle: 'solid' as const },
  })
  return {
    series: [
      line(9, fast, '#ffbe57'),
      line(21, slow, '#6eafff'),
      {
        kind: 'markers',
        id: 'meme-crosses',
        paneId: '',
        title: 'EMA crosses',
        markers: bars.flatMap(({ time, volume }, i) => {
          if (!i || !volume) return []
          const up = fast[i] > slow[i] && fast[i - 1] <= slow[i - 1]
          const down = fast[i] < slow[i] && fast[i - 1] >= slow[i - 1]
          if (!up && !down) return []
          return [
            {
              time,
              position: up ? ('belowBar' as const) : ('aboveBar' as const),
              shape: up ? 'arrowUp' : 'arrowDown',
              color: up ? '#48e6ac' : '#ff708a',
              size: 'small' as const,
            },
          ]
        }),
      },
    ],
  }
}

export const memeAverages: NativeIndicatorDescriptor = {
  type: 'vnedge.meme-ema',
  title: 'EMA 9 / 21',
  paneHint: 'price',
  overlay: true,
  legend: false,
  inputsSchema: () => [],
  defaultInputs: () => ({}),
  create() {
    let context: NativeIndicatorContext | null = null
    const paint = () => context?.emit(memeOverlay(context.bars()))
    return {
      start(ctx) {
        context = ctx
        paint()
      },
      onBars: paint,
      onViewport() {},
      setInputs() {},
      suspend() {},
      resume: paint,
      stop() {
        context = null
      },
    }
  },
}

export function memeFillMarks(fills: Receipt[], symbol: string, tf: Frame, bars: Bar[]): TimelineMark[] {
  if (!bars.length) return []
  const end = bars.at(-1)!.time + step(tf)
  return fills
    .filter((f) => f.symbol === symbol && f.tf === tf && f.time >= bars[0].time && f.time < end)
    .map((f) => {
      const entry = f.net === null
      const title = f.scanner + ' · ' + f.side + ' · ' + f.reason
      const ist = new Date(f.time).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata' })
      const text = symbol + ' · ' + tf + ' · ' + ist + ' IST · ' + f.qty + ' @ ' + f.price
      return {
        id: f.order,
        time: f.time,
        group: 'bot-fills',
        title,
        glyph: { letter: entry ? 'E' : 'X', color: entry ? '#1878f2' : '#9955cc' },
        tooltip: title + ' · ' + text,
        content: { text },
      }
    })
}
