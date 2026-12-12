import '../styles/market.css'
import { useState } from 'react'
import { fmtPrice } from '../lib/format'
import { compact } from './liveMarket'
import {
  BANDS,
  DEFAULT_BANDS,
  ageLabel,
  formatOverrides,
  orderKey,
  parseOverrides,
  type Band,
  type BandSettings,
} from './densities'
import { BAND_LABEL, bandStore, filterDensities, useDensityFeed, type GradedDensity } from './densityFeed'

const DISTANCES = [0.5, 1, 2, 3]
const MULTIPLES = [1, 2, 3, 5, 10]
const BASE_MINUTES = [0.5, 1, 2, 5]
const BASE_USD = [50_000, 100_000, 300_000, 1_000_000, 3_000_000]
const MIN_AGE = [0, 1, 5, 15, 60]

/** The band chip: Small, Medium or Large, coloured by band. */
export function BandChip({ band }: { band: Band | null }) {
  return band ? <span className={`dn-band dn-${band}`}>{BAND_LABEL[band]}</span> : null
}

/** The table of densities; `dense` drops the columns a narrow dock has no room for. */
export function DensityTable({
  rows,
  now,
  onSelect,
  dense = false,
}: {
  rows: GradedDensity[]
  now: number
  onSelect: (symbol: string) => void
  dense?: boolean
}) {
  const heads = dense
    ? ['Market', 'Venue', 'Side', 'Price', 'Distance', 'Size', 'Band', 'Age']
    : ['Market', 'Venue', 'Side', 'Price', 'Distance', 'Size', 'Band', 'Age', 'Fills in', '× typical']
  return (
    <div className="ms-scroll">
      <table className="ms-table">
        <thead>
          <tr>
            {heads.map((h) => (
              <th key={h}>
                <span className="ms-th">{h}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((d) => (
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
              <td>{d.venue === 'binance' ? 'Binance' : dense ? 'Delta' : 'Delta India'}</td>
              <td className={d.side === 'bid' ? 'ms-up' : 'ms-down'}>
                {d.side === 'bid' ? (dense ? 'Bid' : 'Bid · below') : dense ? 'Ask' : 'Ask · above'}
              </td>
              <td className="mono">
                {fmtPrice(d.price)}
                {d.round && (
                  <span
                    className="dn-round"
                    title={d.round === 'round' ? 'Round price' : 'Half step between round prices'}
                  >
                    {d.round === 'round' ? ' ●' : ' ○'}
                  </span>
                )}
              </td>
              <td className="mono">{d.distPct.toFixed(2)}%</td>
              <td className="mono">${compact(d.value)}</td>
              <td title={d.base ? `Base $${compact(d.base)}` : undefined}>
                <BandChip band={d.band} />
                <span className="mono small muted"> {d.ofBase?.toFixed(1)}×</span>
              </td>
              <td className="mono">{ageLabel(d.age, now) ?? '—'}</td>
              {!dense && (
                <>
                  <td className="mono">
                    {d.minutes == null
                      ? '—'
                      : d.minutes >= 10
                        ? `${d.minutes.toFixed(0)} min`
                        : `${d.minutes.toFixed(1)} min`}
                  </td>
                  <td className="mono">{d.x.toFixed(1)}×</td>
                </>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** The base-size settings: auto or fixed, the band multiples and the per-coin bases. Shared by every density view. */
export function BandSettingsEditor() {
  const [bands, setBandsState] = useState<BandSettings>(bandStore.get)
  const [overrideText, setOverrideText] = useState(() => formatOverrides(bands.overrides))
  const setBands = (b: BandSettings) => {
    setBandsState(b)
    bandStore.set(b)
  }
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
  return (
    <div className="dn-settings">
      <div className="row gap" style={{ flexWrap: 'wrap' }}>
        <Select
          label="Base"
          value={bands.mode}
          options={['auto', 'manual'] as const}
          set={(mode) => setBands({ ...bands, mode })}
          show={(v) => (v === 'auto' ? 'Auto, from volume' : 'Fixed dollar value')}
        />
        {bands.mode === 'auto' ? (
          <Select
            label="Minutes of volume"
            value={bands.baseMinutes}
            options={BASE_MINUTES}
            set={(baseMinutes) => setBands({ ...bands, baseMinutes })}
            show={(v) => `${v} min`}
          />
        ) : (
          <Select
            label="Base"
            value={bands.baseUsd}
            options={BASE_USD}
            set={(baseUsd) => setBands({ ...bands, baseUsd })}
            show={(v) => `$${compact(v)}`}
          />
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
  )
}

function Select<T extends string | number>({
  label,
  value,
  options,
  set,
  show,
}: {
  label: string
  value: T
  options: readonly T[]
  set: (v: T) => void
  show: (v: T) => string
}) {
  return (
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
}

/**
 * Decisions 358–359, on the shared feed of decision 362: large resting orders near the price across the bot's markets,
 * on Binance futures and Delta India, in base-size bands with their age and round-price marks. A market opens on the
 * chart with one click. Research context only: it does not place, size or block an order.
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
  const { rows: all, now, settings: bands, delta, binance, day } = useDensityFeed(open)
  const rows = filterDensities(all, now, { venue, maxDist, minX, minBand, minAge }).slice(0, 60)

  const toggle = () => {
    const next = !open
    setOpen(next)
    try {
      localStorage.setItem('vn.chart.densities', next ? 'open' : 'closed')
    } catch {
      /* a private window has no storage; the panel still toggles */
    }
  }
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
            <Select
              label="Venue"
              value={venue}
              options={['both', 'binance', 'delta'] as const}
              set={setVenue}
              show={(v) => (v === 'both' ? 'Binance and Delta' : v === 'binance' ? 'Binance' : 'Delta India')}
            />
            <Select
              label="Within"
              value={maxDist}
              options={DISTANCES}
              set={setMaxDist}
              show={(v) => `${v}% of price`}
            />
            <Select
              label="At least"
              value={minBand}
              options={BANDS}
              set={setMinBand}
              show={(v) => BAND_LABEL[v]}
            />
            <Select
              label="Resting for"
              value={minAge}
              options={MIN_AGE}
              set={setMinAge}
              show={(v) => (v ? `${v}+ min` : 'any time')}
            />
            <Select
              label="Typical level ×"
              value={minX}
              options={MULTIPLES}
              set={setMinX}
              show={(v) => (v === 1 ? 'any' : `${v}×`)}
            />
            <button
              className="btn btn-xs"
              onClick={() => setShowSettings(!showSettings)}
              aria-expanded={showSettings}
            >
              Base size
            </button>
          </div>
          {showSettings && <BandSettingsEditor />}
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
            <DensityTable rows={rows} now={now} onSelect={onSelect} />
          )}
        </>
      )}
    </section>
  )
}
