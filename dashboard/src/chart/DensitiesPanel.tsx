import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { api } from '../api/client'
import { fmtPrice } from '../lib/format'
import { binanceSymbol, compact, findDensities, type Density } from './liveMarket'
import { parseBinanceDay, type BinanceDay } from './screener'
import {
  BANDS,
  DEFAULT_BANDS,
  ageLabel,
  densityBand,
  densityBase,
  emptyAges,
  formatOverrides,
  marketKey,
  orderKey,
  parseOverrides,
  roundness,
  updateAges,
  type AgeState,
  type Band,
  type BandSettings,
} from './densities'

const DISTANCES = [0.5, 1, 2, 3]
const MULTIPLES = [1, 2, 3, 5, 10]
const BASE_MINUTES = [0.5, 1, 2, 5]
const BASE_USD = [50_000, 100_000, 300_000, 1_000_000, 3_000_000]
const MIN_AGE = [0, 1, 5, 15, 60]
/** An order unseen for longer than this (two Binance reads and a bit) is taken as pulled. */
const GRACE_MS = 45_000
const SETTINGS_KEY = 'vn.chart.densityBands',
  AGES_KEY = 'vn.chart.densityAges'

const load = <T,>(key: string, fallback: T): T => {
  try {
    const raw = localStorage.getItem(key)
    return raw ? { ...fallback, ...JSON.parse(raw) } : fallback
  } catch {
    return fallback
  }
}
const save = (key: string, v: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(v))
  } catch {
    /* a private window has no storage; settings and ages last for the visit */
  }
}

/** Binance futures books for the given Delta markets, read by the browser, four at a time. */
async function binanceBooks(
  symbols: string[],
  day: Map<string, BinanceDay>,
): Promise<{ at: number; read: string[]; densities: Density[] }> {
  const densities: Density[] = [],
    read: string[] = []
  const one = async (symbol: string) => {
    const b = binanceSymbol(symbol)
    if (!b) return
    try {
      const r = await fetch(`https://fapi.binance.com/fapi/v1/depth?symbol=${b}&limit=100`)
      if (!r.ok) return // not listed on Binance futures
      const j = (await r.json()) as { bids?: Array<[string, string]>; asks?: Array<[string, string]> }
      const num = (l?: Array<[string, string]>) =>
        (l ?? []).map((x): [number, number] => [Number(x[0]), Number(x[1])])
      read.push(marketKey('binance', symbol))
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
  return { at: Date.now(), read, densities }
}

const BAND_LABEL: Record<Band, string> = { small: 'Small', medium: 'Medium', large: 'Large' }

/**
 * Decisions 358–359: large resting orders near the price across the bot's markets, on Binance futures and Delta India.
 * Each coin has a base size (minutes of its own volume on the venue, or a fixed dollar value, or a per-coin override);
 * orders of 2×, 3.5× and 5× the base are small, medium and large. The browser remembers when it first saw each order,
 * so one that keeps resting shows its age. A market opens on the chart with one click. Research context only: it does
 * not place, size or block an order.
 */
export function DensitiesPanel({ onSelect }: { onSelect: (symbol: string) => void }) {
  const [open, setOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem('vn.chart.densities') === 'open'
    } catch {
      return false
    }
  })
  const [venue, setVenue] = useState<'both' | 'binance' | 'delta'>('both')
  const [maxDist, setMaxDist] = useState(1)
  const [minX, setMinX] = useState(2)
  const [minBand, setMinBand] = useState<Band>('small')
  const [minAge, setMinAge] = useState(0)
  const [showSettings, setShowSettings] = useState(false)
  const [bands, setBandsState] = useState<BandSettings>(() => load(SETTINGS_KEY, DEFAULT_BANDS))
  const [overrideText, setOverrideText] = useState(() => formatOverrides(bands.overrides))
  const [ages, setAges] = useState<AgeState>(() => load(AGES_KEY, emptyAges()))
  const [now, setNow] = useState(() => Date.now())
  const setBands = (b: BandSettings) => {
    setBandsState(b)
    save(SETTINGS_KEY, b)
  }

  const delta = useQuery({
    queryKey: ['live-books'],
    queryFn: api.liveBooks,
    refetchInterval: open ? 15_000 : false,
    enabled: open,
  })
  // shared with the screener: Binance's 24-hour volumes, read by the browser once a minute
  const day = useQuery({
    queryKey: ['binance-24h'],
    queryFn: async () =>
      parseBinanceDay(await (await fetch('https://fapi.binance.com/fapi/v1/ticker/24hr')).json()),
    refetchInterval: open ? 60_000 : false,
    enabled: open,
    retry: false,
  })
  const symbols = (delta.data?.markets ?? []).map((m) => m.symbol)
  const binance = useQuery({
    queryKey: ['binance-books', symbols.join()],
    queryFn: () => binanceBooks(symbols, day.data ?? new Map()),
    refetchInterval: open ? 20_000 : false,
    enabled: open && symbols.length > 0 && (day.isSuccess || day.isError),
    retry: false,
  })
  const deltaVolume = new Map((delta.data?.markets ?? []).map((m) => [m.symbol, m.turnover24h]))
  const fromDelta = (delta.data?.markets ?? []).flatMap((m) =>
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
  )

  // fold each new read into the ages, once per read
  const deltaAt = delta.data?.at
  useEffect(() => {
    if (!deltaAt || !delta.data) return
    const read = delta.data.markets.filter((m) => m.book).map((m) => marketKey('delta', m.symbol))
    setAges((a) => {
      const next = updateAges(a, read, fromDelta, deltaAt, GRACE_MS)
      save(AGES_KEY, next)
      return next
    })
    // fromDelta is derived from delta.data, which changes with deltaAt
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deltaAt])
  const binanceAt = binance.data?.at
  useEffect(() => {
    if (!binanceAt || !binance.data) return
    const { read, densities } = binance.data
    setAges((a) => {
      const next = updateAges(a, read, densities, binanceAt, GRACE_MS)
      save(AGES_KEY, next)
      return next
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [binanceAt])
  useEffect(() => {
    if (!open) return
    const t = setInterval(() => setNow(Date.now()), 5_000)
    return () => clearInterval(t)
  }, [open])

  const volumeOf = (d: Density) => {
    if (d.venue === 'delta') return deltaVolume.get(d.symbol) ?? null
    const b = binanceSymbol(d.symbol)
    return (b && day.data?.get(b)?.quoteVolume) || null
  }
  const minBandIdx = BANDS.indexOf(minBand)
  const rows = [
    ...(venue !== 'binance' ? fromDelta : []),
    ...(venue !== 'delta' ? (binance.data?.densities ?? []) : []),
  ]
    .map((d) => {
      const base = densityBase(d.symbol, volumeOf(d), bands)
      const age = ages.orders[orderKey(d)]
      return {
        d,
        base,
        ofBase: base ? d.value / base : null,
        band: densityBand(d.value, base, bands.multipliers),
        age,
        ageMin: age ? (now - age.first) / 60_000 : 0,
        round: roundness(d.price),
      }
    })
    .filter(
      (r) =>
        r.d.distPct <= maxDist &&
        r.d.x >= minX &&
        r.band !== null &&
        BANDS.indexOf(r.band) >= minBandIdx &&
        r.ageMin >= minAge,
    )
    .sort((a, b) => (b.ofBase ?? 0) - (a.ofBase ?? 0) || b.d.value - a.d.value)
    .slice(0, 60)

  const toggle = () => {
    const next = !open
    setOpen(next)
    try {
      localStorage.setItem('vn.chart.densities', next ? 'open' : 'closed')
    } catch {
      /* a private window has no storage; the panel still toggles */
    }
  }
  const select = <T extends string | number>(
    label: string,
    value: T,
    options: T[],
    set: (v: T) => void,
    show: (v: T) => string,
  ) => (
    <label className="field-inline">
      <span className="chips-label">{label}</span>
      <select
        className="select"
        aria-label={label}
        value={String(value)}
        onChange={(e) => set(options.find((o) => String(o) === e.target.value) ?? value)}
      >
        {options.map((o) => (
          <option key={String(o)} value={String(o)}>
            {show(o)}
          </option>
        ))}
      </select>
    </label>
  )
  const multiplierInput = (i: 0 | 1 | 2) => (
    <label className="field-inline">
      <span className="chips-label">{BAND_LABEL[BANDS[i]]} ×</span>
      <input
        className="input dn-num"
        type="number"
        min={1}
        step={0.5}
        aria-label={`${BAND_LABEL[BANDS[i]]} band, multiple of base`}
        value={bands.multipliers[i]}
        onChange={(e) => {
          const v = Number(e.target.value)
          if (!(v > 0)) return
          const m = [...bands.multipliers] as BandSettings['multipliers']
          m[i] = v
          if (m[0] <= m[1] && m[1] <= m[2]) setBands({ ...bands, multipliers: m })
        }}
      />
    </label>
  )
  const baseText =
    bands.mode === 'auto'
      ? `${bands.baseMinutes} min of the coin's 24-hour volume on that venue`
      : `$${compact(bands.baseUsd)} for every coin`

  return (
    <section id="chart-densities" className="panel chart-section densities" aria-label="Large resting orders">
      <div className="row gap" style={{ flexWrap: 'wrap' }}>
        <h2 style={{ margin: 0 }}>Densities · large resting orders</h2>
        <button className="btn btn-xs" onClick={toggle} aria-expanded={open}>
          {open ? 'Hide' : 'Show'}
        </button>
      </div>
      {open && (
        <>
          <div className="row gap" style={{ flexWrap: 'wrap' }}>
            {select('Venue', venue, ['both', 'binance', 'delta'], setVenue, (v) =>
              v === 'both' ? 'Binance and Delta' : v === 'binance' ? 'Binance' : 'Delta India',
            )}
            {select('Within', maxDist, DISTANCES, setMaxDist, (v) => `${v}% of price`)}
            {select('At least', minBand, BANDS, setMinBand, (v) => BAND_LABEL[v])}
            {select('Resting for', minAge, MIN_AGE, setMinAge, (v) => (v ? `${v}+ min` : 'any time'))}
            {select('Typical level ×', minX, MULTIPLES, setMinX, (v) => (v === 1 ? 'any' : `${v}×`))}
            <button
              className="btn btn-xs"
              onClick={() => setShowSettings(!showSettings)}
              aria-expanded={showSettings}
            >
              Base size
            </button>
          </div>
          {showSettings && (
            <div className="dn-settings">
              <div className="row gap" style={{ flexWrap: 'wrap' }}>
                {select(
                  'Base',
                  bands.mode,
                  ['auto', 'manual'],
                  (mode) => setBands({ ...bands, mode }),
                  (v) => (v === 'auto' ? 'Auto, from volume' : 'Fixed dollar value'),
                )}
                {bands.mode === 'auto'
                  ? select(
                      'Minutes of volume',
                      bands.baseMinutes,
                      BASE_MINUTES,
                      (baseMinutes) => setBands({ ...bands, baseMinutes }),
                      (v) => `${v} min`,
                    )
                  : select(
                      'Base',
                      bands.baseUsd,
                      BASE_USD,
                      (baseUsd) => setBands({ ...bands, baseUsd }),
                      (v) => `$${compact(v)}`,
                    )}
                {multiplierInput(0)}
                {multiplierInput(1)}
                {multiplierInput(2)}
              </div>
              <label className="field-inline dn-overrides">
                <span className="chips-label">Per-coin base</span>
                <input
                  className="input"
                  aria-label="Per-coin base sizes"
                  placeholder="BTCUSD=5M, ETHUSD=800K"
                  value={overrideText}
                  onChange={(e) => setOverrideText(e.target.value)}
                  onBlur={() => {
                    const overrides = parseOverrides(overrideText)
                    setBands({ ...bands, overrides })
                    setOverrideText(formatOverrides(overrides))
                  }}
                />
              </label>
              <button
                className="btn btn-xs"
                onClick={() => setBands({ ...DEFAULT_BANDS, overrides: bands.overrides })}
              >
                Defaults
              </button>
            </div>
          )}
          <p className="small muted">
            Each coin's base size is {baseText}
            {Object.keys(bands.overrides).length ? ', except the coins set by hand' : ''}. Orders of{' '}
            {bands.multipliers[0]}×, {bands.multipliers[1]}× and {bands.multipliers[2]}× the base are small,
            medium and large. Age is how long this browser has seen the order resting; “≥” marks one that was
            already there when it started watching. ● marks a round price, ○ a half step. Large bids below the
            price can act as support and large asks above as resistance, until they are pulled or eaten. Delta
            books refresh every 15 seconds, Binance every 20. Click a market to open it on the chart.
            {binance.isError || day.isError ? ' Binance data could not be loaded on this network.' : ''}
          </p>
          {delta.isError ? (
            <p role="alert">Delta books could not be loaded: {delta.error.message}</p>
          ) : !delta.data ? (
            <p>Reading order books…</p>
          ) : !rows.length ? (
            <p className="small muted">No resting order matches these settings right now.</p>
          ) : (
            <div className="ms-scroll">
              <table className="ms-table">
                <thead>
                  <tr>
                    {[
                      'Market',
                      'Venue',
                      'Side',
                      'Price',
                      'Distance',
                      'Size',
                      'Band',
                      'Age',
                      'Fills in',
                      '× typical',
                    ].map((h) => (
                      <th key={h}>
                        <span className="ms-th">{h}</span>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map(({ d, band, ofBase, base, age, round }) => (
                    <tr key={orderKey(d)}>
                      <td>
                        <button
                          className="ms-pick"
                          onClick={() => onSelect(d.symbol)}
                          title={`Open ${d.symbol} on the chart`}
                        >
                          {d.symbol}
                        </button>
                      </td>
                      <td>{d.venue === 'binance' ? 'Binance' : 'Delta India'}</td>
                      <td className={d.side === 'bid' ? 'ms-up' : 'ms-down'}>
                        {d.side === 'bid' ? 'Bid · below' : 'Ask · above'}
                      </td>
                      <td className="mono">
                        {fmtPrice(d.price)}
                        {round && (
                          <span
                            className="dn-round"
                            title={round === 'round' ? 'Round price' : 'Half step between round prices'}
                          >
                            {round === 'round' ? ' ●' : ' ○'}
                          </span>
                        )}
                      </td>
                      <td className="mono">{d.distPct.toFixed(2)}%</td>
                      <td className="mono">${compact(d.value)}</td>
                      <td title={base ? `Base $${compact(base)}` : undefined}>
                        <span className={`dn-band dn-${band}`}>{band && BAND_LABEL[band]}</span>
                        <span className="mono small muted"> {ofBase?.toFixed(1)}×</span>
                      </td>
                      <td className="mono">{ageLabel(age, now) ?? '—'}</td>
                      <td className="mono">
                        {d.minutes == null
                          ? '—'
                          : d.minutes >= 10
                            ? `${d.minutes.toFixed(0)} min`
                            : `${d.minutes.toFixed(1)} min`}
                      </td>
                      <td className="mono">{d.x.toFixed(1)}×</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  )
}
