import type { ChartObservation } from '../../../shared/chartVerification'
import type {
  BarRange,
  DataProvider,
  IndicatorHandle,
  ScriptRun,
  TimelineMark,
  Vela as VelaType,
} from '@luxalgo/vela'
import { useEffect, useRef, useState } from 'react'
import { api } from '../api/client'
import { useTheme } from '../lib/theme'
import { deltaToVelaTf, tfMs } from '../lib/timeframes'
import { toastExternal } from '../lib/toast'
import { deltaProvider } from './deltaProvider'
import { FallbackChart } from './FallbackChart'
import { createLibraryResolver } from './libraryResolver'
import { scriptInputs } from './scriptInputs'
import { withScriptTimezones } from './scriptTimezone'
import { scriptContextKey, settledTrades, type AuthorLedger } from './tradeComparison'
import { venueSymbol, type ChartVenue } from './venues'
import { POSITION_LEVELS, positionLevelsIndicator, type PositionOverlay } from './positionOverlay'
import { TRADE_BOXES, tradeBoxesIndicator, type TradeBoxesPayload } from './tradeBoxes'
import { DENSITY_LEVELS, densityLevelsIndicator, type DensityOverlayPayload } from './densityOverlay'

/** Backoff between Pine engine start attempts after a failure; one more failure is final until the next selection. */
const PINE_RETRY_MS = [2_000, 5_000, 15_000]
/**
 * Optional hosted Pine worker (VITE_PINE_WORKER_URL). By default the engine starts its inlined worker
 * from a `blob:` URL, which this app's own CSP allows; set it only behind a policy that blocks `blob:`.
 */
const PINE_WORKER_URL: string | undefined = import.meta.env.VITE_PINE_WORKER_URL || undefined

export interface ChartScript {
  /** Stable id, e.g. scanner id. */
  id: string
  title: string
  /** Executable Pine source (the `patched` field from /api/scanners/:id/source). */
  source: string
  overlay?: boolean
  inputs?: Record<string, number | string | boolean>
  sourceHash?: string | null
  timezone?: string
}

interface Props {
  symbol: string
  venue?: ChartVenue
  /** Delta timeframe string, e.g. `15m`. */
  tf: string
  height?: number | string
  scripts?: ChartScript[]
  positionOverlay?: PositionOverlay | null
  /** The account's trades on this market and timeframe as boxes (display only). */
  tradeBoxes?: TradeBoxesPayload | null
  /** Large resting orders of this market as lines from when they were first seen (decision 362, display only). */
  densities?: DensityOverlayPayload | null
  /** Called when a script fails to compile/run (also toasts). */
  onScriptError?: (id: string, err: Error) => void
  onScriptReady?: (id: string) => void
  /** Market tick size — used by the fallback chart's price axis. */
  tickSize?: number
  /** decision 156: the chart instance once it is ready (null when it goes away), for pages that drive it, e.g. replay. */
  marks?: TimelineMark[]
  onChartReady?: (chart: VelaType | null) => void
  onScriptRun?: (run: ScriptRun) => void
  captureLedger?: boolean
  onSignalCheck?: (observation: ChartObservation) => void
  onAuthorLedger?: (ledger: AuthorLedger) => void
}

type VelaModule = typeof import('@luxalgo/vela')
type PineModule = typeof import('@luxalgo/vela-pinets')

let velaPromise: Promise<VelaModule> | null = null
function loadVela() {
  if (!velaPromise) {
    velaPromise = import('@luxalgo/vela').then((vela) => {
      vela.registerNativeIndicator(positionLevelsIndicator)
      vela.registerNativeIndicator(tradeBoxesIndicator)
      vela.registerNativeIndicator(densityLevelsIndicator)
      return vela
    })
    velaPromise.catch(() => {
      velaPromise = null
    })
  }
  return velaPromise
}

/**
 * Vela chart wrapper. Every call into Vela is guarded; on an unrecoverable
 * failure the component swaps to `FallbackChart` so the page never breaks.
 */
export function VelaChart({
  symbol,
  tf,
  venue = 'delta',
  height = 520,
  scripts = [],
  positionOverlay,
  tradeBoxes,
  densities,
  onScriptError,
  onScriptReady,
  tickSize,
  onChartReady,
  onScriptRun,
  captureLedger = false,
  onAuthorLedger,
  onSignalCheck,
  marks,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null)
  const chartRef = useRef<VelaType | null>(null)
  const handlesRef = useRef(
    new Map<
      string,
      { handle: IndicatorHandle; source: string; inputs: string; timezone: string; offs: (() => void)[] }
    >(),
  )
  const [failed, setFailed] = useState<string | null>(null)
  const [ready, setReady] = useState(false)
  const [pineReady, setPineReady] = useState(false)
  const ensurePineRef = useRef<(() => Promise<void>) | null>(null)
  const positionHandleRef = useRef<{ handle: IndicatorHandle; payload: string } | null>(null)
  const tradeBoxesRef = useRef<{ handle: IndicatorHandle; payload: string } | null>(null)
  const densitiesRef = useRef<{ handle: IndicatorHandle; payload: string } | null>(null)
  const [loading, setLoading] = useState(true)
  // Why the newest candles did not arrive (decision 362): an empty canvas used to be all the user saw.
  const [dataIssue, setDataIssue] = useState<string | null>(null)
  const { theme } = useTheme()
  const marketRef = useRef({ symbol, tf })
  const scriptsRef = useRef(scripts)
  useEffect(() => {
    scriptsRef.current = scripts
  }, [scripts])
  const collectRef = useRef<(() => void) | null>(null)
  const librarySourcesRef = useRef<string[]>([])
  useEffect(() => {
    librarySourcesRef.current = scripts.map((script) => script.source)
  }, [scripts])
  const cbRef = useRef({
    onScriptError,
    onScriptReady,
    onChartReady,
    onScriptRun,
    onAuthorLedger,
    onSignalCheck,
    captureLedger,
  })
  useEffect(() => {
    cbRef.current = {
      onScriptError,
      onScriptReady,
      onChartReady,
      onScriptRun,
      onAuthorLedger,
      onSignalCheck,
      captureLedger,
    }
  })
  useEffect(() => {
    cbRef.current.onChartReady?.(ready ? chartRef.current : null)
  }, [ready])

  useEffect(() => {
    if (captureLedger) collectRef.current?.()
  }, [captureLedger])

  // ---- create / destroy the chart once -------------------------------------
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const handles = handlesRef.current
    let cancelled = false
    let chart: VelaType | null = null
    let pineEngine: InstanceType<PineModule['PineWorkerEngine']> | null = null
    let firstBar: (id: string) => number | null = () => null
    let history: ReturnType<typeof withScriptTimezones>['history'] = () => null
    let pineRetry: ReturnType<typeof setTimeout> | null = null
    let generation = 0
    const latestRuns = new Map<string, { run: ScriptRun; contextKey: string }>()
    const requests = new Map<string, { key: string; serial: number }>()
    let serial = 0
    const signalRequests = new Map<string, number>()
    const collect = (run: ScriptRun) => {
      if (!cbRef.current.captureLedger || cancelled) return
      const script = scriptsRef.current.find((s) => `vn:${s.id}` === run.id)
      if (!script) return
      const contextKey = scriptContextKey(script)
      const handle = handlesRef.current.get(script.id)?.handle
      const expected = handle ? scriptInputs(handle.inputs, script.inputs) : {}
      const actual = handle?.inputValues() ?? {}
      const inputsChanged = Object.entries(expected).some(
        ([k, v]) => JSON.stringify(actual[k]) !== JSON.stringify(v),
      )
      const from = firstBar(run.id)
      const st = run.strategy
      const key = JSON.stringify([
        contextKey,
        actual,
        run.time,
        run.complete,
        from,
        st?.position,
        st?.avgPrice,
        st?.wins,
        st?.losses,
        st?.even,
        st?.netPnl,
        run.cause === 'inputs' ? ++serial : 0,
      ])
      if (requests.get(run.id)?.key === key) return
      const ticket = { key, serial: ++serial }
      requests.set(run.id, ticket)
      const epoch = generation
      const market = { ...marketRef.current }
      const through = run.forming ? run.time : run.time + tfMs(market.tf)
      const base = {
        id: script.id,
        title: run.title,
        symbol: market.symbol,
        tf: market.tf,
        contextKey,
        sourceHash: script.sourceHash ?? null,
        timezone: script.timezone ?? 'UTC',
        kind: run.kind,
        from,
        through,
        inputsChanged,
        complete: run.complete,
        updatedAt: Date.now(),
      }
      const current = () =>
        !cancelled &&
        epoch === generation &&
        requests.get(run.id) === ticket &&
        scriptsRef.current.some((s) => s.id === script.id && scriptContextKey(s) === contextKey)
      if (run.kind !== 'strategy') {
        if (current()) cbRef.current.onAuthorLedger?.({ ...base, trades: [] })
        return
      }
      void run
        .trades()
        .then((trades) => {
          if (current()) cbRef.current.onAuthorLedger?.({ ...base, trades: settledTrades(trades, through) })
        })
        .catch((error: unknown) => {
          if (current()) {
            requests.delete(run.id)
            cbRef.current.onAuthorLedger?.({
              ...base,
              trades: [],
              error: error instanceof Error ? error.message : String(error),
            })
          }
        })
    }
    collectRef.current = () =>
      latestRuns.forEach(({ run, contextKey }) => {
        const script = scriptsRef.current.find((s) => `vn:${s.id}` === run.id)
        if (script && scriptContextKey(script) === contextKey) collect(run)
      })

    loadVela()
      .then(async (vela) => {
        const provider =
          venue === 'binance'
            ? new (await import('@luxalgo/vela/providers/binance')).BinanceProvider()
            : venue === 'hyperliquid'
              ? new (await import('@luxalgo/vela/providers/hyperliquid')).HyperliquidProvider()
              : venue === 'coinbase'
                ? new (await import('@luxalgo/vela/providers/coinbase')).CoinbaseProvider()
                : deltaProvider
        if (cancelled) return
        // Track the newest-page loads (no `to`): a failure or an empty answer shows a message over the chart.
        const watched: DataProvider = Object.assign(Object.create(provider) as DataProvider, {
          getBars: async (ticker: string, timeframe: string, range: BarRange) => {
            const newest = range.to == null
            try {
              const bars = await provider.getBars(ticker, timeframe, range)
              if (newest && !cancelled) setDataIssue(bars.length ? null : `no ${venue} candles for ${ticker}`)
              return bars
            } catch (e) {
              if (newest && !cancelled) setDataIssue(`${venue} candles failed: ${(e as Error)?.message ?? e}`)
              throw e
            }
          },
        })
        try {
          chart = new vela.Vela(el, {
            symbol: venueSymbol(symbol, venue),
            timeframe: deltaToVelaTf(tf),
            live: true,
            theme,
            height,
            volume: true,
            animations: { intro: false, liveBar: false },
            drawings: { clearOnSymbolChange: true },
          })
          try {
            chart.data.registerProvider(venue, watched)
          } catch (e) {
            throw new Error(`registerProvider failed: ${(e as Error).message}`)
          }
          // Candles do not wait for the Pine addon or spawn a worker unless a
          // scanner is selected. One in-flight load belongs to this chart only.
          // A failed load used to be cached for the chart's lifetime: one bad import or registration
          // left every later scanner selection without Pine until a reload. Now a failure clears the
          // load, tears down any half-built engine and retries with backoff; selecting a scanner again
          // also retries. Only the final failure is reported as unavailable.
          let pineLoading: Promise<void> | null = null
          let pineFailures = 0
          let registered = false
          const loadPine = (): Promise<void> =>
            (pineLoading ??= import('@luxalgo/vela-pinets')
              .then((pine) => {
                if (cancelled || !chart || registered) return
                pineEngine = new pine.PineWorkerEngine({
                  props: 'none',
                  importResolver: createLibraryResolver(() => librarySourcesRef.current, api.pineLibrary),
                  footprints:
                    venue === 'delta'
                      ? (s, timeframe, range) => api.footprints(s, timeframe, range)
                      : undefined,
                  ...(PINE_WORKER_URL ? { workerUrl: PINE_WORKER_URL } : {}),
                })
                const adapter = withScriptTimezones(
                  pineEngine,
                  (id) => scriptsRef.current.find((s) => `vn:${s.id}` === id)?.timezone,
                )
                chart.registerEngine('pine', adapter.engine)
                registered = true
                firstBar = adapter.firstBar
                history = adapter.history
                if (pineFailures)
                  toastExternal('info', 'Pine engine started', `after ${pineFailures} failed attempt(s)`)
                pineFailures = 0
                setPineReady(true)
              })
              .catch((e: unknown) => {
                if (cancelled) return
                pineEngine?.terminate()
                pineEngine = null
                pineLoading = null
                pineFailures++
                console.warn(`[vela] Pine engine attempt ${pineFailures} failed`, e)
                const delay = PINE_RETRY_MS[pineFailures - 1]
                if (delay === undefined) {
                  toastExternal(
                    'warn',
                    'Pine engine unavailable',
                    `${(e as Error).message} — select a scanner again to retry`,
                  )
                  pineFailures = 0
                  return
                }
                if (pineFailures === 1) toastExternal('warn', 'Pine engine failed to start', 'retrying…')
                if (pineRetry) clearTimeout(pineRetry)
                pineRetry = setTimeout(() => {
                  pineRetry = null
                  if (!cancelled && scriptsRef.current.length) void loadPine()
                }, delay)
              }))
          ensurePineRef.current = loadPine
          chartRef.current = chart
          if (import.meta.env.DEV) (window as unknown as { __vnChart?: VelaType }).__vnChart = chart
          const offStart = chart.on('load:start', () => {
            generation++
            latestRuns.clear()
            requests.clear()
            setLoading(true)
          })
          const offEnd = chart.on('load:end', () => setLoading(false))
          const offRun = chart.on('script:run', (run) => {
            const script = scriptsRef.current.find((s) => `vn:${s.id}` === run.id)
            if (script) latestRuns.set(run.id, { run, contextKey: scriptContextKey(script) })
            cbRef.current.onScriptRun?.(run)
            if (
              script &&
              venue === 'delta' &&
              cbRef.current.onSignalCheck &&
              run.complete &&
              run.cause !== 'tick' &&
              !chart?.replay.state.active
            ) {
              const ticket = ++serial
              signalRequests.set(run.id, ticket)
              const epoch = generation,
                market = { ...marketRef.current },
                context = scriptContextKey(script)
              const time = run.forming ? run.time - tfMs(market.tf) : run.time
              const inputHistory = history(run.id, time)
              const handle = handlesRef.current.get(script.id)?.handle
              const expected = handle ? scriptInputs(handle.inputs, script.inputs) : {}
              const actual = handle?.inputValues() ?? {}
              const inputsChanged =
                !handle ||
                Object.entries(expected).some(
                  ([key, value]) => JSON.stringify(actual[key]) !== JSON.stringify(value),
                )
              // One selected context transfer per closed bar, rather than one full
              // worker transfer per series. Raw plot values also retain boolean shapes.
              void handle
                ?.context(['plots'])
                .then(async (snapshot) => {
                  const digest = inputHistory
                    ? await crypto.subtle.digest('SHA-256', new TextEncoder().encode(inputHistory.text))
                    : null
                  if (
                    cancelled ||
                    !snapshot ||
                    epoch !== generation ||
                    signalRequests.get(run.id) !== ticket ||
                    !scriptsRef.current.some((s) => s.id === script.id && scriptContextKey(s) === context) ||
                    JSON.stringify(handle.inputValues()) !== JSON.stringify(actual)
                  )
                    return
                  const rawValues = Object.entries(snapshot.plots).filter(([key]) => !key.startsWith('__'))
                  const values = rawValues.slice(0, 512).map(([key, points]) => {
                    const value = points.findLast((p) => p.time === time)?.value
                    return [
                      key,
                      typeof value === 'boolean'
                        ? Number(value)
                        : typeof value === 'number' && Number.isFinite(value)
                          ? value
                          : null,
                    ] as const
                  })
                  cbRef.current.onSignalCheck?.({
                    scannerId: script.id,
                    symbol: market.symbol,
                    tf: market.tf,
                    barTime: time,
                    sourceHash: script.sourceHash ?? null,
                    historyFrom: firstBar(run.id),
                    historyHash: digest
                      ? Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
                      : undefined,
                    historyBars: inputHistory?.count,
                    inputs: script.inputs ?? {},
                    inputsChanged,
                    timezone: script.timezone ?? 'UTC',
                    complete: run.complete,
                    valuesTruncated: rawValues.length > 512,
                    values: Object.fromEntries(values),
                  })
                })
                .catch(() => {
                  /* Missing chart observations are never converted to a successful comparison. */
                })
            }
            collect(run)
          })
          chart.renderer.set('scalePriceOnly', true)
          chart
            .ready()
            .then(() => {
              if (!cancelled) {
                setReady(true)
                setLoading(false)
              }
            })
            .catch((e: unknown) => {
              if (cancelled) return
              console.error('[vela] ready() rejected', e)
              setFailed((e as Error)?.message ?? 'chart failed to load')
            })
          // load safety valve: if nothing arrives in 20 s, drop the spinner but keep the chart
          const t = window.setTimeout(() => setLoading(false), 20_000)
          ;(chart as unknown as { __off?: () => void }).__off = () => {
            offStart()
            offEnd()
            offRun()
            window.clearTimeout(t)
          }
        } catch (e) {
          console.error('[vela] init failed', e)
          const msg = (e as Error)?.message ?? String(e)
          setFailed(msg)
          toastExternal('error', 'Chart failed to initialise — using fallback', msg)
        }
      })
      .catch((e: unknown) => {
        if (cancelled) return
        console.error('[vela] import failed', e)
        setFailed(`library load failed: ${(e as Error)?.message ?? e}`)
      })

    return () => {
      cancelled = true
      generation++
      if (pineRetry) clearTimeout(pineRetry)
      pineRetry = null
      collectRef.current = null
      ensurePineRef.current = null
      positionHandleRef.current = null
      tradeBoxesRef.current = null
      densitiesRef.current = null
      cbRef.current.onChartReady?.(null)
      const c = chartRef.current ?? chart
      chartRef.current = null
      for (const { offs } of handles.values()) offs.forEach((f) => f())
      handles.clear()
      if (c) {
        try {
          ;(c as unknown as { __off?: () => void }).__off?.()
          c.destroy()
        } catch (e) {
          console.warn('[vela] destroy failed', e)
        }
      }
      pineEngine?.terminate()
      try {
        el.innerHTML = ''
      } catch {
        /* ignore */
      }
    }
    // Chart is created once per mount; market/theme/scripts are applied by the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ---- market switch ---------------------------------------------------------
  useEffect(() => {
    const chart = chartRef.current
    if (!chart || !ready) return
    if (marketRef.current.symbol === symbol && marketRef.current.tf === tf) return
    marketRef.current = { symbol, tf }
    // `loading` is driven by Vela's own load:start / load:end events.
    try {
      chart
        .setMarket({ symbol: venueSymbol(symbol, venue), timeframe: deltaToVelaTf(tf) })
        .catch((e: unknown) => {
          console.error('[vela] setMarket failed', e)
          toastExternal('error', 'Failed to switch market', (e as Error)?.message)
          setLoading(false)
        })
    } catch (e) {
      console.error('[vela] setMarket threw', e)
      toastExternal('error', 'Failed to switch market', (e as Error)?.message)
    }
  }, [symbol, tf, ready, venue])

  // ---- theme ------------------------------------------------------------------
  useEffect(() => {
    const chart = chartRef.current
    if (!chart) return
    try {
      chart.setTheme(theme)
    } catch (e) {
      console.warn('[vela] setTheme failed', e)
    }
  }, [theme, ready])

  // Only scanner charts need a Pine worker. Native position levels never do.
  useEffect(() => {
    if (ready && scripts.length) void ensurePineRef.current?.()
  }, [ready, scripts.length])

  useEffect(() => {
    const chart = chartRef.current
    if (!chart || !ready) return
    const old = positionHandleRef.current
    if (!positionOverlay) {
      old?.handle.remove()
      positionHandleRef.current = null
      return
    }
    const payload = JSON.stringify(positionOverlay)
    if (old) {
      if (old.payload !== payload) {
        old.handle.setInputs({ levels: payload })
        old.payload = payload
      }
    } else {
      const handle = chart.addNativeIndicator(POSITION_LEVELS, {
        inputs: { levels: payload },
      })
      positionHandleRef.current = { handle, payload }
    }
  }, [ready, positionOverlay])

  useEffect(() => {
    const chart = chartRef.current
    if (!chart || !ready) return
    const old = tradeBoxesRef.current
    if (!tradeBoxes || !tradeBoxes.boxes.length) {
      old?.handle.remove()
      tradeBoxesRef.current = null
      return
    }
    const payload = JSON.stringify(tradeBoxes)
    if (old) {
      if (old.payload !== payload) {
        old.handle.setInputs({ trades: payload })
        old.payload = payload
      }
    } else {
      tradeBoxesRef.current = {
        handle: chart.addNativeIndicator(TRADE_BOXES, { inputs: { trades: payload } }),
        payload,
      }
    }
  }, [ready, tradeBoxes])

  useEffect(() => {
    const chart = chartRef.current
    if (!chart || !ready) return
    const old = densitiesRef.current
    if (!densities || !densities.lines.length) {
      old?.handle.remove()
      densitiesRef.current = null
      return
    }
    const payload = JSON.stringify(densities)
    if (old) {
      if (old.payload !== payload) {
        old.handle.setInputs({ levels: payload })
        old.payload = payload
      }
    } else {
      densitiesRef.current = {
        handle: chart.addNativeIndicator(DENSITY_LEVELS, { inputs: { levels: payload } }),
        payload,
      }
    }
  }, [ready, densities])

  // ---- scripts diff -------------------------------------------------------------
  useEffect(() => {
    const chart = chartRef.current
    if (!chart || !ready || !pineReady) return
    const want = new Map(scripts.map((s) => [s.id, s]))
    const have = handlesRef.current

    // remove
    for (const [id, entry] of Array.from(have.entries())) {
      if (!want.has(id)) {
        entry.offs.forEach((f) => f())
        try {
          if (typeof entry.handle.remove === 'function') entry.handle.remove()
          else entry.handle.setVisible(false)
        } catch (e) {
          console.warn('[vela] remove indicator failed', e)
        }
        have.delete(id)
      }
    }
    // add / update
    for (const s of want.values()) {
      let existing = have.get(s.id)
      if (existing && existing.timezone !== (s.timezone ?? 'UTC')) {
        existing.offs.forEach((off) => off())
        existing.handle.remove()
        have.delete(s.id)
        existing = undefined
      }
      if (existing) {
        const inputKey = JSON.stringify(s.inputs ?? {})
        if (existing.inputs !== inputKey) {
          existing.handle.setInputs(
            scriptInputs(existing.handle.inputs, s.inputs) as Parameters<IndicatorHandle['setInputs']>[0],
          )
          existing.inputs = inputKey
        }
        if (existing.source !== s.source) {
          // Vela 0.8.2+: updateCode resolves to { ok, error } and keeps the previous code when the new one fails
          const prevSource = existing.source
          existing.source = s.source
          Promise.resolve(existing.handle.updateCode(s.source) as unknown)
            .then((res) => {
              const r = res as { ok?: boolean; error?: unknown } | undefined
              if (r?.ok) {
                existing.handle.setInputs(
                  scriptInputs(existing.handle.inputs, s.inputs) as Parameters<
                    IndicatorHandle['setInputs']
                  >[0],
                )
                cbRef.current.onScriptReady?.(s.id)
              }
              if (r && r.ok === false) {
                existing.source = prevSource
                const msg = r.error instanceof Error ? r.error.message : String(r.error ?? 'unknown error')
                console.warn('[vela] updateCode failed', r.error)
                toastExternal('error', `Script update failed: ${s.title}`, msg)
                cbRef.current.onScriptError?.(s.id, new Error(msg))
              }
            })
            .catch((e: unknown) => {
              existing.source = prevSource
              console.warn('[vela] updateCode failed', e)
              toastExternal('error', `Script update failed: ${s.title}`, (e as Error)?.message)
              cbRef.current.onScriptError?.(s.id, e instanceof Error ? e : new Error(String(e)))
            })
        }
        continue
      }
      try {
        const handle = chart.addIndicator(s.source, {
          id: `vn:${s.id}`,
          language: 'pine',
          overlay: s.overlay ?? true,
          inputs: s.inputs,
          title: s.title,
        })
        const offs: (() => void)[] = []
        try {
          offs.push(
            handle.on('error', ({ error }) => {
              console.warn(`[pine] ${s.title}:`, error)
              toastExternal('error', `Script error: ${s.title}`, error?.message)
              cbRef.current.onScriptError?.(s.id, error)
            }),
          )
          let normalized = false
          offs.push(
            handle.on('ready', () => {
              if (!normalized) {
                normalized = true
                const desired = scriptInputs(handle.inputs, s.inputs)
                const current = handle.inputValues()
                if (
                  Object.entries(desired).some(
                    ([key, value]) => JSON.stringify(current[key]) !== JSON.stringify(value),
                  )
                ) {
                  handle.setInputs(desired as Parameters<IndicatorHandle['setInputs']>[0])
                }
              }
              cbRef.current.onScriptReady?.(s.id)
            }),
          )
        } catch (e) {
          console.warn('[vela] handle.on failed', e)
        }
        have.set(s.id, {
          handle,
          source: s.source,
          inputs: JSON.stringify(s.inputs ?? {}),
          timezone: s.timezone ?? 'UTC',
          offs,
        })
      } catch (e) {
        console.error('[vela] addIndicator failed', e)
        const err = e instanceof Error ? e : new Error(String(e))
        toastExternal('error', `Cannot add script: ${s.title}`, err.message)
        cbRef.current.onScriptError?.(s.id, err)
      }
    }
  }, [scripts, ready, pineReady])

  // A measured footprint arrives after the candle closes. The Pine live session
  // refreshes only its forming tail, so replay these indicators after settlement
  // to replace the previously unavailable closed bar (and rebuild cumulative values).
  const hasFootprints = scripts.some((s) => /\brequest\.footprint\s*\(/.test(s.source))
  useEffect(() => {
    if (!ready || venue !== 'delta' || !hasFootprints) return
    let revision = Math.floor((Date.now() - 15000) / tfMs(tf))
    const timer = window.setInterval(() => {
      const next = Math.floor((Date.now() - 15000) / tfMs(tf))
      if (next === revision || chartRef.current?.replay.state.active) return
      revision = next
      for (const { handle, source } of handlesRef.current.values()) {
        if (!handle.visible || !/\brequest\.footprint\s*\(/.test(source)) continue
        try {
          handle.setVisible(false)
          handle.setVisible(true)
        } catch (e) {
          console.warn('[vela] footprint refresh failed', e)
        }
      }
    }, 5000)
    return () => window.clearInterval(timer)
  }, [ready, venue, tf, hasFootprints])

  useEffect(() => {
    if (!ready || !chartRef.current) return
    chartRef.current.marks.defineGroup({ id: 'bot-decisions', label: 'Bot journal decisions' })
    chartRef.current.marks.defineGroup({ id: 'fill-evidence', label: 'Tick and depth comparisons' })
    chartRef.current.marks.defineGroup({ id: 'bot-fills', label: 'Recorded bot fills' })
    chartRef.current.marks.defineGroup({
      id: 'author-simulation',
      label: 'Author simulation · not bot fills',
    })
    chartRef.current.marks.set(marks ?? [])
  }, [marks, ready, symbol, tf])

  if (failed)
    return venue === 'delta' ? (
      <FallbackChart symbol={symbol} tf={tf} height={height} reason={failed} tickSize={tickSize} />
    ) : (
      <div role="alert" className="panel">
        {venue} data unavailable: {failed}
      </div>
    )

  return (
    <div className="vela-wrap" style={{ height }}>
      <div ref={containerRef} className="vela-container" />
      {loading && (
        <div className="vela-loading" role="status">
          <span className="pulse-dot" aria-hidden /> loading {symbol} · {tf}
        </div>
      )}
      {!loading && dataIssue && (
        <div className="vela-data-issue" role="alert">
          No candles for {symbol} · {tf}. {dataIssue}
        </div>
      )}
    </div>
  )
}
