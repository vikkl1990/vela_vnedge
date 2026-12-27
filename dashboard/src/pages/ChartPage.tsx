import type { ChartObservation } from '../../../shared/chartVerification'
import type { TradeLine } from '../lib/tradeLines'
import { SignalChecks } from '../chart/SignalChecks'
import type { ScriptRun } from '@luxalgo/vela'
import { keepPreviousData, useQueries, useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { api } from '../api/client'
import { qk, useConfig, useMarkets, usePositions, useScannerIndex, useSignals } from '../api/queries'
import { ChartFrames, FramePicker } from '../chart/ChartFrames'
import { activeChartKeys, retainChartRecord } from '../chart/activeRecords'
import { CryptoComparison } from '../chart/CryptoComparison'
import { decisionMarks } from '../chart/decisionMarks'
import { inChartContext, scannerLabels } from '../chart/selectedContext'
import { useChartJournal } from '../chart/useChartJournal'
import { OrderFlowPanel } from '../chart/OrderFlowPanel'
import { positionOverlay } from '../chart/positionOverlay'
import { TradeComparisonPanel } from '../chart/TradeComparisonPanel'
import { ScriptLifecycleTable, type ScriptLifecycleView } from '../chart/ScriptLifecycleTable'
import { scriptLifecycleMarks, type ScriptLifecycleOverlay } from '../chart/scriptLifecycle'
import { scriptSignalMarks, showsScriptSignals } from '../chart/scriptSignals'
import {
  authorTradeMarks,
  botTradeMarks,
  ledgerCarriesLifecycle,
  scriptContextKey,
  type AuthorLedger,
} from '../chart/tradeComparison'
import { REFRESH } from '../api/refreshPolicy'
import { ScriptReadout } from '../chart/ScriptReadout'
import { snapshotRun, type ScriptSnapshot } from '../chart/scriptSnapshot'
import { VelaChart, type ChartScript } from '../chart/VelaChart'
import { AlertsFeed } from '../components/AlertsFeed'
import {
  Callout,
  ErrorState,
  SearchMultiSelect,
  PageHeader,
  Pill,
  QueryState,
  Section,
  Toolbar,
} from '../components/kit'
import { protectionText, quantityText } from '../lib/protection'

import { fmtPct, fmtPrice, fmtRecordedPrice, pnlClass } from '../lib/format'
import {
  DELTA_TIMEFRAMES,
  ETH_FRAMES_VIEW_DEFAULT,
  ETH_SCALPING_FRAMES,
  FRAME_PRESET,
  tfMs,
} from '../lib/timeframes'
import { useNow } from '../lib/useNow'
import type { Market } from '../api/types'
import { useLiveTick } from '../sse/prices'
import '../styles/pages/chart.css'

import { focusId } from '../lib/ethWorkspace'
import { ethOverlays } from '../chart/ethOverlays'
import { willyContract } from '../../../shared/willyContracts'

const LS_KEY = 'vnedge.chart'

export function ChartPage({
  fixedSymbol,
  desk = false,
  tradeLines,
  onTradeLineMove,
  onPriceMenu,
}: {
  fixedSymbol?: string
  desk?: boolean
  /** Decision 380: lines the Cockpit lets the desk drag on the single chart. */
  tradeLines?: TradeLine[]
  onTradeLineMove?: (id: string, price: number) => void
  onPriceMenu?: (price: number, x: number, y: number) => void
} = {}) {
  const markets = useMarkets()
  const config = useConfig()
  const scanners = useScannerIndex()
  const [params, setParams] = useSearchParams()
  const ethPaper = fixedSymbol === 'ETHUSD' && config.data?.runtimeProfile === 'eth-scalping'
  const requestedCohort = ethPaper ? '' : (params.get('cohort') ?? '')
  const willyOnly = fixedSymbol === 'ETHUSD' && params.get('family') === 'willy'

  const [symbolSel, setSymbol] = useState<string>(() => {
    if (params.get('symbol')) return params.get('symbol')!
    try {
      return JSON.parse(localStorage.getItem(LS_KEY) ?? '{}').symbol ?? ''
    } catch {
      return ''
    }
  })
  const [storedTf, setStoredTf] = useState<string>(() => {
    const linked = params.get('tf')
    if (linked && ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '1d'].includes(linked))
      return linked
    if (fixedSymbol) return '15m'
    try {
      return JSON.parse(localStorage.getItem(LS_KEY) ?? '{}').tf ?? '15m'
    } catch {
      return '15m'
    }
  })
  const frame = params.get('tf')
  const tf = ethPaper
    ? frame && ETH_SCALPING_FRAMES.includes(frame)
      ? frame
      : '15m'
    : fixedSymbol && frame && DELTA_TIMEFRAMES.some((item) => item === frame)
      ? frame
      : storedTf
  const setTf = (next: string, scanner?: string) => {
    setStoredTf(next)
    if (fixedSymbol) {
      const nextParams = new URLSearchParams(params)
      nextParams.set('tf', next)
      if (ethPaper && scanner) {
        nextParams.set('add', scanner)
        if (willyContract(scanner)) nextParams.set('family', 'willy')
        else nextParams.delete('family')
      }
      setParams(nextParams, { replace: true })
    }
  }
  // single chart or several timeframes side by side (decision 97), remembered with the symbol
  const [view, setView] = useState<'single' | 'frames'>(() => {
    if (fixedSymbol || params.get('cohort')) return 'single'
    try {
      return JSON.parse(localStorage.getItem(LS_KEY) ?? '{}').view === 'frames' ? 'frames' : 'single'
    } catch {
      return 'single'
    }
  })
  const [frames, setFrames] = useState<string[]>(() => {
    // The ETH workspace compares a script across its scalping frames, not the global preset.
    if (fixedSymbol === 'ETHUSD') return ETH_FRAMES_VIEW_DEFAULT
    try {
      const f = JSON.parse(localStorage.getItem(LS_KEY) ?? '{}').frames
      return Array.isArray(f) && f.length ? f : FRAME_PRESET
    } catch {
      return FRAME_PRESET
    }
  })
  const [selected, setSelected] = useState<string[]>([])
  // decision 153: the Library's "Add to chart" hands scripts over as ?add=<id>[,<id>], any runnable script, enabled or not
  const addedIds = useMemo(
    () =>
      (params.get('add') ?? (desk ? focusId(params) : undefined) ?? '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
    [params, desk],
  )
  const removeAdded = (id: string) => {
    const left = addedIds.filter((x) => x !== id)
    const p = new URLSearchParams(params)
    if (left.length) p.set('add', left.join(','))
    else p.delete('add')
    setParams(p, { replace: true })
  }
  const [showPosition, setShowPosition] = useState(true)
  const [contextScripts, setContextScripts] = useState<string[]>([])
  const [scriptErrors, setScriptErrors] = useState<Record<string, string>>({})
  const [signalChecks, setSignalChecks] = useState<Record<string, ChartObservation>>({})
  const [runs, setRuns] = useState<Record<string, ScriptSnapshot>>({})
  const [readoutOpen, setReadoutOpen] = useState(false)
  const [showFills, setShowFills] = useState(true)
  const [authorsEnabled, setShowAuthors] = useState(true)
  const showAuthors = !ethPaper && authorsEnabled
  // Null follows the default: on while a Willy script is on the chart, until the user chooses.
  const [lifecycleChoice, setLifecycleChoice] = useState<boolean | null>(null)
  const [journalBook, setJournalBook] = useState<'paper' | 'shadow'>('paper')
  const [tradeDays, setTradeDays] = useState('7')
  const [ledgers, setLedgers] = useState<Record<string, AuthorLedger>>({})
  const [comparisonOpen, setComparisonOpen] = useState(false)

  const symbolOptions = useMemo(() => {
    if (fixedSymbol) return [fixedSymbol]
    const list = (markets.data ?? []).map((m) => m.symbol)
    for (const s of config.data?.symbols ?? []) if (!list.includes(s)) list.unshift(s)
    return list
  }, [markets.data, config.data, fixedSymbol])

  const symbol = fixedSymbol || symbolSel || symbolOptions[0] || 'BTCUSD'
  const comparisons = useQuery({
    enabled: !ethPaper,
    queryKey: ['chart-cohorts', symbol, tf],
    queryFn: () => api.chartCohorts(symbol, tf),
    staleTime: 30000,
  })
  const comparisonOptions = (Array.isArray(comparisons.data) ? comparisons.data : []).filter(
    (cohort) => !willyOnly || !!willyContract(cohort.sourceScannerId),
  )
  const comparisonId =
    !willyOnly || comparisonOptions.some((cohort) => cohort.id === requestedCohort) ? requestedCohort : ''
  const comparisonActive = Boolean(comparisonId && view === 'single')
  const displayedBook = ethPaper ? 'paper' : comparisonActive ? 'shadow' : journalBook
  useEffect(() => {
    try {
      if (!fixedSymbol) localStorage.setItem(LS_KEY, JSON.stringify({ symbol, tf, view, frames }))
    } catch {
      /* ignore */
    }
  }, [symbol, tf, view, frames, fixedSymbol])

  const availableScanners = useMemo(
    () =>
      (scanners.data ?? []).filter(
        (s) => s.status === 'ok' && !s.hidden && (!willyOnly || !!willyContract(s.id)),
      ),
    [scanners.data, willyOnly],
  )
  const zeiierman = useMemo(
    () =>
      (scanners.data ?? [])
        .filter(
          (s) =>
            s.status === 'ok' &&
            !s.hidden &&
            !s.id.includes('machine-learning-rsi') &&
            (('author' in s && s.author === 'Zeiierman') || s.id.includes('zeiierman')),
        )
        .sort((a, b) => a.name.localeCompare(b.name)),
    [scanners.data],
  )
  const scannerLabelById = useMemo(() => scannerLabels(scanners.data ?? []), [scanners.data])
  const scannerNames = useMemo(
    () => availableScanners.map((s) => scannerLabelById.get(s.id)!),
    [availableScanners, scannerLabelById],
  )

  // the open position on this market: its levels are drawn as an overlay, and the scanner that
  // opened it is selected automatically, so the chart shows the indicator that made the decision
  const positions = usePositions()
  const [positionId, setPositionId] = useState<number | null>(null)
  const [focusedScannerId, setFocusedScannerId] = useState<string | null>(null)
  const symbolPositions = useMemo(
    () =>
      (positions.data ?? []).filter(
        (p) => p.symbol === symbol && (!willyOnly || !!willyContract(p.scannerId)),
      ),
    [positions.data, symbol, willyOnly],
  )
  const quickPositions = fixedSymbol ? symbolPositions : positions.data
  const position = useMemo(
    () =>
      positionId !== null && !desk
        ? symbolPositions.find((p) => p.id === positionId && (!fixedSymbol || p.tf === tf))
        : (symbolPositions.find((p) => p.tf === tf && (!ethPaper || addedIds.includes(p.scannerId))) ??
          (fixedSymbol ? undefined : symbolPositions[0])),
    [symbolPositions, positionId, tf, fixedSymbol, ethPaper, addedIds, desk],
  )
  // Establish the derived initial selection before painting, then retain it across a close.
  if (!desk && position && (focusedScannerId !== position.scannerId || positionId === null)) {
    setFocusedScannerId(position.scannerId)
    if (positionId === null) setPositionId(position.id)
  }
  // Keep the chosen source after its position closes so its final fill does not disappear.
  const autoScannerId = comparisonActive ? null : (position?.scannerId ?? focusedScannerId)
  const heldScanner = useMemo(
    () => (scanners.data ?? []).find((s) => s.id === autoScannerId && s.status === 'ok'),
    [autoScannerId, scanners.data],
  )
  const autoName = heldScanner ? (scannerLabelById.get(heldScanner.id) ?? heldScanner.name) : null
  const shownSelection = useMemo(
    () => (autoName && !selected.includes(autoName) ? [...selected, autoName] : selected),
    [selected, autoName],
  )
  const addedScanners = useMemo(
    () =>
      addedIds
        .map((id) => (scanners.data ?? []).find((s) => s.id === id))
        .filter((s): s is NonNullable<typeof s> =>
          Boolean(s && s.status === 'ok' && (!willyOnly || willyContract(s.id))),
        ),
    [addedIds, scanners.data, willyOnly],
  )
  const selectedIds = useMemo(() => {
    const ids = availableScanners
      .filter((s) => shownSelection.includes(scannerLabelById.get(s.id)!))
      .map((s) => s.id)
    if (heldScanner && !ids.includes(heldScanner.id)) ids.push(heldScanner.id)
    for (const s of addedScanners) if (!ids.includes(s.id)) ids.push(s.id)
    if (comparisonId && view === 'single' && !ids.includes(comparisonId)) ids.push(comparisonId)
    return ids
  }, [availableScanners, shownSelection, addedScanners, heldScanner, comparisonId, view, scannerLabelById])

  // A separate chart layer keeps the desk focus, journal and decision queries
  // on the selected scanner even with several research studies visible.
  const [studySelection, setStudies] = useState<string[]>([])
  const studyIds = useMemo(
    () => (ethPaper ? studySelection.filter((id) => zeiierman.some((s) => s.id === id)) : []),
    [studySelection, zeiierman, ethPaper],
  )
  const previewIds = useMemo(
    () => Array.from(new Set([...selectedIds, ...studyIds])),
    [selectedIds, studyIds],
  )
  const recordSignalCheck = (o: ChartObservation) =>
    setSignalChecks((prev) =>
      retainChartRecord(
        prev,
        `${o.symbol}:${o.tf}:${o.scannerId}`,
        o,
        activeChartKeys(symbol, view === 'frames' ? frames : [tf], previewIds),
      ),
    )

  const recordLedger = (ledger: AuthorLedger) =>
    setLedgers((prev) =>
      retainChartRecord(
        prev,
        `${ledger.symbol}:${ledger.tf}:${ledger.id}`,
        ledger,
        activeChartKeys(symbol, view === 'frames' ? frames : [tf], previewIds),
      ),
    )
  const recordRun = (frame: string, run: ScriptRun) =>
    setRuns((prev) =>
      retainChartRecord(
        prev,
        `${symbol}:${frame}:${run.id}`,
        snapshotRun(run, frame),
        activeChartKeys(symbol, view === 'frames' ? frames : [tf], previewIds, 'vn:'),
      ),
    )

  // A Pine script can draw its own simulated prices and trade tables over the candles.
  // The desk starts with journal evidence, keeping the optional overlay off the critical path.
  const [preview, setPreview] = useState(!desk)
  const sources = useQueries({
    queries: (preview ? previewIds : []).map((id) => ({
      queryKey: qk.scannerSource(id),
      queryFn: () => api.scannerSource(id),
      staleTime: 5 * 60_000,
      retry: 1,
    })),
  })

  const scripts = useMemo<ChartScript[]>(() => {
    if (!preview) return []
    const out: ChartScript[] = []
    previewIds.forEach((id, i) => {
      const src = sources[i]?.data
      const sc = (scanners.data ?? []).find((s) => s.id === id)
      if (
        src?.patched &&
        (sc || src.cohort) &&
        (!src.cohort || (src.cohort.symbol === symbol && src.cohort.tf === tf))
      )
        out.push({
          id,
          title: src.cohort ? (src.name ?? id) : sc!.name,
          source: src.patched,
          overlay: src.overlay ?? sc?.overlay,
          cohort: src.cohort,
          inputs: src.inputs,
          sourceHash: src.sourceHash,
          readingHash: src.readingHash,
          timezone: src.timezone,
        })
    })
    if (fixedSymbol === 'ETHUSD')
      out.push(...ethOverlays.filter((overlay) => contextScripts.includes(overlay.id)))
    return out
  }, [previewIds, sources, scanners.data, symbol, tf, fixedSymbol, contextScripts, preview])

  const peakR = position?.peakR ?? null

  const positionLevels = useMemo(
    () => (showPosition && position && !comparisonActive ? positionOverlay(position) : null),
    [showPosition, position, comparisonActive],
  )

  const [allSignalFrames, setAllSignalFrames] = useState(false)
  const [signalHistory, setSignalHistory] = useState(false)
  const now = useNow(60_000)
  const chartScannerIds = useMemo(
    () =>
      comparisonActive
        ? [comparisonId]
        : [
            ...new Set([
              ...selectedIds,
              ...(ethPaper ? addedIds : []),
              ...(autoScannerId ? [autoScannerId] : []),
            ]),
          ].sort(),
    [comparisonActive, comparisonId, selectedIds, autoScannerId, addedIds, ethPaper],
  )
  const signalQueries = useQueries({
    queries: (comparisonActive ? [] : chartScannerIds).map((scanner) => {
      const query = {
        scanner,
        symbol,
        tf: allSignalFrames || view === 'frames' ? undefined : tf,
        since: signalHistory ? undefined : now - 86_400_000,
        limit: 100,
      }
      return {
        queryKey: qk.signals(query),
        queryFn: () => api.signals(query),
        refetchInterval: REFRESH.slow,
        retry: 1,
        // The 24h window slides each minute and changes the key: keep the marks on screen while it reloads.
        placeholderData: keepPreviousData,
      }
    }),
  })
  const signalRows = useMemo(
    () =>
      [
        ...new Map(
          signalQueries
            .flatMap((query) => query.data ?? [])
            .filter(
              (row) =>
                chartScannerIds.includes(row.scannerId) &&
                row.symbol === symbol &&
                (allSignalFrames || view === 'frames' || row.tf === tf),
            )
            .map((row) => [`${row.scannerId}:${row.id}`, row]),
        ).values(),
      ].sort((a, b) => b.at - a.at),
    [signalQueries, chartScannerIds, symbol, allSignalFrames, view, tf],
  )
  const signals = {
    data:
      signalQueries.length && signalQueries.every((query) => query.data === undefined)
        ? undefined
        : signalRows,
    isLoading: signalQueries.some((query) => query.isLoading),
    isError: signalQueries.some((query) => query.isError),
    error: signalQueries.find((query) => query.error)?.error,
    refetch: () => Promise.all(signalQueries.map((query) => query.refetch())),
  }
  const positionSignals = useSignals(
    { positionId: position?.id ?? -1, kind: 'entry', limit: 1 },
    !!position && !desk,
  )
  // the model's score for the entry that opened this position, when the model had an opinion at all
  const entrySignal = useMemo(
    () => (position ? positionSignals.data?.[0] : undefined),
    [positionSignals.data, position],
  )
  // The script's own lifecycle, replayed by the server per frame. A cohort is read through its source.
  const lifecycleSubjects = useMemo(() => {
    if (comparisonActive) {
      const cohort = comparisonOptions.find((c) => c.id === comparisonId)
      return cohort && willyContract(cohort.sourceScannerId)
        ? [{ id: cohort.id, scanner: cohort.sourceScannerId, title: cohort.label }]
        : []
    }
    return chartScannerIds
      .filter((id) => willyContract(id))
      .map((id) => ({
        id,
        scanner: id,
        title: (scanners.data ?? []).find((s) => s.id === id)?.name ?? id,
      }))
    // comparisonOptions is rebuilt every render; its content follows comparisons.data.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [comparisonActive, comparisonId, comparisons.data, willyOnly, chartScannerIds, scanners.data])
  const showLifecycle = !ethPaper && (lifecycleChoice ?? (willyOnly || lifecycleSubjects.length > 0))
  const tradeFrom =
    tradeDays === 'all' ? undefined : Math.floor(now / 86400000) * 86400000 - Number(tradeDays) * 86400000
  const journalQuery = {
    book: displayedBook,
    scanner: comparisonActive ? comparisonId : undefined,
    symbol,
    tf: view === 'frames' ? undefined : tf,
    status: 'closed',
    scope: comparisonActive ? 'plans' : 'all',
    history: ethPaper ? 'current' : 'all',
    dateBy: 'exit',
    sort: 'newest',
    from: tradeFrom,
    limit: 200,
  }
  const closedTrades = useChartJournal(
    journalQuery,
    chartScannerIds,
    showFills || showAuthors || (showLifecycle && lifecycleSubjects.length > 0),
  )
  const openTrades = useChartJournal(
    { ...journalQuery, status: 'open', history: 'current', dateBy: 'entry', from: undefined },
    chartScannerIds,
    showFills || (showLifecycle && lifecycleSubjects.length > 0),
  )
  const tradeRows = useMemo(
    () => [
      ...new Map(
        (closedTrades.data?.pages.flatMap((p) => p.rows) ?? [])
          .filter((row) => row.status === 'closed')
          .map((row) => [`${row.book}:${row.scannerId}:${row.id}`, row]),
      ).values(),
    ],
    [closedTrades.data],
  )
  const openRows = useMemo(
    () => [
      ...new Map(
        (openTrades.data?.pages.flatMap((p) => p.rows) ?? [])
          .filter((row) => row.status === 'open' && !row.archived)
          .map((row) => [`${row.book}:${row.scannerId}:${row.id}`, row]),
      ).values(),
    ],
    [openTrades.data],
  )
  const fillRows = useMemo(
    () => [
      ...new Map(
        [...openRows, ...tradeRows].map((row) => [`${row.book}:${row.scannerId}:${row.id}`, row]),
      ).values(),
    ],
    [openRows, tradeRows],
  )
  // Only then can the journal say a script trade has no bot trade: both lists answered, no page left.
  const journalComplete =
    closedTrades.isSuccess && openTrades.isSuccess && !closedTrades.hasNextPage && !openTrades.hasNextPage
  const lifecycleFrames = useMemo(() => (view === 'frames' ? frames : [tf]), [view, frames, tf])
  const lifecycleCells = useMemo(
    () => lifecycleSubjects.flatMap((subject) => lifecycleFrames.map((frame) => ({ ...subject, frame }))),
    [lifecycleSubjects, lifecycleFrames],
  )
  const lifecycleQueries = useQueries({
    queries: (showLifecycle ? lifecycleCells : []).map((cell) => ({
      queryKey: ['script-lifecycle', cell.scanner, symbol, cell.frame],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.scriptLifecycle(cell.scanner, symbol, cell.frame, signal),
      // The replay only changes when a bar closes; never poll faster than every 30 seconds.
      refetchInterval: Math.max(30_000, tfMs(cell.frame)),
      staleTime: 30_000,
      retry: 1,
    })),
  })
  const lifecycleKey = lifecycleQueries
    .map((q) => `${q.dataUpdatedAt}:${q.errorUpdatedAt}:${q.isLoading}`)
    .join('|')
  const lifecycleViews = useMemo<ScriptLifecycleView[]>(
    () =>
      (showLifecycle ? lifecycleCells : []).map((cell, i) => {
        const query = lifecycleQueries[i]
        return {
          id: cell.id,
          title: cell.title,
          tf: cell.frame,
          loading: !!query?.isLoading,
          error: query?.error ? (query.error as Error).message : undefined,
          data: query?.data,
          rows: fillRows.filter((r) => r.scannerId === cell.id && r.symbol === symbol && r.tf === cell.frame),
          loaded: { book: displayedBook, from: tradeFrom, complete: journalComplete },
        }
      }),
    // lifecycleKey stands for the query results, which are a new array on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      showLifecycle,
      lifecycleCells,
      lifecycleKey,
      fillRows,
      symbol,
      displayedBook,
      tradeFrom,
      journalComplete,
    ],
  )
  const lifecycleByFrame = useMemo(() => {
    const out: Record<string, ScriptLifecycleOverlay> = {}
    for (const v of lifecycleViews) {
      if (v.data?.status !== 'ok' || v.data.symbol !== symbol || v.data.tf !== v.tf) continue
      out[v.tf] ??= { symbol, tf: v.tf, sets: [] }
      out[v.tf].sets.push({ scannerId: v.id, through: v.data.through, trades: v.data.trades })
    }
    return out
  }, [lifecycleViews, symbol])
  const shownLedgers = useMemo(
    () =>
      Object.values(ledgers).filter(
        (l) =>
          l.symbol === symbol &&
          (view === 'frames' ? frames.includes(l.tf) : l.tf === tf) &&
          !scriptErrors[l.id] &&
          scripts.some((s) => s.id === l.id && scriptContextKey(s) === l.contextKey),
      ),
    [ledgers, symbol, view, frames, tf, scriptErrors, scripts],
  )
  // A lifecycle is shown inside its script's ledger block; with no such block (comparison off, a cohort,
  // a failed or unfinished chart run, a strategy) it is listed on its own so its state is never hidden.
  const standaloneLifecycles = useMemo(
    () =>
      showAuthors && !comparisonActive
        ? lifecycleViews.filter(
            (v) => !shownLedgers.some((l) => l.id === v.id && l.tf === v.tf && ledgerCarriesLifecycle(l)),
          )
        : lifecycleViews,
    [showAuthors, comparisonActive, lifecycleViews, shownLedgers],
  )
  const marksByFrame = useMemo(() => {
    const build = (frame: string) => [
      ...decisionMarks(
        comparisonActive
          ? []
          : (signals.data ?? []).filter((s) => inChartContext(s, chartScannerIds, symbol, frame)),
      ),
      ...(showFills
        ? botTradeMarks(
            fillRows.filter((r) => inChartContext(r, chartScannerIds, symbol, frame)),
            ethPaper ? 'paper-fills' : 'include-legacy',
          )
        : []),
      ...(showAuthors && !comparisonActive
        ? authorTradeMarks(shownLedgers.filter((l) => l.tf === frame))
        : []),
      ...lifecycleViews
        .filter((v) => v.tf === frame && lifecycleByFrame[frame]?.sets.some((set) => set.scannerId === v.id))
        .flatMap((v) =>
          // A configured reading has no folded lifecycle: its signals are marked as the script reported them.
          showsScriptSignals(v.data)
            ? scriptSignalMarks(v.data!.signals ?? [], { scannerId: v.id, title: v.title, tf: frame })
            : scriptLifecycleMarks(v.data!.trades, { scannerId: v.id, title: v.title, tf: frame }),
        ),
    ]
    return Object.fromEntries(
      (view === 'frames' ? [...new Set([tf, ...frames])] : [tf]).map((frame) => [frame, build(frame)]),
    )
  }, [
    signals.data,
    chartScannerIds,
    symbol,
    view,
    ethPaper,
    showFills,
    fillRows,
    showAuthors,
    shownLedgers,
    frames,
    tf,
    comparisonActive,
    lifecycleViews,
    lifecycleByFrame,
  ])
  const marks = marksByFrame[tf] ?? []

  const positionBadge =
    showPosition && position && !comparisonActive ? (
      <details className="panel chart-position-summary">
        <summary>
          <strong>
            OPEN #{position.id} · {position.side.toUpperCase()} {position.symbol} · {position.tf}
          </strong>{' '}
          · {quantityText(position.qtyOpen, position.contractValue)} {position.symbol.replace(/USD$/, '')} ·
          SL {fmtPrice(position.sl, markets.data?.find((m) => m.symbol === symbol)?.tickSize)} · details
        </summary>
        <div>
          {position.scannerName}
          {heldScanner && !heldScanner.enabled ? ' · disabled for new entries' : ''}
        </div>
        <div className="mono">
          Entry {fmtPrice(position.entryPrice, markets.data?.find((m) => m.symbol === symbol)?.tickSize)} · SL{' '}
          {fmtPrice(position.sl, markets.data?.find((m) => m.symbol === symbol)?.tickSize)}
        </div>
        <div className="mono">
          {position.tp
            .map((price, i) =>
              price == null
                ? null
                : `TP${i + 1} ${fmtPrice(price, markets.data?.find((m) => m.symbol === symbol)?.tickSize)}${(position.legs?.[i] ?? 0) <= 0 ? ' (no contracts)' : position.tpHit[i] ? ' ✓' : ` (${position.legs![i]} contracts)`}`,
            )
            .filter(Boolean)
            .join(' · ')}
        </div>
        <div>
          ML entry P(win):{' '}
          {entrySignal?.mlProb != null
            ? `${(entrySignal.mlProb * 100).toFixed(1)}%`
            : positionSignals.isLoading
              ? 'loading…'
              : 'unavailable at entry'}
        </div>
        <div className="muted">Recorded entry prediction · no live price forecast</div>
        <p className="small muted">{protectionText(position)}</p>
      </details>
    ) : null
  const market = markets.data?.find((m) => m.symbol === symbol)

  const layers = (
    <>
      {' '}
      <p className="small muted">Chart selection is read-only and does not enable a scanner for trading.</p>
      <Section title="Trade layers" variant="panel">
        {!chartScannerIds.length && (
          <p className="small muted">
            Choose an overlay scanner or an open position to load its recorded decisions and fills.
          </p>
        )}
        <Toolbar>
          <label className="field-inline">
            <input type="checkbox" checked={showFills} onChange={(e) => setShowFills(e.target.checked)} />{' '}
            Recorded bot fills
          </label>
          {!ethPaper && (
            <>
              <label className="field-inline">
                <input
                  type="checkbox"
                  checked={showAuthors}
                  onChange={(e) => setShowAuthors(e.target.checked)}
                />{' '}
                Author comparison
              </label>
              <label
                className="field-inline"
                title="What the script itself reported, replayed by the server on closed bars: its signals, and its entry, stop, targets and exit where an author adapter exists"
              >
                <input
                  type="checkbox"
                  checked={showLifecycle}
                  onChange={(e) => setLifecycleChoice(e.target.checked)}
                />{' '}
                Script signals and lifecycle
              </label>
              <label className="field-inline">
                Trade book{' '}
                <select
                  className="select"
                  aria-label="Chart trade book"
                  value={displayedBook}
                  disabled={comparisonActive}
                  onChange={(e) => setJournalBook(e.target.value as 'paper' | 'shadow')}
                >
                  <option value="paper">Paper</option>
                  <option value="shadow">Shadow · includes research plans</option>
                </select>
              </label>
            </>
          )}
          <label className="field-inline">
            Closed trades{' '}
            <select
              className="select"
              aria-label="Chart trade window"
              value={tradeDays}
              onChange={(e) => setTradeDays(e.target.value)}
            >
              <option value="7">Last 7 UTC days + today</option>
              <option value="30">Last 30 UTC days + today</option>
              <option value="all">All retained history</option>
            </select>
          </label>
        </Toolbar>
        <p className="small muted">
          {openTrades.data ? openRows.length : '…'} of {openTrades.data?.pages[0]?.total ?? '…'} current open
          trades and {tradeRows.length} of {closedTrades.data?.pages[0]?.total ?? '…'} closed {displayedBook}{' '}
          trades
          {ethPaper ? (
            ` loaded. Fills: B = Paper entry · P = partial exit · X = final exit, over the trade window above. Decisions: E = opened · × = rejected · … = pending · ↩ = exit signal, ${signalHistory ? 'latest 100 per scanner' : 'last 24 hours, latest 100 per scanner'}, on confirmed candles. Fills use execution times.`
          ) : (
            <>
              {comparisonActive ? ' for this exact cohort' : ''} loaded, including reset archives. B = bot
              entry · P = partial exit · X = final exit · A/x = author simulation · S/1/2/3/m/s =
              script-reported lifecycle · ▲/▼/× = script-reported signals, not bot fills. Fill marks use
              recorded execution times; signal decisions stay on their source candles. Only selected scanners
              appear on their recorded timeframe. Click timeline marks for prices, fees, net R and exit
              reasons.
            </>
          )}
        </p>
        {closedTrades.isError && (
          <ErrorState
            error={closedTrades.error}
            label="Trade journal unavailable"
            onRetry={() => void closedTrades.refetch()}
          />
        )}
        {openTrades.isError && (
          <ErrorState
            error={openTrades.error}
            label="Open trade receipts unavailable"
            onRetry={() => void openTrades.refetch()}
          />
        )}
        {openTrades.hasNextPage && (
          <button
            className="btn btn-sm"
            disabled={openTrades.isFetchingNextPage}
            onClick={() => void openTrades.fetchNextPage()}
          >
            Load more open trades
          </button>
        )}
        {closedTrades.hasNextPage && (
          <button
            className="btn btn-sm"
            disabled={closedTrades.isFetchingNextPage}
            onClick={() => void closedTrades.fetchNextPage()}
          >
            {closedTrades.isFetchingNextPage ? 'Loading…' : 'Load more closed trades'}
          </button>
        )}
      </Section>
    </>
  )
  const inputs = (
    <>
      {' '}
      {scripts.length > 0 && (
        <details className="small chart-inputs">
          <summary>Bot script inputs and source versions</summary>
          {scripts.map((s) => (
            <p key={s.id} className="mono">
              {s.title} · source {s.sourceHash ?? 'unknown'} · bot timezone {s.timezone ?? 'UTC'} · inputs{' '}
              {JSON.stringify(s.inputs ?? {})}
              {' · Applied separately to this script’s execution; chart display clock is independent.'}
            </p>
          ))}
        </details>
      )}
    </>
  )
  const overlays = (
    <>
      {' '}
      {fixedSymbol === 'ETHUSD' && (
        <div className="chart-row" role="group" aria-label="ETH Vela overlays">
          {ethOverlays.map((overlay) => (
            <label key={overlay.id} className="check">
              <input
                type="checkbox"
                checked={contextScripts.includes(overlay.id)}
                onChange={(e) =>
                  setContextScripts(
                    e.target.checked
                      ? [...contextScripts, overlay.id]
                      : contextScripts.filter((id) => id !== overlay.id),
                  )
                }
              />{' '}
              {overlay.title}
            </label>
          ))}
        </div>
      )}
    </>
  )
  const studies = ethPaper && zeiierman.length > 0 && (
    <div className="chips-row" style={{ maxWidth: '100%', minWidth: 0 }}>
      <select
        aria-label="Add Zeiierman chart study"
        className="select"
        style={{ maxWidth: 'min(310px, 70vw)' }}
        value=""
        onChange={(e) => {
          const id = e.target.value
          if (!zeiierman.some((s) => s.id === id) || previewIds.includes(id)) return
          setStudies((prev) => [...prev, id])
          setPreview(true)
        }}
      >
        <option value="">Zeiierman · Add chart study</option>
        {zeiierman.map((s) => (
          <option key={s.id} value={s.id} disabled={previewIds.includes(s.id)}>
            {s.name}
          </option>
        ))}
      </select>
      {studyIds.map((id) => (
        <button
          key={id}
          className="chip chip-on"
          style={{ maxWidth: '100%', whiteSpace: 'normal', overflowWrap: 'anywhere' }}
          title={scriptErrors[id] ?? 'Chart only · remove study'}
          onClick={() => setStudies((prev) => prev.filter((x) => x !== id))}
        >
          {zeiierman.find((s) => s.id === id)?.name}
          {scriptErrors[id] ? ' · unavailable' : ''} ×
        </button>
      ))}
    </div>
  )
  const selector = (
    <div className="chips-row">
      {studies}
      <SearchMultiSelect
        label="Overlay scripts"
        options={scannerNames}
        value={ethPaper ? addedScanners.map((s) => scannerLabelById.get(s.id) ?? s.name) : shownSelection}
        onChange={(names) => {
          if (ethPaper) {
            const next = new URLSearchParams(params)
            const ids = availableScanners
              .filter((s) => names.includes(scannerLabelById.get(s.id)!))
              .map((s) => s.id)
            if (ids.length) next.set('add', ids.join(','))
            else next.delete('add')
            setParams(next, { replace: true })
            return
          }
          setSelected(names)
          if (!position && autoName && !names.includes(autoName)) setFocusedScannerId(null)
        }}
        emptyLabel={availableScanners.length ? 'none selected' : 'no runnable scanners'}
      />
      {ethPaper && !scanners.isLoading && addedIds.some((id) => !addedScanners.some((s) => s.id === id)) && (
        <Pill tone="warn">Selected overlay unavailable</Pill>
      )}
      {!ethPaper &&
        addedScanners.map((s) => (
          <span key={s.id} className="chip chip-on" title="Added from the Library">
            {s.name}
            <button
              className="chip-x"
              onClick={() => removeAdded(s.id)}
              aria-label={`Remove ${s.name} from the chart`}
            >
              ×
            </button>
          </span>
        ))}
      {sources.some((s) => s.isLoading) && <span className="muted small">loading sources…</span>}
      {Object.entries(scriptErrors).map(([id, msg]) => (
        <Pill key={id} tone="danger" title={msg}>
          {availableScanners.find((s) => s.id === id)?.name ??
            addedScanners.find((s) => s.id === id)?.name ??
            id}
          : error
        </Pill>
      ))}
    </div>
  )
  const jumps = (
    <nav className="chart-jumps" aria-label="Chart sections">
      <a className="btn btn-sm" href="#chart-price">
        Price &amp; frames
      </a>
      <a className="btn btn-sm" href="#chart-order-flow" title="Measured crypto footprints: BTC, ETH, SOL">
        Order flow · Delta / CVD
      </a>
      <a
        className="btn btn-sm"
        href="#chart-venues"
        onClick={() => setComparisonOpen(true)}
        title="Measured crypto footprints: BTC, ETH, SOL"
      >
        Compare venues
      </a>
      <a className="btn btn-sm" href="#chart-values" onClick={() => setReadoutOpen(true)}>
        Scanner values
      </a>
    </nav>
  )

  const priceChart = (
    <div className="chart-main" style={{ position: 'relative' }}>
      {symbol && view === 'frames' ? (
        <ChartFrames
          key={symbol}
          onScriptRun={recordRun}
          marksByFrame={marksByFrame}
          onSignalCheck={recordSignalCheck}
          captureLedger={showAuthors}
          onAuthorLedger={recordLedger}
          symbol={symbol}
          tfs={frames}
          scripts={scripts}
          positionOverlay={positionLevels}
          scriptLifecycleByFrame={lifecycleByFrame}
          tickSize={market?.tickSize}
          onScriptError={(id, err) => setScriptErrors((e) => ({ ...e, [id]: err.message }))}
          onScriptReady={(id) =>
            setScriptErrors((e) => {
              if (!(id in e)) return e
              const n = { ...e }
              delete n[id]
              return n
            })
          }
        />
      ) : symbol ? (
        <VelaChart
          onSignalCheck={recordSignalCheck}
          captureLedger={showAuthors}
          onAuthorLedger={recordLedger}
          onScriptRun={(r) => recordRun(tf, r)}
          marks={marks}
          symbol={symbol}
          tf={tf}
          height="100%"
          tradeLines={tradeLines}
          onTradeLineMove={onTradeLineMove}
          onPriceMenu={onPriceMenu}
          scripts={scripts}
          positionOverlay={positionLevels}
          scriptLifecycle={lifecycleByFrame[tf]}
          tickSize={market?.tickSize}
          onScriptError={(id, err) => setScriptErrors((e) => ({ ...e, [id]: err.message }))}
          onScriptReady={(id) =>
            setScriptErrors((e) => {
              if (!(id in e)) return e
              const n = { ...e }
              delete n[id]
              return n
            })
          }
        />
      ) : (
        <div className="state muted">Pick a symbol to start.</div>
      )}
    </div>
  )
  const previewSwitch = (
    <button
      type="button"
      className="btn btn-xs"
      aria-label="Pine preview"
      aria-pressed={preview}
      onClick={() => setPreview((v) => !v)}
    >
      {preview ? 'Hide Pine preview' : 'Show Pine preview'}
    </button>
  )
  const execution = position && (
    <strong className="desk-entry">
      Paper #{position.id} · {position.side} {fmtRecordedPrice(position.qtyOpen)} open · Entry $
      {fmtRecordedPrice(position.entryPrice)} · SL ${fmtRecordedPrice(position.sl)}
    </strong>
  )
  if (desk) {
    const count = marks.filter((m) => m.group === 'bot-fills').length
    const failed =
      addedIds.some((id) => !!scriptErrors[id]) ||
      sources.some((q) => q.isError || (q.isSuccess && !q.data?.patched))
    const unavailable = addedIds.length > 0 && !scanners.isLoading && !selectedIds.length
    const missingLedger = closedTrades.isError || openTrades.isError
    return (
      <div className="desk-vela">
        {priceChart}
        <div className="desk-chart-key">
          {studies}
          {!!previewIds.length && previewSwitch}
          {addedIds.length ? (
            <>
              {execution}
              {preview && (
                <span className="eth-warning">
                  {failed || unavailable
                    ? 'Pine preview unavailable'
                    : scripts.length
                      ? 'Script prices are simulated'
                      : 'Loading script…'}
                </span>
              )}
              <span className={signals.isError ? 'eth-warning' : ''}>
                {signals.isError ? 'Decisions unavailable' : 'Decisions on source bars'}
              </span>
              <span className={missingLedger ? 'eth-warning' : ''}>
                {missingLedger
                  ? 'Fill history unavailable'
                  : openTrades.isLoading || closedTrades.isLoading
                    ? 'Checking journal…'
                    : count +
                      (count === 1 ? ' recorded fill' : ' recorded fills') +
                      ' · execution time' +
                      (journalComplete ? '' : ' · partial history')}
              </span>
            </>
          ) : (
            <span>
              {studyIds.length && preview
                ? 'Chart studies only · simulated prices'
                : 'Select a scanner for its signals, Paper fills and open trade levels.'}
            </span>
          )}
        </div>
      </div>
    )
  }
  return (
    <div className="page page-chart">
      {/* Embedded in a workspace, that page owns the title: one h1, and only the section jumps remain here. */}
      {fixedSymbol ? (
        !ethPaper && <div className="ph-actions">{jumps}</div>
      ) : (
        <PageHeader
          title="Chart"
          subtitle="Price, the bot's decisions and the scripts behind them. Indicator plots are a live preview; the marks and the decision feed come from the bot journal."
          actions={jumps}
        />
      )}
      {heldScanner && !heldScanner.enabled && (
        <Callout tone="info" title="Read-only script">
          Selected scanner {heldScanner.name} is drawn read-only because it is disabled for new entries.
        </Callout>
      )}
      {!ethPaper && inputs}
      <div className="chart-controls panel chart-section" id="chart-price">
        {!ethPaper && overlays}
        <Toolbar
          end={
            <>
              {market && <ChartQuote market={market} />}
              <span className="muted small">
                {scripts.length} script{scripts.length === 1 ? '' : 's'} on chart
                {Object.keys(scriptErrors).length ? (
                  <span className="loss"> · {Object.keys(scriptErrors).length} error(s)</span>
                ) : null}
              </span>
            </>
          }
        >
          {!ethPaper && (
            <label className="field-inline">
              <span className="chips-label">Symbol</span>
              <select
                className="select"
                value={symbol}
                disabled={!!fixedSymbol}
                onChange={(e) => {
                  setSymbol(e.target.value)
                  setPositionId(null)
                  setFocusedScannerId(null)
                }}
                aria-label="Symbol"
              >
                {!symbolOptions.includes(symbol) && <option value={symbol}>{symbol}</option>}
                {symbolOptions.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
          )}
          <span className="seg" role="group" aria-label="View">
            <button
              className={`btn btn-xs ${view === 'single' ? 'btn-on' : ''}`}
              onClick={() => setView('single')}
              aria-pressed={view === 'single'}
            >
              Single
            </button>
            <button
              className={`btn btn-xs ${view === 'frames' ? 'btn-on' : ''}`}
              onClick={() => setView('frames')}
              aria-pressed={view === 'frames'}
              title="The same market on several timeframes, every frame drawing the selected scripts"
            >
              Frames
            </button>
          </span>
          {view === 'single' ? (
            <label className="field-inline">
              <span className="chips-label">Timeframe</span>
              <select
                className="select"
                value={tf}
                onChange={(e) => {
                  if (fixedSymbol) {
                    setPositionId(null)
                    setFocusedScannerId(null)
                  }
                  setTf(e.target.value)
                }}
                aria-label="Timeframe"
              >
                {(ethPaper ? ETH_SCALPING_FRAMES : DELTA_TIMEFRAMES).map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <FramePicker value={frames} onChange={setFrames} />
          )}
          {symbolPositions.length > 0 && (
            <label className="field-inline">
              <span className="chips-label">Open position</span>
              <select
                className="select"
                aria-label="Open position"
                value={position?.tf === tf ? position.id : ''}
                onChange={(e) => {
                  const chosen = symbolPositions.find((p) => p.id === Number(e.target.value))
                  if (!chosen) return
                  setPositionId(chosen.id)
                  setTf(chosen.tf, chosen.scannerId)
                  if (view === 'frames' && !frames.includes(chosen.tf)) setFrames([...frames, chosen.tf])
                }}
              >
                <option value="" disabled>
                  Choose position and its timeframe
                </option>
                {symbolPositions.map((p) => (
                  <option key={p.id} value={p.id}>
                    #{p.id} · {p.side} · {p.tf} · {p.scannerName}
                  </option>
                ))}
              </select>
            </label>
          )}
          {position && (
            <label className="field-inline" title="Draw this position's entry, stop and targets on the chart">
              <input
                type="checkbox"
                checked={showPosition}
                onChange={(e) => setShowPosition(e.target.checked)}
              />
              <span className="chips-label">
                {ethPaper ? (
                  'Show levels'
                ) : (
                  <>
                    Position #{position.id} · {position.side} · {position.tf} · {position.scannerName}
                  </>
                )}
                {!ethPaper && peakR != null && (
                  <span className="muted small">
                    {' '}
                    · legacy peak (mixed basis) {peakR >= 0 ? '+' : ''}
                    {peakR.toFixed(2)}R
                  </span>
                )}
                {entrySignal?.mlProb != null && (
                  <span
                    className="muted small"
                    title="Recorded model probability when the entry was evaluated; this is not a current price forecast."
                  >
                    {' '}
                    · model {(entrySignal.mlProb * 100).toFixed(0)}%
                  </span>
                )}
              </span>
            </label>
          )}
        </Toolbar>

        {!ethPaper && (quickPositions?.length ?? 0) > 0 && (
          <div className="chart-row">
            <span className="chips-label">Open positions</span>
            {quickPositions?.map((p) => (
              <button
                key={p.id}
                className={`btn btn-xs ${position?.id === p.id ? 'btn-on' : ''}`}
                aria-pressed={position?.id === p.id}
                onClick={() => {
                  setSymbol(p.symbol)
                  setPositionId(p.id)
                  setTf(p.tf, p.scannerId)
                  if (view === 'frames' && !frames.includes(p.tf)) setFrames([...frames, p.tf])
                  setShowPosition(true)
                }}
              >
                #{p.id} {p.symbol} · {p.tf} · {p.side}
              </button>
            ))}
          </div>
        )}

        {!ethPaper && selector}
        {ethPaper && (
          <details className="eth-chart-settings">
            <summary>Indicators &amp; script versions · {scripts.length} active</summary>
            {overlays}
            {selector}
            {inputs}
          </details>
        )}
      </div>

      {!ethPaper && layers}
      {!ethPaper && positionBadge}
      {ethPaper ? (
        <div className="eth-chart-key small">
          {!!previewIds.length && previewSwitch}
          {execution}
          <span className="muted">
            {preview && previewIds.length ? 'Script prices are simulated · ' : ''}Paper fills from the journal
          </span>
          <a href="#eth-chart-layers">Trade layers ↓</a>
          {!!Object.keys(scriptErrors).length && <span className="loss">Check script errors</span>}
        </div>
      ) : (
        <p className="muted small">
          Scanner plots are a browser preview of the Pine script in this tab. Marks, fills and position lines
          come from the bot journal.
        </p>
      )}
      <div className={`chart-layout ${view === 'frames' ? 'chart-layout-frames' : ''}`}>
        {priceChart}
        <Section
          variant="panel"
          title={`Bot decisions · ${symbol || '–'} · ${allSignalFrames || view === 'frames' ? 'all frames' : tf}`}
          actions={
            <span>
              <label className="small">
                <input
                  type="checkbox"
                  checked={signalHistory}
                  onChange={(e) => setSignalHistory(e.target.checked)}
                />{' '}
                Include older records
              </label>{' '}
              <label className="small">
                <input
                  type="checkbox"
                  checked={allSignalFrames}
                  onChange={(e) => setAllSignalFrames(e.target.checked)}
                />{' '}
                All timeframes in decision list
              </label>
            </span>
          }
          className="chart-side"
          pad={false}
        >
          {comparisonActive ? (
            <p className="small muted">
              This is a shadow research cohort. Its captured reader decisions are listed in the closed-bar
              checks below; unrelated paper signals are excluded.
            </p>
          ) : (
            <QueryState
              {...signals}
              data={signals.data}
              empty="No decisions for the selected scanners."
              hint="Select an overlay scanner or an open position. Decisions are limited to 100 per selected scanner."
              skeleton="cards"
              skeletonRows={4}
              onRetry={() => signals.refetch()}
            >
              {(d) => <AlertsFeed signals={d} limit={100} title="Recorded bot decisions" showActions />}
            </QueryState>
          )}
        </Section>
      </div>
      {ethPaper && (
        <div className="stack" id="eth-chart-layers">
          {positionBadge}
          {layers}
          {jumps}
        </div>
      )}
      {showAuthors && !comparisonActive && (
        <TradeComparisonPanel
          rows={tradeRows}
          ledgers={shownLedgers}
          selectedCount={scripts.filter((s) => !s.cohort).length}
          loading={closedTrades.isLoading}
          error={closedTrades.error?.message}
          lifecycles={lifecycleViews}
        />
      )}
      {standaloneLifecycles.length > 0 && (
        <Section title="Script lifecycle · read-only" variant="panel">
          {standaloneLifecycles.map((v) => (
            <details key={v.id + v.tf} className="chart-ledger" open>
              <summary>
                <strong>
                  {v.title} · {v.tf}
                </strong>
              </summary>
              <ScriptLifecycleTable view={v} />
            </details>
          ))}
        </Section>
      )}
      {!ethPaper && (
        <Section title="Shadow reader comparison">
          <label className="chart-comparison-picker">
            <span>Captured reader / cohort</span>
            <select
              className="select"
              aria-label="Shadow comparison cohort"
              value={comparisonId}
              onChange={(e) => {
                const p = new URLSearchParams(params)
                if (e.target.value) p.set('cohort', e.target.value)
                else p.delete('cohort')
                setParams(p, { replace: true })
                setView('single')
              }}
            >
              <option value="">No comparison selected</option>
              {comparisonId && !comparisonOptions.some((p) => p.id === comparisonId) && (
                <option value={comparisonId}>{comparisonId}</option>
              )}
              {comparisonOptions.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.role} · {p.label} · v{p.revision} · {p.signature}
                </option>
              ))}
            </select>
          </label>
          <p className="small muted">
            Select a recorded cohort for this market and timeframe. Its frozen reader, source and inputs are
            used; the check is dated to its last captured closed bar. Signals shown are that reader’s server
            decisions. This does not create trades or promotion evidence.
          </p>
          {comparisons.isError && <p className="loss">Comparison list unavailable.</p>}
          {comparisonId && view !== 'single' && (
            <p className="loss">Select Single view to inspect the comparison’s exact market and timeframe.</p>
          )}
          {comparisonId && sources.find((_, i) => selectedIds[i] === comparisonId)?.isError && (
            <p className="loss">
              Comparison source unavailable or changed; the base reader is not substituted.
            </p>
          )}
          {comparisonId &&
            sources.some(
              (s) => s.data?.cohort && (s.data.cohort.symbol !== symbol || s.data.cohort.tf !== tf),
            ) && (
              <p className="loss">
                Selected cohort belongs to another market or timeframe. Choose a matching cohort.
              </p>
            )}
        </Section>
      )}
      <SignalChecks
        observations={Object.values(signalChecks).filter(
          (o) =>
            o.symbol === symbol &&
            (view === 'frames' ? frames.includes(o.tf) : o.tf === tf) &&
            selectedIds.includes(o.scannerId) &&
            scripts.some(
              (s) => s.id === o.scannerId && s.sourceHash === o.sourceHash && s.readingHash === o.readingHash,
            ),
        )}
      />
      <ScriptReadout
        open={readoutOpen}
        onOpenChange={setReadoutOpen}
        selectedCount={selectedIds.length}
        runs={Object.entries(runs)
          .filter(
            ([key, r]) =>
              key.startsWith(`${symbol}:`) &&
              (view === 'frames' ? frames.includes(r.tf) : r.tf === tf) &&
              selectedIds.some((id) => r.id === `vn:${id}`),
          )
          .map(([, r]) => r)}
      />
      <OrderFlowPanel symbol={symbol} />
      <CryptoComparison
        symbol={symbol}
        tf={tf}
        scripts={scripts}
        open={comparisonOpen}
        onOpenChange={setComparisonOpen}
      />
    </div>
  )
}

function ChartQuote({ market }: { market: Market }) {
  const tick = useLiveTick(market.symbol, market.markPrice)
  return (
    <span className="chart-quote">
      <span className="mono strong">
        {tick.stale ? 'Last ' : ''}
        {fmtPrice(tick.price, market.tickSize)}
      </span>
      <span className={`mono ${pnlClass(market.change24hPct)}`}>{fmtPct(market.change24hPct, 1, true)}</span>
      <span className="muted small chart-desc">{market.description}</span>
    </span>
  )
}
