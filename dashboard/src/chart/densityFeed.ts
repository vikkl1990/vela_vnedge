import { useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { api } from '../api/client'
import { binanceSymbol, findDensities, type Density } from './liveMarket'
import { parseBinanceDay, type BinanceDay } from './screener'
import type { DensityOverlayPayload } from './densityOverlay'
import {
  BANDS,
  DEFAULT_BANDS,
  ageLabel,
  densityBand,
  densityBase,
  emptyAges,
  marketKey,
  orderKey,
  roundness,
  updateAges,
  type AgeEntry,
  type AgeState,
  type Band,
  type BandSettings,
} from './densities'

/**
 * Decision 362: one density feed for every view of it — the densities list, the lines on the chart, the order book
 * ladder and the terminal. Band settings and order ages live in one store per page, so two views never fold the
 * same read twice or disagree on a band. Display only.
 */

/** An order unseen for longer than this (two Binance reads and a bit) is taken as pulled. */
export const GRACE_MS = 45_000
const SETTINGS_KEY = 'vn.chart.densityBands',
  AGES_KEY = 'vn.chart.densityAges'

const read = <T>(key: string, fallback: T): T => {
  try {
    const raw = localStorage.getItem(key)
    return raw ? { ...fallback, ...JSON.parse(raw) } : fallback
  } catch {
    return fallback
  }
}
const write = (key: string, v: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(v))
  } catch {
    /* a private window has no storage; settings and ages last for the visit */
  }
}

/** A tiny external store: a value, its listeners, and persistence. */
function store<T>(key: string, fallback: T) {
  let value: T | null = null
  const listeners = new Set<() => void>()
  const get = () => (value ??= read(key, fallback))
  return {
    get,
    set(next: T) {
      value = next
      write(key, next)
      for (const l of listeners) l()
    },
    subscribe(l: () => void) {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    /** Tests only: forget the cached value so the next read comes from storage again. */
    reset() {
      value = null
    },
  }
}

export const bandStore = store<BandSettings>(SETTINGS_KEY, DEFAULT_BANDS)
export const ageStore = store<AgeState>(AGES_KEY, emptyAges())
/** The read each venue last folded into the ages, so a read shared by several views is folded once. */
const folded: Record<string, number> = {}

export function foldRead(venue: string, at: number, readMarkets: string[], seen: Density[]) {
  if (folded[venue] !== undefined && at <= folded[venue]) return
  folded[venue] = at
  ageStore.set(updateAges(ageStore.get(), readMarkets, seen, at, GRACE_MS))
}

export const useBandSettings = () => useSyncExternalStore(bandStore.subscribe, bandStore.get)
export const useAges = () => useSyncExternalStore(ageStore.subscribe, ageStore.get)

/** Binance futures' 24-hour figures by symbol, read by the browser once a minute; shared by every view. */
export function useBinanceDay(enabled: boolean) {
  return useQuery({
    queryKey: ['binance-24h'],
    queryFn: async () =>
      parseBinanceDay(await (await fetch('https://fapi.binance.com/fapi/v1/ticker/24hr')).json()),
    refetchInterval: enabled ? 60_000 : false,
    enabled,
    retry: false,
    staleTime: 30_000,
  })
}

/** Binance futures books for the given Delta markets, read by the browser, four at a time. */
async function binanceBooks(
  symbols: string[],
  day: Map<string, BinanceDay>,
): Promise<{ at: number; read: string[]; densities: Density[] }> {
  const densities: Density[] = [],
    readMarkets: string[] = []
  const one = async (symbol: string) => {
    const b = binanceSymbol(symbol)
    if (!b) return
    try {
      const r = await fetch(`https://fapi.binance.com/fapi/v1/depth?symbol=${b}&limit=100`)
      if (!r.ok) return // not listed on Binance futures
      const j = (await r.json()) as { bids?: Array<[string, string]>; asks?: Array<[string, string]> }
      const num = (l?: Array<[string, string]>) =>
        (l ?? []).map((x): [number, number] => [Number(x[0]), Number(x[1])])
      readMarkets.push(marketKey('binance', symbol))
      densities.push(
        ...findDensities(symbol, 'binance', num(j.bids), num(j.asks), 1, {
          maxDistPct: 3,
          minX: 1,
          volume24h: day.get(b)?.quoteVolume ?? null,
        }),
      )
    } catch {
      /* one market failing leaves the others */
    }
  }
  for (let i = 0; i < symbols.length; i += 4) await Promise.all(symbols.slice(i, i + 4).map(one))
  return { at: Date.now(), read: readMarkets, densities }
}

/** A density with what the views need: its base, band, multiple of base, age and round-price mark. */
export interface GradedDensity extends Density {
  base: number | null
  band: Band | null
  ofBase: number | null
  age: AgeEntry | undefined
  round: 'round' | 'half' | null
}

/** The base, band and age of one order, from the same settings and store every view uses. */
export function grade(
  d: Density,
  volume24h: number | null,
  settings: BandSettings,
  ages: AgeState,
): GradedDensity {
  const base = densityBase(d.symbol, volume24h, settings)
  return {
    ...d,
    base,
    band: densityBand(d.value, base, settings.multipliers),
    ofBase: base ? d.value / base : null,
    age: ages.orders[orderKey(d)],
    round: roundness(d.price),
  }
}

/**
 * Every qualifying resting order (within 3% of the price, above its side's median level) across the bot's markets on
 * both venues, graded. Delta books every 15 s through the bot's server, Binance books every 20 s from the browser.
 * Several views on one page share the reads (TanStack Query) and the ages (the store above).
 */
export function useDensityFeed(enabled: boolean) {
  const settings = useBandSettings()
  const ages = useAges()
  const delta = useQuery({
    queryKey: ['live-books'],
    queryFn: api.liveBooks,
    refetchInterval: enabled ? 15_000 : false,
    enabled,
  })
  const day = useBinanceDay(enabled)
  const symbols = useMemo(() => (delta.data?.markets ?? []).map((m) => m.symbol), [delta.data])
  const binance = useQuery({
    queryKey: ['binance-books', symbols.join()],
    queryFn: () => binanceBooks(symbols, day.data ?? new Map()),
    refetchInterval: enabled ? 20_000 : false,
    enabled: enabled && symbols.length > 0 && (day.isSuccess || day.isError),
    retry: false,
  })
  const fromDelta = useMemo(
    () =>
      (delta.data?.markets ?? []).flatMap((m) =>
        m.book
          ? findDensities(
              m.symbol,
              'delta',
              m.book.bids.map((l): [number, number] => [l.price, l.size]),
              m.book.asks.map((l): [number, number] => [l.price, l.size]),
              m.contractValue ?? 1,
              { maxDistPct: 3, minX: 1, volume24h: m.turnover24h },
            )
          : [],
      ),
    [delta.data],
  )
  useEffect(() => {
    if (!delta.data) return
    const readMarkets = delta.data.markets.filter((m) => m.book).map((m) => marketKey('delta', m.symbol))
    foldRead('delta', delta.data.at, readMarkets, fromDelta)
  }, [delta.data, fromDelta])
  useEffect(() => {
    if (binance.data) foldRead('binance', binance.data.at, binance.data.read, binance.data.densities)
  }, [binance.data])
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!enabled) return
    const t = setInterval(() => setNow(Date.now()), 5_000)
    return () => clearInterval(t)
  }, [enabled])

  const volumes = useMemo(() => {
    const deltaVol = new Map((delta.data?.markets ?? []).map((m) => [m.symbol, m.turnover24h]))
    return (d: Pick<Density, 'venue' | 'symbol'>): number | null => {
      if (d.venue === 'delta') return deltaVol.get(d.symbol) ?? null
      const b = binanceSymbol(d.symbol)
      return (b && day.data?.get(b)?.quoteVolume) || null
    }
  }, [delta.data, day.data])
  const rows = useMemo(
    () => [...fromDelta, ...(binance.data?.densities ?? [])].map((d) => grade(d, volumes(d), settings, ages)),
    [fromDelta, binance.data, volumes, settings, ages],
  )
  return { rows, now, settings, delta, binance, day, volumes }
}

/** The chart lines for one market: its banded densities within `maxDistPct`, the strongest `limit` (decision 362). */
export function overlayLines(
  rows: GradedDensity[],
  symbol: string,
  now: number,
  limit = 12,
  maxDistPct = 2,
): DensityOverlayPayload {
  return {
    symbol,
    lines: rows
      .filter((r) => r.symbol === symbol && r.band !== null && r.distPct <= maxDistPct)
      .sort((a, b) => (b.ofBase ?? 0) - (a.ofBase ?? 0))
      .slice(0, limit)
      .map((r) => ({
        key: orderKey(r),
        venue: r.venue,
        side: r.side,
        price: r.price,
        value: r.value,
        band: r.band!,
        first: r.age?.first ?? now,
        age: ageLabel(r.age, now),
      })),
  }
}

/** The density lines for the chart's market, while `enabled`; null when off. */
export function useDensityOverlay(symbol: string, enabled: boolean): DensityOverlayPayload | null {
  const { rows, now } = useDensityFeed(enabled)
  return useMemo(() => (enabled ? overlayLines(rows, symbol, now) : null), [enabled, rows, symbol, now])
}

const LINES_KEY = 'vn.chart.densityLines'
/** Whether density lines are drawn on the charts (on unless switched off), shared by the chart page and the terminal. */
export function useDensityLinesSwitch(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState<boolean>(() => {
    try {
      return localStorage.getItem(LINES_KEY) !== 'off'
    } catch {
      return true
    }
  })
  return [
    on,
    (next: boolean) => {
      setOn(next)
      try {
        localStorage.setItem(LINES_KEY, next ? 'on' : 'off')
      } catch {
        /* a private window has no storage */
      }
    },
  ]
}

export const BAND_LABEL: Record<Band, string> = { small: 'Small', medium: 'Medium', large: 'Large' }

/** The densities filtered as the list shows them, biggest multiple of base first. */
export function filterDensities(
  rows: GradedDensity[],
  now: number,
  f: {
    venue?: 'both' | 'binance' | 'delta'
    maxDist?: number
    minX?: number
    minBand?: Band
    minAge?: number
    symbol?: string
  },
): GradedDensity[] {
  const minBandIdx = BANDS.indexOf(f.minBand ?? 'small')
  return rows
    .filter(
      (r) =>
        (!f.venue || f.venue === 'both' || r.venue === f.venue) &&
        (!f.symbol || r.symbol === f.symbol) &&
        r.distPct <= (f.maxDist ?? 3) &&
        r.x >= (f.minX ?? 1) &&
        r.band !== null &&
        BANDS.indexOf(r.band) >= minBandIdx &&
        (r.age ? (now - r.age.first) / 60_000 : 0) >= (f.minAge ?? 0),
    )
    .sort((a, b) => (b.ofBase ?? 0) - (a.ofBase ?? 0) || b.value - a.value)
}

/** A level's density band and age, when the venue's volume gives the market a base size (decision 362). */
export type LevelGrade = (
  side: 'bid' | 'ask',
  price: number,
  value: number,
) => { band: Band | null; age?: AgeEntry } | null
/** The grade function for one market's ladder on one venue, from the shared band settings and order ages. */
export function useLevelGrade(
  venue: 'binance' | 'delta',
  symbol: string,
  volume24h: number | null | undefined,
): LevelGrade | null {
  const settings = useBandSettings()
  const ages = useAges()
  const base = densityBase(symbol, volume24h ?? null, settings)
  if (!base) return null
  return (side, price, value) => ({
    band: densityBand(value, base, settings.multipliers),
    age: ages.orders[`${venue}|${symbol}|${side}|${price}`],
  })
}

/** A clock that ticks every `ms` (0: read once); keeps `Date.now()` out of render. */
export function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!ms) return
    const t = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(t)
  }, [ms])
  return now
}
