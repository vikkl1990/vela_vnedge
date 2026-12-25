// Browser-only preview. Only reads public market inputs and the assigned source.
// No scanner queue, decision, order, journal or evidence writes.
import { velaChartSource } from '../../../shared/velaAuthor'
import { Indicator, PineTS } from 'pinets'
import { api } from '../api/client'
import type { Candle } from '../api/types'
import { signalSymbolInfo } from '../../../shared/signalMetadata'
import { deltaToVelaTf, tfMs, velaToDeltaTf, DELTA_TIMEFRAMES } from '../lib/timeframes'
import { normalizeCandles } from './candleQuality'
import {
  contextFrames,
  contextStart,
  fourBarFrames,
  formingAlert,
  previewWindow,
  type Observation,
  type Preview,
} from '../lib/ethForming'

const symbol = 'ETHUSD'
const scripts = new Map<string, { program: Indicator; zone?: string; at: number }>()
const cache = new Map<string, { bars: Candle[]; at: number }>()
let primary: { tf: string; time: number; bars: Candle[] } | undefined
let tickSize = 0
let history: Candle[] = []
let refreshed = 0
async function context(tf: string, at: number) {
  const step = 1800000,
    end = Math.floor(at / step) * step,
    from = contextStart(tf, at)
  if (!history.length || end - history.at(-1)!.time > step || at - refreshed > 120000) {
    history = normalizeCandles(
      await api.candles({ symbol, tf: '30m', limit: 3200, from: end - 3199 * step, to: at }),
    )
    refreshed = at
  } else if (history.at(-1)!.time !== end || at - refreshed > 10000) {
    const recent = await api.candles({ symbol, tf: '30m', limit: 3, from: end - 2 * step, to: at })
    history = normalizeCandles([...history, ...recent]).slice(-9400)
    refreshed = at
  }
  // Fetch older pages once, only for scripts needing calendar context.
  for (let page = 0; history.length && history[0].time > from && page < 2; page++) {
    const until = history[0].time - step
    const prior = await api.candles({
      symbol,
      tf: '30m',
      limit: 4000,
      from: Math.max(from, until - 3999 * step),
      to: until,
    })
    history = normalizeCandles([...prior, ...history])
  }
  if (!history.length || history[0].time > from) throw Error('Short context')
  return contextFrames(
    tf,
    history.filter((b) => b.time >= from && b.time <= end),
    at,
  )
}

async function script(id: string, tf: string) {
  const key = id + '/' + tf
  const cached = scripts.get(key)
  if (cached && Date.now() - cached.at < 120000) return cached
  const s = await api.scannerSource(id)
  if (
    !s.patched ||
    s.cohort ||
    s.id !== id ||
    /^\s*import\s/m.test(s.patched) ||
    /\brequest\.footprint\s*\(/.test(s.patched)
  )
    throw Error('Unsupported script')
  const program = new Indicator(velaChartSource(id, s.patched, tf))
  for (const [key, value] of Object.entries(s.inputs ?? {}))
    (program.input as Record<string, unknown>)[key] = value
  const data = { program, zone: s.timezone, at: Date.now() }
  if (scripts.size >= 24) scripts.delete(scripts.keys().next().value!)
  scripts.set(key, data)
  return data
}

function duration(tf: string, start: number) {
  if (tf === '1w') return 604800000
  if (tf === '1M' || tf === '3M') {
    const d = new Date(start)
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + parseInt(tf), 1) - start
  }
  return tfMs(tf)
}

async function preview(o: Observation) {
  const { tf, bar, at } = o
  if (!tickSize) tickSize = (await api.markets()).find((m) => m.symbol === symbol)?.tickSize ?? 0
  if (!(tickSize > 0)) throw Error('No tick size')
  const { program, zone } = await script(o.scannerId, o.tf)
  if (primary?.time !== bar.time || primary.tf !== tf) {
    primary = { tf, time: bar.time, bars: normalizeCandles(await api.candles({ symbol, tf, limit: 1001 })) }
    cache.clear()
  }
  const bars = previewWindow(primary.bars, o)
  if (!bars) {
    primary = undefined
    throw Error('Incomplete history')
  }
  let missing = ''
  const provider = {
    configure() {},
    async getSymbolInfo() {
      return signalSymbolInfo(symbol, tickSize, zone)
    },
    async getMarketData(tickerId: string, resolution: string, limit?: number) {
      const other = resolution === '3M' ? '3M' : velaToDeltaTf(resolution)
      try {
        if (!/^(DELTA:)?ETHUSD$/i.test(tickerId)) throw Error('Unexpected symbol')
        let series = bars
        if (['4m', '12m', '20m'].includes(other) && tfMs(other) === 4 * tfMs(tf)) {
          series = fourBarFrames(bars, tfMs(tf))
        } else if (![...DELTA_TIMEFRAMES, '1w', '1M', '3M'].includes(other)) {
          throw Error('Unsupported frame')
        } else if (other !== tf && !['1m', '3m', '5m', '15m', '30m'].includes(other)) {
          // A higher frame is context; the chart's own frame, whatever it is, uses its own bars.
          series = await context(other, at)
        } else if (other !== tf) {
          let saved = cache.get(other)
          if (!saved || at - saved.at > 15000) {
            const count = Math.min(4000, Math.ceil((1000 * tfMs(tf)) / duration(other, bar.time)) + 300)
            const from = at - duration(other, bar.time) * (count + 2)
            const rows = normalizeCandles(
              await api.candles({ symbol, tf: other, limit: count, from, to: at }),
            )
            if (!rows.length || rows.at(-1)!.time + duration(other, rows.at(-1)!.time) < at)
              throw Error('Stale secondary series')
            saved = { at, bars: rows }
            cache.set(other, saved)
          }
          series = saved.bars.filter((b) => b.time <= bar.time)
        }
        return series.slice(-(limit || series.length)).map((b) => ({
          ...b,
          openTime: b.time,
          // Evaluate “if closed now” at the actual observation. This private copy
          // never changes the time of the Delta candle on the chart or in Paper.
          closeTime: other === tf && b.time === bar.time ? at : b.time + duration(other, b.time),
          quoteAssetVolume: 0,
          numberOfTrades: 0,
          takerBuyBaseAssetVolume: 0,
          takerBuyQuoteAssetVolume: 0,
          ignore: 0,
        }))
      } catch (e) {
        missing =
          other + (e instanceof Error && e.message === 'Stale secondary series' ? ' stale' : ' unavailable')
        throw e
      }
    },
  }
  const pine = new PineTS(
    provider as unknown as ConstructorParameters<typeof PineTS>[0],
    symbol,
    deltaToVelaTf(tf),
    bars.length,
  )
  pine.setAlertMode('all')
  pine.setMaxLoops(200000)
  try {
    const ctx = await pine.run(program)
    if (missing) throw Error('Missing inputs')
    return formingAlert(ctx.alerts ?? [], bars.length - 1)
  } catch (e) {
    if (missing) throw new FrameError(missing)
    throw e
  }
}

class FrameError extends Error {}
self.onmessage = async ({ data: o }: MessageEvent<Observation>) => {
  const reply: Preview = {
    tf: o.tf,
    scannerId: o.scannerId,
    at: o.at,
    price: o.bar.close,
    time: o.bar.time,
    message: null,
  }
  try {
    reply.message = await preview(o)
  } catch (e) {
    reply.error =
      e instanceof FrameError
        ? e.message
        : e instanceof Error &&
            ['No tick size', 'Incomplete history', 'Unsupported script'].includes(e.message)
          ? e.message
          : 'Preview unavailable'
  }
  self.postMessage(reply)
}
