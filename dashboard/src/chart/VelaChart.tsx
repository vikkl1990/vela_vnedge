import { velaChartSource } from '../../../shared/velaAuthor'
import { chartWindowKey, type ChartCohort, type ChartObservation } from '../../../shared/chartVerification'
import type {
  IndicatorHandle,
  NativeIndicatorDescriptor,
  OHLCV,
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
import { scriptInputs, stratProofState } from './scriptInputs'
import { withScriptTimezones } from './scriptTimezone'
import { scriptContextKey, settledTrades, type AuthorLedger } from './tradeComparison'
import { venueSymbol, type ChartVenue } from './venues'
import { POSITION_LEVELS, positionLevelsIndicator, type PositionOverlay } from './positionOverlay'
import { pineStartup } from './pineStartup'
import {
  SCRIPT_LIFECYCLE,
  SCRIPT_LIFECYCLE_GROUP,
  scriptLifecycleIndicator,
  scriptLifecyclePayload,
  type ScriptLifecycleOverlay,
} from './scriptLifecycle'
import { SCRIPT_SIGNALS_GROUP } from './scriptSignals'

export interface ChartScript {
  cohort?: ChartCohort
  /** Stable id, e.g. scanner id. */
  id: string
  title: string
  /** Executable Pine source (the `patched` field from /api/scanners/:id/source). */
  source: string
  overlay?: boolean
  inputs?: Record<string, number | string | boolean>
  readingHash?: string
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
  /** Authoritative closed bars for desks with their own feed. Never mix in live provider data. */
  snapshot?: { bars: OHLCV[]; timezone: string; indicator?: NativeIndicatorDescriptor }
  positionOverlay?: PositionOverlay | null
  /** Script-reported entry, stop, targets and exit per trade for this market and timeframe. */
  scriptLifecycle?: ScriptLifecycleOverlay | null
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
      void vela.clockCorrection.setServerTimeSource(async () => (await api.clock()).now)
      vela.registerNativeIndicator(positionLevelsIndicator)
      vela.registerNativeIndicator(scriptLifecycleIndicator)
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
  snapshot,
  positionOverlay,
  scriptLifecycle,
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
  const lifecycleHandleRef = useRef<{ handle: IndicatorHandle; payload: string } | null>(null)
  const [loading, setLoading] = useState(true)
  const { theme } = useTheme()
  const marketRef = useRef({ symbol, tf })
  const barsRef = useRef(snapshot?.bars)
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
    let stopPineStartup: (() => void) | undefined
    let firstBar: (id: string) => number | null = () => null
    let history: ReturnType<typeof withScriptTimezones>['history'] = () => null
    let verifyClosed: ReturnType<typeof withScriptTimezones>['closedProof'] = async () => null
    let generation = 0
    const latestRuns = new Map<string, { run: ScriptRun; contextKey: string }>()
    const requests = new Map<string, { key: string; serial: number }>()
    let serial = 0
    const signalRequests = new Map<string, number>()
    const verificationHistory = new Map<string, Promise<Awaited<ReturnType<typeof api.candles>>>>()
    const collect = (run: ScriptRun) => {
      if (!cbRef.current.captureLedger || cancelled) return
      const script = scriptsRef.current.find((s) => `vn:${s.id}` === run.id)
      if (!script || script.cohort) return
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
        try {
          chart = new vela.Vela(el, {
            symbol: venueSymbol(symbol, venue),
            timeframe: deltaToVelaTf(tf),
            data: snapshot?.bars,
            live: !snapshot,
            theme,
            height,
            volume: true,
            animations: { intro: false, liveBar: false },
            drawings: { clearOnSymbolChange: true },
          })
          try {
            if (!snapshot) chart.data.registerProvider(venue, provider)
          } catch (e) {
            throw new Error(`registerProvider failed: ${(e as Error).message}`)
          }
          // Candles do not wait for the Pine addon or spawn a worker unless a
          // scanner is selected. One in-flight load belongs to this chart only.
          const startup = pineStartup(
            async () => {
              const pine = await import('@luxalgo/vela-pinets')
              if (cancelled || !chart) return
              try {
                pineEngine = new pine.PineWorkerEngine({
                  props: 'none',
                  importResolver: createLibraryResolver(() => librarySourcesRef.current, api.pineLibrary),
                  footprints:
                    venue === 'delta'
                      ? (s, timeframe, range) => api.footprints(s, timeframe, range)
                      : undefined,
                })
                const adapter = withScriptTimezones(
                  pineEngine,
                  (id) => scriptsRef.current.find((s) => `vn:${s.id}` === id)?.timezone,
                )
                chart.registerEngine('pine', adapter.engine)
                firstBar = adapter.firstBar
                history = adapter.history
                verifyClosed = adapter.closedProof
                setPineReady(true)
              } catch (error) {
                pineEngine?.terminate()
                pineEngine = null
                throw error
              }
            },
            {
              active: () => !cancelled && !!chart && scriptsRef.current.length > 0,
              failed: (e, final) => {
                console.warn('[vela] registerEngine failed', e)
                toastExternal(
                  'warn',
                  final ? 'Pine engine unavailable' : 'Retrying Pine engine',
                  (e as Error).message,
                )
              },
            },
          )
          ensurePineRef.current = startup.run
          stopPineStartup = startup.stop
          chartRef.current = chart
          // A test handle: the dev server, and the production build made for the browser tests only.
          if (import.meta.env.DEV || import.meta.env.VITE_E2E)
            (window as unknown as { __vnChart?: VelaType }).__vnChart = chart
          const offStart = chart.on('load:start', () => {
            generation++
            verificationHistory.clear()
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
              let verificationIssue: string | undefined
              let checkedInputs = script.inputs ?? {}
              let checkedTime = time
              const inputHistory = history(run.id, time)
              const handle = handlesRef.current.get(script.id)?.handle
              const expected = handle ? scriptInputs(handle.inputs, script.inputs) : {}
              const actual = handle?.inputValues() ?? {}
              const inputsChanged =
                !handle ||
                Object.entries(expected).some(
                  ([key, value]) => JSON.stringify(actual[key]) !== JSON.stringify(value),
                )
              cbRef.current.onSignalCheck?.({
                scannerId: script.id,
                cohort: script.cohort,
                symbol: market.symbol,
                tf: market.tf,
                barTime: time,
                sourceHash: script.sourceHash ?? null,
                readingHash: script.readingHash,
                inputs: script.inputs ?? {},
                inputsChanged,
                timezone: script.timezone ?? 'UTC',
                historyFrom: firstBar(run.id),
                complete: run.complete,
                values: {},
                channels: {
                  alerts: [],
                  labels: [],
                  labelsVerified: false,
                  truncated: false,
                  unavailable: 'Checking closed-bar signal outputs…',
                },
              })
              void (async () => {
                // Resolve the exact server window independently of chart zoom/backfill.
                // This is a read-only chart-engine diagnostic, not a journal replay.
                let receipt = await api.chartReceipt(script.id, market.symbol, market.tf).catch(() => null)
                for (
                  let attempt = 0;
                  attempt < 5 && (!receipt?.barTime || (!script.cohort && receipt.barTime !== time));
                  attempt++
                ) {
                  if (cancelled || epoch !== generation || signalRequests.get(run.id) !== ticket) return null
                  await new Promise((resolve) => setTimeout(resolve, 3000))
                  receipt = await api.chartReceipt(script.id, market.symbol, market.tf).catch(() => null)
                }
                if (
                  !receipt?.barTime ||
                  receipt.barTime > time ||
                  (!script.cohort && receipt.barTime !== time) ||
                  receipt.bars > 4000
                )
                  return null
                checkedTime = receipt.barTime
                const windowKey = chartWindowKey(receipt)
                let loading = verificationHistory.get(windowKey)
                if (!loading) {
                  if (verificationHistory.size >= 4) verificationHistory.clear()
                  loading = api
                    .chartWindow(script.id, market.symbol, market.tf, checkedTime)
                    .then((window) => {
                      if (!Array.isArray(window?.bars))
                        throw new Error('Captured scanner inputs unavailable; wait for a fresh scan')
                      return window.bars
                    })
                  verificationHistory.set(windowKey, loading)
                  void loading.catch(() => verificationHistory.delete(windowKey))
                }
                const bars = await loading
                // Reproduce only the recorded book snapshot. User-configured
                // scanner inputs must still pass the normal comparison.
                if (
                  handle &&
                  !inputsChanged &&
                  market.symbol === 'ETHUSD' &&
                  script.id === 'strat-trap-vwap-engine-author-native' &&
                  receipt.scannerId === script.id &&
                  receipt.tf === market.tf &&
                  receipt.symbol === market.symbol &&
                  receipt.sourceHash === script.sourceHash
                ) {
                  const state = stratProofState(handle.inputs, receipt.inputs ?? {})
                  if (state) {
                    checkedInputs = { ...checkedInputs, ...state.values }
                    return verifyClosed(run.id, checkedTime, { ...actual, ...state.keys }, bars)
                  }
                }
                return verifyClosed(run.id, checkedTime, actual, bars)
              })()
                .catch((error: unknown) => {
                  verificationIssue =
                    error instanceof Error ? error.message : 'Captured scanner inputs unavailable'
                  return null
                })
                .then(async (proof) => {
                  const snapshot = { plots: proof?.plots ?? {} }
                  const proofHistory = proof?.history ?? inputHistory
                  const digest = proofHistory
                    ? await crypto.subtle.digest('SHA-256', new TextEncoder().encode(proofHistory.text))
                    : null
                  if (
                    cancelled ||
                    !snapshot ||
                    epoch !== generation ||
                    signalRequests.get(run.id) !== ticket ||
                    !scriptsRef.current.some((s) => s.id === script.id && scriptContextKey(s) === context) ||
                    JSON.stringify(handle?.inputValues()) !== JSON.stringify(actual)
                  )
                    return
                  const rawValues = Object.entries(snapshot.plots).filter(([key]) => !key.startsWith('__'))
                  const values = rawValues.slice(0, 512).map(([key, points]) => {
                    const value = points.findLast((p) => p.time === checkedTime)?.value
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
                    cohort: script.cohort,
                    symbol: market.symbol,
                    tf: market.tf,
                    barTime: checkedTime,
                    sourceHash: script.sourceHash ?? null,
                    historyFrom: proof?.history.from ?? firstBar(run.id),
                    signalMetadata: proof?.signalMetadata,
                    readingHash: script.readingHash,
                    channels: proof?.channels ?? {
                      alerts: [],
                      labels: [],
                      labelsVerified: false,
                      truncated: false,
                      unavailable:
                        verificationIssue ?? 'Closed-bar verification unavailable; no agreement established',
                    },
                    historyHash: digest
                      ? Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
                      : undefined,
                    historyBars: proofHistory?.count,
                    inputs: checkedInputs,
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
          // Only the display axis follows the journal clock. Keep the script and exchange clocks intact.
          if (snapshot || (venue === 'delta' && symbol === 'ETHUSD')) {
            chart.renderer.applyConfig({
              timeScale: { timezone: snapshot?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone },
            })
          }
          chart
            .ready()
            .then(() => {
              if (!cancelled) {
                const indicator = snapshot?.indicator
                if (indicator && chart) {
                  if (!vela.getNativeIndicator(indicator.type)) vela.registerNativeIndicator(indicator)
                  chart.addNativeIndicator(indicator.type)
                }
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
          if (!snapshot) toastExternal('error', 'Chart failed to initialise — using fallback', msg)
        }
      })
      .catch((e: unknown) => {
        if (cancelled) return
        console.error('[vela] import failed', e)
        setFailed(`library load failed: ${(e as Error)?.message ?? e}`)
      })

    return () => {
      cancelled = true
      stopPineStartup?.()
      generation++
      collectRef.current = null
      ensurePineRef.current = null
      positionHandleRef.current = null
      lifecycleHandleRef.current = null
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
    if (
      marketRef.current.symbol === symbol &&
      marketRef.current.tf === tf &&
      barsRef.current === snapshot?.bars
    )
      return
    barsRef.current = snapshot?.bars
    marketRef.current = { symbol, tf }
    // `loading` is driven by Vela's own load:start / load:end events.
    try {
      chart
        .setMarket({ symbol: venueSymbol(symbol, venue), timeframe: deltaToVelaTf(tf), data: snapshot?.bars })
        .catch((e: unknown) => {
          console.error('[vela] setMarket failed', e)
          toastExternal('error', 'Failed to switch market', (e as Error)?.message)
          setLoading(false)
        })
    } catch (e) {
      console.error('[vela] setMarket threw', e)
      toastExternal('error', 'Failed to switch market', (e as Error)?.message)
    }
  }, [symbol, tf, ready, venue, snapshot?.bars])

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

  // Script-reported levels are host drawings: no Pine compile, and no repaint of the script itself.
  // During a bar replay the indicator clips itself to the chart's newest bar; nothing is pushed per step.
  useEffect(() => {
    const chart = chartRef.current
    if (!chart || !ready) return
    const old = lifecycleHandleRef.current
    if (!scriptLifecycle?.sets.length) {
      old?.handle.remove()
      lifecycleHandleRef.current = null
      return
    }
    const payload = scriptLifecyclePayload(scriptLifecycle)
    if (old) {
      if (old.payload !== payload) {
        old.handle.setInputs({ lifecycle: payload })
        old.payload = payload
      }
    } else {
      const handle = chart.addNativeIndicator(SCRIPT_LIFECYCLE, { inputs: { lifecycle: payload } })
      lifecycleHandleRef.current = { handle, payload }
    }
  }, [ready, scriptLifecycle])

  // ---- scripts diff -------------------------------------------------------------
  useEffect(() => {
    const chart = chartRef.current
    if (!chart || !ready || !pineReady) return
    const want = new Map(scripts.map((s) => [s.id, { ...s, source: velaChartSource(s.id, s.source, tf) }]))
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
  }, [scripts, ready, pineReady, tf])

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
    chartRef.current.marks.defineGroup({
      id: SCRIPT_LIFECYCLE_GROUP,
      label: 'Script lifecycle · script-reported, not bot fills',
    })
    chartRef.current.marks.defineGroup({
      id: SCRIPT_SIGNALS_GROUP,
      label: 'Script signals · script-reported, not bot fills',
    })
    chartRef.current.marks.set(marks ?? [])
  }, [marks, ready, symbol, tf])

  if (failed)
    return snapshot ? (
      <div role="alert" className="panel">
        Vela chart unavailable for {symbol} · {tf}
      </div>
    ) : venue === 'delta' ? (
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
    </div>
  )
}
