/**
 * Screener candle statistics (decision 360), after ScalpBoard's screener indicators, read from Binance futures candles
 * (the reference market) on a chosen timeframe over a chosen number of candles. Display only.
 *
 * Every figure uses closed candles: the candle still forming is left out, so a spike is not understated in its first
 * seconds or a range cut short. The spikes compare the last closed candle with the average of the `period` candles
 * before it.
 */

export interface Kline {
  openTime: number
  open: number
  high: number
  low: number
  close: number
  /** Traded value, USDT. */
  quoteVolume: number
  trades: number
}

export interface CandleStats {
  /** Wilder's average true range over `period`, percent of the last close. */
  natr: number | null
  /** Highest high to lowest low over the period, percent of the low. */
  rangePct: number | null
  /** Pearson correlation of candle returns with BTC's over the period, −1 to 1. */
  corr: number | null
  /** Trades over the period. */
  trades: number | null
  /** Trades in the last closed candle over the average of the period before it. */
  tradeSpike: number | null
  /** Traded value over the period, USDT. */
  volume: number | null
  /** Traded value of the last closed candle over the average of the period before it. */
  volumeSpike: number | null
}

export const STAT_TIMEFRAMES = { '1m': 60_000, '5m': 300_000, '15m': 900_000, '1h': 3_600_000 } as const
export type StatTimeframe = keyof typeof STAT_TIMEFRAMES
export const STAT_PERIODS = [14, 20, 50] as const
/** Candles read per market: enough for a 50-candle period with its spike base and some ATR warm-up, at weight 1. */
export const KLINE_LIMIT = 99

/** Binance's `/fapi/v1/klines` array; rows that do not read are skipped. */
export function parseKlines(raw: unknown): Kline[] {
  if (!Array.isArray(raw)) return []
  const out: Kline[] = []
  for (const r of raw) {
    if (!Array.isArray(r)) continue
    const k = {
      openTime: Number(r[0]),
      open: Number(r[1]),
      high: Number(r[2]),
      low: Number(r[3]),
      close: Number(r[4]),
      quoteVolume: Number(r[7]),
      trades: Number(r[8]),
    }
    if (Object.values(k).every(Number.isFinite) && k.low > 0 && k.high >= k.low) out.push(k)
  }
  return out.sort((a, b) => a.openTime - b.openTime)
}

export const closedOnly = (k: Kline[], tfMs: number, now: number) => k.filter((c) => c.openTime + tfMs <= now)

const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length

/** Wilder's ATR over `period`, seeded with the simple mean of the first `period` true ranges, as percent of the last close. */
export function natr(closed: Kline[], period: number): number | null {
  if (closed.length < period + 1) return null
  const tr: number[] = []
  for (let i = 1; i < closed.length; i++) {
    const c = closed[i],
      pc = closed[i - 1].close
    tr.push(Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc)))
  }
  let atr = mean(tr.slice(0, period))
  for (let i = period; i < tr.length; i++) atr = (atr * (period - 1) + tr[i]) / period
  const last = closed[closed.length - 1].close
  return last > 0 ? (atr / last) * 100 : null
}

/**
 * Correlation of candle-to-candle returns over the last `period` returns of `coin`, matched to BTC by open time. A pair
 * counts only where both markets have the candle and the one before it. Null with fewer than half the period matched
 * (and never under 5 pairs) or when either side did not move at all.
 */
export function btcCorrelation(coin: Kline[], btc: Kline[], period: number, tfMs: number): number | null {
  const btcAt = new Map(btc.map((k) => [k.openTime, k.close]))
  const xs: number[] = [],
    ys: number[] = []
  const recent = coin.slice(-(period + 1))
  for (let i = 1; i < recent.length; i++) {
    const t = recent[i].openTime,
      prevT = recent[i - 1].openTime
    if (t - prevT !== tfMs) continue
    const b = btcAt.get(t),
      pb = btcAt.get(prevT)
    if (!b || !pb) continue
    xs.push(recent[i].close / recent[i - 1].close - 1)
    ys.push(b / pb - 1)
  }
  if (xs.length < Math.max(5, Math.ceil(period / 2))) return null
  const mx = mean(xs),
    my = mean(ys)
  let sxy = 0,
    sxx = 0,
    syy = 0
  for (let i = 0; i < xs.length; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my)
    sxx += (xs[i] - mx) ** 2
    syy += (ys[i] - my) ** 2
  }
  if (!(sxx > 0) || !(syy > 0)) return null
  return Math.max(-1, Math.min(1, sxy / Math.sqrt(sxx * syy)))
}

/** The last closed candle's value over the mean of the `period` candles before it; null without enough history or a zero base. */
export function spike(values: number[], period: number): number | null {
  if (values.length < period + 1) return null
  const base = mean(values.slice(-(period + 1), -1))
  return base > 0 ? values[values.length - 1] / base : null
}

export function candleStats(
  klines: Kline[],
  btc: Kline[] | null,
  period: number,
  tfMs: number,
  now: number,
): CandleStats {
  const closed = closedOnly(klines, tfMs, now)
  const win = closed.slice(-period)
  const full = win.length === period
  const lo = full ? Math.min(...win.map((k) => k.low)) : 0
  return {
    natr: natr(closed, period),
    rangePct: full && lo > 0 ? ((Math.max(...win.map((k) => k.high)) - lo) / lo) * 100 : null,
    corr: btc ? btcCorrelation(closed, closedOnly(btc, tfMs, now), period, tfMs) : null,
    trades: full ? win.reduce((s, k) => s + k.trades, 0) : null,
    tradeSpike: spike(
      closed.map((k) => k.trades),
      period,
    ),
    volume: full ? win.reduce((s, k) => s + k.quoteVolume, 0) : null,
    volumeSpike: spike(
      closed.map((k) => k.quoteVolume),
      period,
    ),
  }
}

/** Binance candles for many markets, read by the browser, `concurrency` at a time; a market that fails is left out. */
export async function fetchKlines(
  binanceSymbols: string[],
  tf: StatTimeframe,
  concurrency = 8,
  get: (url: string) => Promise<unknown> = async (url) => {
    const r = await fetch(url)
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    return r.json()
  },
): Promise<Map<string, Kline[]>> {
  const out = new Map<string, Kline[]>()
  const one = async (s: string) => {
    try {
      const k = parseKlines(
        await get(`https://fapi.binance.com/fapi/v1/klines?symbol=${s}&interval=${tf}&limit=${KLINE_LIMIT}`),
      )
      if (k.length) out.set(s, k)
    } catch {
      /* one market failing leaves the others */
    }
  }
  for (let i = 0; i < binanceSymbols.length; i += concurrency)
    await Promise.all(binanceSymbols.slice(i, i + concurrency).map(one))
  return out
}
