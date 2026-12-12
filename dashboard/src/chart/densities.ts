import type { Density } from './liveMarket'

// ---- densities upgrade (decision 359): size bands from a per-coin base, order age, round prices ----

export type Band = 'small' | 'medium' | 'large'
export const BANDS: Band[] = ['small', 'medium', 'large']

export interface BandSettings {
  /** 'auto': the base is `baseMinutes` of the coin's 24-hour volume on the same venue; 'manual': `baseUsd` for every coin. */
  mode: 'auto' | 'manual'
  baseMinutes: number
  baseUsd: number
  /** Multiples of the base that make an order small, medium and large, ascending. */
  multipliers: [number, number, number]
  /** Per-coin base in USD, over both modes and both venues. */
  overrides: Record<string, number>
}

export const DEFAULT_BANDS: BandSettings = {
  mode: 'auto',
  baseMinutes: 1,
  baseUsd: 300_000,
  multipliers: [2, 3.5, 5],
  overrides: {},
}

/** The base size of an order for this coin and venue, USD; null when auto and the volume is unknown. */
export function densityBase(symbol: string, volume24h: number | null, s: BandSettings): number | null {
  const o = s.overrides[symbol]
  if (o && o > 0) return o
  if (s.mode === 'manual') return s.baseUsd > 0 ? s.baseUsd : null
  return volume24h && volume24h > 0 && s.baseMinutes > 0 ? (volume24h / 1440) * s.baseMinutes : null
}

/** The band of an order of `value` against `base`; null below the smallest band or without a base. */
export function densityBand(
  value: number,
  base: number | null,
  multipliers: BandSettings['multipliers'],
): Band | null {
  if (!base || !(base > 0)) return null
  const m = value / base
  return m >= multipliers[2] ? 'large' : m >= multipliers[1] ? 'medium' : m >= multipliers[0] ? 'small' : null
}

/**
 * How round a price is: 'round' with at most two significant digits (97,000; 3,400; 2.1), 'half' on the half step
 * between them (97,500; 3,450; 2.15), otherwise null. Resting orders cluster at such prices.
 */
export function roundness(price: number): 'round' | 'half' | null {
  if (!(price > 0) || !Number.isFinite(price)) return null
  const k = Math.floor(Math.log10(price))
  const on = (step: number) => {
    const q = price / step
    return Math.abs(q - Math.round(q)) < 1e-6 * Math.max(1, q)
  }
  if (on(10 ** (k - 1))) return 'round'
  if (on(5 * 10 ** (k - 2))) return 'half'
  return null
}

/** Parses "BTCUSD=5M, ETHUSD=800K" into per-coin bases; entries that do not read are left out. */
export function parseOverrides(text: string): Record<string, number> {
  const out: Record<string, number> = {}
  for (const part of text.split(/[,;\n]+/)) {
    const m = /^\s*([A-Za-z0-9]+)\s*[=:]\s*\$?\s*([\d.]+)\s*([kKmMbB]?)\s*$/.exec(part)
    if (!m) continue
    const n = Number(m[2]) * ({ k: 1e3, m: 1e6, b: 1e9 }[m[3].toLowerCase() as 'k' | 'm' | 'b'] ?? 1)
    if (n > 0) out[m[1].toUpperCase()] = n
  }
  return out
}
export function formatOverrides(o: Record<string, number>): string {
  const short = (v: number) =>
    v >= 1e9
      ? `${+(v / 1e9).toFixed(3)}B`
      : v >= 1e6
        ? `${+(v / 1e6).toFixed(3)}M`
        : v >= 1e3
          ? `${+(v / 1e3).toFixed(3)}K`
          : `${v}`
  return Object.entries(o)
    .map(([k, v]) => `${k}=${short(v)}`)
    .join(', ')
}

// ---- order age ----

/** One resting order as tracked between book reads. */
export interface AgeEntry {
  /** When it was first seen. */
  first: number
  /** When it was last seen. */
  last: number
  /** It was already resting when tracking of its market began, so it is at least as old as shown. */
  atStart: boolean
}
export interface AgeState {
  /** venue|symbol → the last time that market's book was read, and when the current run of reads began. */
  markets: Record<string, { last: number; since: number }>
  /** venue|symbol|side|price → entry */
  orders: Record<string, AgeEntry>
}
export const emptyAges = (): AgeState => ({ markets: {}, orders: {} })
export const marketKey = (venue: string, symbol: string) => `${venue}|${symbol}`
export const orderKey = (d: Pick<Density, 'venue' | 'symbol' | 'side' | 'price'>) =>
  `${d.venue}|${d.symbol}|${d.side}|${d.price}`

/**
 * Folds one read of some markets' books into the ages. `read` names every market whose book was read this time (a
 * market whose read failed is left as it was); `seen` holds the qualifying orders of those markets. An order is the
 * same order while a level at its price keeps qualifying; one missing for longer than `graceMs` (or whose market went
 * unread for that long) is forgotten and starts afresh when it shows again. A new order is dated at the read that first
 * saw it, so its age is short by up to one read interval, never long.
 */
export function updateAges(
  state: AgeState,
  read: string[],
  seen: Density[],
  now: number,
  graceMs: number,
): AgeState {
  const markets = { ...state.markets },
    orders = { ...state.orders }
  const fresh = new Set<string>()
  for (const mk of read) {
    const prev = markets[mk]
    if (!prev || now - prev.last > graceMs) {
      fresh.add(mk)
      markets[mk] = { last: now, since: now }
      for (const k of Object.keys(orders)) if (k.startsWith(mk + '|')) delete orders[k]
    } else markets[mk] = { last: now, since: prev.since }
  }
  const present = new Set<string>()
  for (const d of seen) {
    const mk = marketKey(d.venue, d.symbol)
    if (!markets[mk]) continue
    const k = orderKey(d)
    present.add(k)
    const e = orders[k]
    orders[k] = e ? { ...e, last: now } : { first: now, last: now, atStart: fresh.has(mk) }
  }
  const readSet = new Set(read)
  for (const [k, e] of Object.entries(orders)) {
    const mk = k.split('|').slice(0, 2).join('|')
    const m = markets[mk]
    if (!m || now - m.last > graceMs || (readSet.has(mk) && !present.has(k) && now - e.last > graceMs))
      delete orders[k]
  }
  for (const [mk, m] of Object.entries(markets)) if (now - m.last > 10 * graceMs) delete markets[mk]
  return { markets, orders }
}

/** "4 min", "≥ 12 min", "1 h 05", from an entry; null when the order is not tracked. */
export function ageLabel(e: AgeEntry | undefined, now: number): string | null {
  if (!e) return null
  const s = Math.max(0, (now - e.first) / 1000)
  const body =
    s < 60
      ? `${Math.round(s)} s`
      : s < 3600
        ? `${Math.floor(s / 60)} min`
        : `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}`
  return e.atStart ? `≥ ${body}` : body
}
