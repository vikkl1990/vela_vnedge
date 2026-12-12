/**
 * Live market panel, shared logic (decision 356): tape windows and a depth ladder for two venues side by side —
 * Binance USDT perpetuals as the reference market, Delta India as the venue the bot trades on. Everything is in
 * quote currency (USD or USDT) so the two can be read against each other. Display only.
 */
export const TAPE_WINDOWS = [5, 15, 30, 60, 120, 300] as const

export interface TapeRow {
  seconds: number
  /** Aggressor volume in quote currency. */
  buy: number
  sell: number
  buyTrades: number
  sellTrades: number
}
export interface LadderLevel {
  price: number
  /** Resting size in quote currency. */
  value: number
  /** Share of the largest level shown on either side, 0–1, for the bar. */
  bar: number
  /** A resting order well above its neighbours (a "density"). */
  large: boolean
}
export interface Ladder {
  bids: LadderLevel[]
  asks: LadderLevel[]
  bidTotal: number
  askTotal: number
}
export interface VenueView {
  status: 'connecting' | 'live' | 'stale' | 'unavailable'
  note?: string
  last: number | null
  bid: number | null
  ask: number | null
  tape: TapeRow[]
  ladder: Ladder | null
  /** The trade log, newest first. */
  trades: TradePrint[]
  /** The market's 24-hour volume on this venue, USD; sizes the ladder's density bands (decision 362). */
  volume24h?: number | null
}

/** Delta's USD-margined perpetual `BTCUSD` trades on Binance futures as `BTCUSDT`. */
export function binanceSymbol(deltaSymbol: string): string | null {
  return /^[A-Z0-9]+USD$/.test(deltaSymbol) ? `${deltaSymbol}T` : null
}

/** One-second buckets of aggressor volume, kept for the longest window. */
export class TapeBuckets {
  private buckets = new Map<number, { buy: number; sell: number; buyTrades: number; sellTrades: number }>()
  add(atMs: number, side: 'buy' | 'sell', value: number, nowMs = Date.now()): void {
    if (!(value > 0)) return
    const sec = Math.floor(Math.min(atMs, nowMs) / 1000)
    const keep = TAPE_WINDOWS[TAPE_WINDOWS.length - 1]
    if (sec <= Math.floor(nowMs / 1000) - keep) return
    let b = this.buckets.get(sec)
    if (!b) {
      b = { buy: 0, sell: 0, buyTrades: 0, sellTrades: 0 }
      this.buckets.set(sec, b)
      const cut = Math.floor(nowMs / 1000) - keep
      for (const k of this.buckets.keys()) if (k < cut) this.buckets.delete(k)
    }
    if (side === 'buy') {
      b.buy += value
      b.buyTrades++
    } else {
      b.sell += value
      b.sellTrades++
    }
  }
  rows(nowMs = Date.now()): TapeRow[] {
    const nowSec = Math.floor(nowMs / 1000)
    return TAPE_WINDOWS.map((seconds) => {
      const r: TapeRow = { seconds, buy: 0, sell: 0, buyTrades: 0, sellTrades: 0 }
      for (const [sec, b] of this.buckets) {
        if (sec <= nowSec - seconds || sec > nowSec) continue
        r.buy += b.buy
        r.sell += b.sell
        r.buyTrades += b.buyTrades
        r.sellTrades += b.sellTrades
      }
      return r
    })
  }
}

const median = (xs: number[]): number => {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
}

/**
 * The nearest `depth` levels of each side, best first. `unit` turns a level's (price, size) into quote currency: a
 * Binance size is in coins, a Delta size in contracts of `contractValue` coins. A level is "large" when it holds at
 * least `largeX` times the median level of its own side and a tenth of that side's shown depth.
 */
export function buildLadder(
  bids: Array<[number, number]>,
  asks: Array<[number, number]>,
  unit: number,
  depth = 12,
  largeX = 4,
): Ladder {
  const side = (levels: Array<[number, number]>, sign: number) =>
    levels
      .filter(([p, s]) => p > 0 && s > 0)
      .sort((a, b) => sign * (a[0] - b[0]))
      .slice(0, depth)
      .map(([price, size]) => ({ price, value: price * size * unit }))
  const b = side(bids, -1),
    a = side(asks, 1)
  const top = Math.max(1e-12, ...b.map((l) => l.value), ...a.map((l) => l.value))
  const mark = (levels: Array<{ price: number; value: number }>): LadderLevel[] => {
    const m = median(levels.map((l) => l.value)),
      total = levels.reduce((sum, l) => sum + l.value, 0)
    return levels.map((l) => ({
      ...l,
      bar: l.value / top,
      // far above its neighbours, and a real share of the side: a book of dust has no "large" orders
      large: levels.length >= 4 && m > 0 && l.value >= largeX * m && l.value >= 0.1 * total,
    }))
  }
  return {
    bids: mark(b),
    asks: mark(a),
    bidTotal: b.reduce((s, l) => s + l.value, 0),
    askTotal: a.reduce((s, l) => s + l.value, 0),
  }
}

/** Buy share of a window's volume, 0–1 (null when it had no print). */
export function buyShare(r: Pick<TapeRow, 'buy' | 'sell'>): number | null {
  const t = r.buy + r.sell
  return t > 0 ? r.buy / t : null
}

/** How far venue A's mid sits from venue B's, in basis points of B (null when either has no two-sided quote). */
export function gapBps(a: Pick<VenueView, 'bid' | 'ask'>, b: Pick<VenueView, 'bid' | 'ask'>): number | null {
  if (!(a.bid && a.ask && b.bid && b.ask)) return null
  const ma = (a.bid + a.ask) / 2,
    mb = (b.bid + b.ask) / 2
  return ((ma - mb) / mb) * 10_000
}
export function spreadBps(v: Pick<VenueView, 'bid' | 'ask'>): number | null {
  return v.bid && v.ask && v.ask >= v.bid ? ((v.ask - v.bid) / ((v.ask + v.bid) / 2)) * 10_000 : null
}

/** 1,234,567 → "1.23M"; 950 → "950". */
export function compact(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—'
  const a = Math.abs(v)
  if (a >= 1e9) return `${(v / 1e9).toFixed(2)}B`
  if (a >= 1e6) return `${(v / 1e6).toFixed(2)}M`
  if (a >= 1e3) return `${(v / 1e3).toFixed(1)}K`
  return a >= 100 ? v.toFixed(0) : a >= 1 ? v.toFixed(1) : v.toFixed(2)
}
export const windowLabel = (seconds: number): string => (seconds >= 60 ? `${seconds / 60}m` : `${seconds}s`)

// ---- trade log (decision 358) ----
export interface TradePrint {
  at: number
  price: number
  /** Quote-currency value of the print. */
  value: number
  side: 'buy' | 'sell' | null
  /** Far above the log's typical print (see markLargePrints). */
  large: boolean
}
/**
 * Flags the prints far above the log's typical size: at least `x` times its median and twice its mean, so a log of
 * many small prints and a few ordinary ones does not light up. Expects newest first and keeps the order.
 */
export function markLargePrints(prints: Array<Omit<TradePrint, 'large'>>, x = 10): TradePrint[] {
  const values = prints.map((p) => p.value),
    m = median(values),
    mean = values.reduce((s, v) => s + v, 0) / Math.max(values.length, 1)
  return prints.map((p) => ({
    ...p,
    large: prints.length >= 10 && m > 0 && p.value >= x * m && p.value >= 2 * mean,
  }))
}

// ---- densities: large resting orders near the price (decision 358) ----
export interface Density {
  symbol: string
  venue: 'binance' | 'delta'
  side: 'bid' | 'ask'
  price: number
  /** Resting size in quote currency. */
  value: number
  /** Distance from the mid price, percent. */
  distPct: number
  /** Multiple of the typical level on its side of the book (see findDensities). */
  x: number
  /** Minutes of the market's own 24-hour volume it would take to fill; null when the volume is unknown. */
  minutes: number | null
}
/**
 * Levels within `maxDistPct` of the mid that hold at least `minX` times the typical level of their own side: the median
 * of that side's levels, leaving out dust (levels under 2% of its largest). A market maker's ladder that grows steadily
 * away from the price is not a wall by this measure; a book padded with one-contract levels does not make every real
 * level look large. `volume24h` (quote currency) gives each level its minutes of trading volume. Largest first.
 */
export function findDensities(
  symbol: string,
  venue: Density['venue'],
  bids: Array<[number, number]>,
  asks: Array<[number, number]>,
  unit: number,
  opts: { maxDistPct?: number; minX?: number; volume24h?: number | null } = {},
): Density[] {
  const { maxDistPct = 3, minX = 3, volume24h = null } = opts
  const perMinute = volume24h && volume24h > 0 ? volume24h / 1440 : null
  const clean = (l: Array<[number, number]>) => l.filter(([p, s]) => p > 0 && s > 0)
  const b = clean(bids),
    a = clean(asks)
  if (!b.length || !a.length) return []
  const bestBid = Math.max(...b.map(([p]) => p)),
    bestAsk = Math.min(...a.map(([p]) => p))
  if (!(bestAsk > bestBid)) return []
  const mid = (bestBid + bestAsk) / 2
  const out: Density[] = []
  for (const [side, levels] of [
    ['bid', b],
    ['ask', a],
  ] as const) {
    if (levels.length < 5) continue
    const values = levels.map(([p, s]) => p * s * unit),
      floor = 0.02 * Math.max(...values),
      typical = median(values.filter((v) => v >= floor))
    levels.forEach(([price], i) => {
      const value = values[i],
        distPct = (Math.abs(price - mid) / mid) * 100
      if (typical > 0 && value >= minX * typical && distPct <= maxDistPct)
        out.push({
          symbol,
          venue,
          side,
          price,
          value,
          distPct,
          x: value / typical,
          minutes: perMinute ? value / perMinute : null,
        })
    })
  }
  return out.sort((p, q) => q.value - p.value)
}
