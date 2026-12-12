/**
 * Market screener, shared logic (decision 357): Delta perpetuals ranked by what is moving and trading now, with
 * Binance's 24-hour volume beside each so a coin's reference market can be judged at a glance. Display only.
 */
import { binanceSymbol } from './liveMarket.ts'
import type { CandleStats } from './screenerStats.ts'

export interface ScreenerRow {
  symbol: string
  price: number
  ch5: number | null
  ch15: number | null
  ch60: number | null
  change24hPct: number
  turnover24h: number
  tracked: boolean
  tape5m: { buy: number; sell: number; trades: number; rangePct: number | null } | null
}
export interface ScreenerView {
  at: number
  historyMinutes: number
  rows: ScreenerRow[]
}
export interface BinanceDay {
  quoteVolume: number
  changePct: number
}
export type SortKey =
  | 'symbol'
  | 'ch5'
  | 'ch15'
  | 'ch60'
  | 'ch24'
  | 'turnover'
  | 'tapeVolume'
  | 'tapeTrades'
  | 'range5'
  | 'binance'
  | 'natr'
  | 'rangeP'
  | 'corr'
  | 'trades'
  | 'tradeSpike'
  | 'volume'
  | 'volumeSpike'

/** The candle statistic behind each candle column (decision 360). */
export const STAT_OF: Partial<Record<SortKey, keyof CandleStats>> = {
  natr: 'natr',
  rangeP: 'rangePct',
  corr: 'corr',
  trades: 'trades',
  tradeSpike: 'tradeSpike',
  volume: 'volume',
  volumeSpike: 'volumeSpike',
}

/** Sort value of one row; null sorts last whichever way the column runs. Moves rank by size, not sign. */
export function sortValue(
  r: ScreenerRow,
  key: SortKey,
  binance: Map<string, BinanceDay>,
  stats?: Map<string, CandleStats>,
): number | string | null {
  const stat = STAT_OF[key]
  if (stat) return stats?.get(r.symbol)?.[stat] ?? null
  switch (key) {
    case 'symbol':
      return r.symbol
    case 'ch5':
      return r.ch5 === null ? null : Math.abs(r.ch5)
    case 'ch15':
      return r.ch15 === null ? null : Math.abs(r.ch15)
    case 'ch60':
      return r.ch60 === null ? null : Math.abs(r.ch60)
    case 'ch24':
      return Math.abs(r.change24hPct)
    case 'turnover':
      return r.turnover24h
    case 'tapeVolume':
      return r.tape5m ? r.tape5m.buy + r.tape5m.sell : null
    case 'tapeTrades':
      return r.tape5m ? r.tape5m.trades : null
    case 'range5':
      return r.tape5m?.rangePct ?? null
    case 'binance':
      return binanceFor(r.symbol, binance)?.quoteVolume ?? null
    default:
      return null
  }
}

export function sortRows(
  rows: ScreenerRow[],
  key: SortKey,
  descending: boolean,
  binance: Map<string, BinanceDay> = new Map(),
  stats?: Map<string, CandleStats>,
): ScreenerRow[] {
  return [...rows].sort((a, b) => {
    const x = sortValue(a, key, binance, stats),
      y = sortValue(b, key, binance, stats)
    if (x === null || y === null) return x === y ? a.symbol.localeCompare(b.symbol) : x === null ? 1 : -1
    const c = typeof x === 'string' ? x.localeCompare(String(y)) : x - Number(y)
    return c === 0 ? a.symbol.localeCompare(b.symbol) : descending ? -c : c
  })
}

export function binanceFor(deltaSymbol: string, binance: Map<string, BinanceDay>): BinanceDay | null {
  const s = binanceSymbol(deltaSymbol)
  return (s && binance.get(s)) || null
}

/** Binance's `/fapi/v1/ticker/24hr` array as a map by symbol; rows without numbers are skipped. */
export function parseBinanceDay(list: unknown): Map<string, BinanceDay> {
  const out = new Map<string, BinanceDay>()
  if (!Array.isArray(list)) return out
  for (const x of list as Array<Record<string, unknown>>) {
    const quoteVolume = Number(x?.quoteVolume),
      changePct = Number(x?.priceChangePercent)
    if (typeof x?.symbol === 'string' && Number.isFinite(quoteVolume) && Number.isFinite(changePct))
      out.set(x.symbol, { quoteVolume, changePct })
  }
  return out
}

/** "+1.24%" / "−0.30%" / "—". */
export function pct(v: number | null | undefined, decimals = 2): string {
  if (v == null || !Number.isFinite(v)) return '—'
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(decimals)}%`
}
