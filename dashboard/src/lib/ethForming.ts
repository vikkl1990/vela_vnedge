import type { Candle } from '../api/types'
import { validCandle } from '../chart/candleQuality.ts'
import { ETH_SCALPING_FRAMES, tfMs } from './timeframes.ts'

export type Observation = { tf: string; scannerId: string; bar: Candle; at: number }
export type Preview = Pick<Observation, 'tf' | 'scannerId' | 'at'> & {
  time: number
  price: number
  message: string | null
  error?: string
}

export function currentPreview(p: Preview, tf: string, ids: readonly string[], now: number) {
  const interval = tfMs(tf)
  return (
    p.tf === tf &&
    ETH_SCALPING_FRAMES.includes(tf) &&
    ids.includes(p.scannerId) &&
    p.at <= now &&
    now - p.at < 15000 &&
    p.at >= p.time &&
    p.time === Math.floor(now / interval) * interval &&
    Number.isFinite(p.price) &&
    p.price > 0
  )
}

// Use the live stream for the open candle. Never splice over a gap with an old tick.
export function previewWindow(bars: Candle[], { tf, bar, at }: Observation) {
  const step = tfMs(tf)
  if (!ETH_SCALPING_FRAMES.includes(tf) || !validCandle(bar) || Math.floor(at / step) * step !== bar.time)
    return null
  const prior = bars.filter((b) => b.time < bar.time).slice(-999)
  if (
    prior.length !== 999 ||
    !prior.every((b, i) => validCandle(b) && b.time === bar.time - (999 - i) * step)
  )
    return null
  return [...prior, bar]
}

// Show the author's actual text. Never infer an entry, side, fill or exit from a keyword.
export function formingAlert(
  alerts: readonly { bar_index: number; message?: unknown; title?: unknown }[],
  lastIndex: number,
) {
  const messages = new Set<string>()
  for (const a of alerts) {
    if (a.bar_index !== lastIndex) continue
    const title =
      typeof a.title === 'object' && a.title !== null ? (a.title as { title?: unknown }).title : a.title
    const value = typeof a.message === 'string' && a.message.trim() ? a.message : title
    if (typeof value !== 'string' || !value.trim()) continue
    let text = value.trim().replace(/\s+/g, ' ')
    if (text.startsWith('{')) {
      try {
        const data = JSON.parse(text)
        const fields = ['action', 'event', 'side', 'entry', 'price', 'level', 'sl', 'tp1', 'tp2', 'tp3']
          .filter((key) => ['string', 'number'].includes(typeof data[key]))
          .map((key) => key + ' ' + String(data[key]))
        if (fields.length) text = fields.join(' · ')
      } catch {
        /* Keep the author's text when it isn't a JSON webhook. */
      }
    }
    messages.add(text.slice(0, 140))
  }
  return [...messages].slice(0, 3).join(' · ') || null
}

// Synapse requests 4× the chart interval. Delta has no direct 4m, 12m or 20m
// stream. Aggregate contiguous samples from UTC boundaries. Drop the unobserved
// left edge and keep only the observed portion of the currently forming bucket.
export function fourBarFrames(rows: readonly Candle[], step: number) {
  const out: Candle[] = []
  for (const [i, b] of rows.entries()) {
    if (!validCandle(b) || b.time % step !== 0 || (i && b.time !== rows[i - 1].time + step))
      throw Error('Discontinuous frame')
    if (b.time % (4 * step) === 0) {
      out.push({ ...b })
      continue
    }
    const current = out.at(-1)
    if (!current) continue
    current.high = Math.max(current.high, b.high)
    current.low = Math.min(current.low, b.low)
    current.close = b.close
    current.volume += b.volume
  }
  if (!out.length) throw Error('Missing frame')
  return out
}
