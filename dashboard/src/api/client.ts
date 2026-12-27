import { checkSession, currentSession } from './session'
import { requestTimeoutMs, timeoutMessage } from '../lib/connection'
import type { SignalTimeline, SelectionStudyView } from '../../../shared/signalFlow'
import type { SignalReceipt, FillComparison, ChartCohort } from '../../../shared/chartVerification'
import type { ScannerContractDetail, ScannerReadiness } from '../../../shared/scannerContracts'
import { fetchJournalCsv } from '../lib/journalExport'
import type { ContributionDetail, Contributions } from './contributions'
import type { DeltaConnectionStatus, DeltaEnvironment } from './deltaConnection'
import type { TelegramStatus, TelegramPairing } from './telegram'
import type { ExecutionPlansView } from './executionPlans'
import type { Footprint, OrderFlowView } from './orderFlow'
import type { PairAgentsView } from './pairAgents'
import type { TradeMonitorView, RetreatEvidenceView } from './tradeMonitor'
import type { TradeDiagnostics } from '../../../shared/tradeDiagnostics'
import type {
  AllocationAudit,
  Analytics,
  AuthStatus,
  BacktestResult,
  Candle,
  CandleQuery,
  Config,
  ConfigPatch,
  ContextView,
  DailyRow,
  DuplicateGroup,
  EquityPoint,
  ExecutionStatus,
  GatesView,
  Health,
  IncubatorPair,
  IncubatorView,
  Learning,
  LibraryDetail,
  LibraryList,
  LockStudyView,
  LogEntry,
  LogLevel,
  Market,
  MarketsToday,
  Me,
  MlScannerInsight,
  MlSnapshot,
  MlYardstick,
  OpsMetricRow,
  Order,
  OverlapCluster,
  PathLevels,
  PathPoint,
  Position,
  ProfileRow,
  RadarView,
  ReclaimTrialsView,
  RiskState,
  Role,
  RoleOption,
  RunHealthRow,
  Scanner,
  ScannerIndexEntry,
  ScannerOverlay,
  ScannerSource,
  ScannerUpdate,
  ScreenJob,
  ScreenQueueView,
  ScriptLifecycle,
  Session,
  ShareLink,
  Signal,
  SignalQuery,
  Stats,
  TapeAuditView,
  Ticker,
  TrackerView,
  Trade,
  TradePage,
  TradeQuery,
  WillyBoard,
} from './types'

export class ApiError extends Error {
  readonly status: number
  readonly body: unknown
  constructor(status: number, message: string, body?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.body = body
  }
}

const BASE = '/api'

function qs(params: object): string {
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params as Record<string, unknown>)) {
    if (v === undefined || v === null || v === '') continue
    sp.set(k, String(v))
  }
  const s = sp.toString()
  return s ? `?${s}` : ''
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const session = currentSession()
  let res: Response
  try {
    const timeout = AbortSignal.timeout(requestTimeoutMs(init?.method))
    res = await fetch(`${BASE}${path}`, {
      ...init,
      // A hung request must not hold a panel on old data for ever.
      signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
      // the session lives in an HttpOnly cookie; without this the API sees an anonymous caller
      credentials: 'include',
      headers: {
        Accept: 'application/json',
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers ?? {}),
      },
    })
  } catch (e) {
    // A caller's own cancellation is passed through for the query library to recognise.
    if ((e as Error).name === 'AbortError') throw e
    if ((e as Error).name === 'TimeoutError') throw new ApiError(0, timeoutMessage(init?.method))
    throw new ApiError(0, `Backend unreachable (${(e as Error).message})`)
  }
  checkSession(session, path, res.status)
  const text = await res.text()
  let body: unknown = null
  if (text) {
    try {
      body = JSON.parse(text)
    } catch {
      body = text
    }
  }
  if (!res.ok) {
    const msg =
      (body &&
      typeof body === 'object' &&
      'error' in body &&
      typeof (body as { error: unknown }).error === 'string'
        ? (body as { error: string }).error
        : null) ?? `${res.status} ${res.statusText}`
    throw new ApiError(res.status, msg, body)
  }
  return body as T
}

const get = <T>(path: string) => request<T>(path)
const post = <T>(path: string, body?: unknown) =>
  request<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) })
const put = <T>(path: string, body: unknown) =>
  request<T>(path, { method: 'PUT', body: JSON.stringify(body) })
const del = <T>(path: string) => request<T>(path, { method: 'DELETE' })

export const api = {
  signalTimeline: (id: number) => get<SignalTimeline>(`/signals/${id}/timeline`),
  selectionStudy: () => get<SelectionStudyView>('/signals/selection-study'),
  chartCohorts: (symbol: string, tf: string) =>
    get<Array<ChartCohort & { id: string; label: string; role: string }>>(
      `/chart/cohorts${qs({ symbol, tf })}`,
    ),
  scriptLifecycle: (scanner: string, symbol: string, tf: string, signal?: AbortSignal) =>
    request<ScriptLifecycle>(`/chart/script-lifecycle${qs({ scanner, symbol, tf })}`, { signal }),
  willyBoard: (symbol: string, tf: string) => get<WillyBoard>(`/chart/willy-board${qs({ symbol, tf })}`),
  chartWindow: (id: string, symbol: string, tf: string, barTime: number) =>
    get<{ bars: Candle[] } | null>(
      `/scanners/${encodeURIComponent(id)}/chart-window${qs({ symbol, tf, barTime })}`,
    ),
  chartReceipt: (id: string, symbol: string, tf: string) =>
    get<SignalReceipt | null>(`/scanners/${encodeURIComponent(id)}/chart-receipt${qs({ symbol, tf })}`),
  fillComparison: (id: number) => get<FillComparison>(`/positions/${id}/fill-comparison`),
  tradeMonitor: () => get<TradeMonitorView>('/trade-monitor'),
  tradeDiagnostics: (from: number, to: number) =>
    get<TradeDiagnostics>(`/trade-monitor/diagnostics${qs({ from, to })}`),
  retreatEvidence: (params: URLSearchParams) =>
    get<RetreatEvidenceView>('/trade-monitor/retreat-evidence?' + params.toString()),
  deltaConnection: () => get<DeltaConnectionStatus>('/connections/delta'),
  telegramConnection: () => get<TelegramStatus>('/connections/telegram'),
  saveTelegramConnection: (body: { botToken: string }) => put<TelegramStatus>('/connections/telegram', body),
  pairTelegram: () => post<TelegramPairing>('/connections/telegram/pair', {}),
  approveTelegram: (body: { pairId: string }) => post<TelegramStatus>('/connections/telegram/approve', body),
  testTelegram: () => post<TelegramStatus>('/connections/telegram/test', {}),
  telegramControls: (enabled: boolean) => put<TelegramStatus>('/connections/telegram/controls', { enabled }),
  removeTelegramConnection: () => del<TelegramStatus>('/connections/telegram'),
  saveDeltaConnection: (body: { environment: DeltaEnvironment; apiKey: string; apiSecret: string }) =>
    put<DeltaConnectionStatus>('/connections/delta', body),
  checkDeltaConnection: () => post<DeltaConnectionStatus>('/connections/delta/check', {}),
  removeDeltaConnection: () => del<DeltaConnectionStatus>('/connections/delta'),
  pineLibrary: (path: string, hash: string) =>
    request<{ path: string; sha256: string; source: string }>(`/pine-library${qs({ path, hash })}`),
  orderFlow: (symbol: string, tf: string) =>
    request<OrderFlowView>(`/order-flow${qs({ symbol, tf, limit: 120 })}`),
  footprints: (symbol: string, tf: string, range: { from?: number; to?: number; limit?: number }) =>
    request<Footprint[]>(`/footprints${qs({ symbol, tf, ...range })}`),
  signalActivity: () =>
    get<{
      at: number
      since: number
      entries: number
      candidates: number
      copyHeld: number
      held: Array<{ reason: string; n: number }>
      copyRecordedSince: number | null
      paperFilled: number
      shadowFilled: number
    }>('/signals/activity'),
  executionQuality: () => get<import('./types').ExecutionQuality>('/execution-quality'),
  paperFleet: () => get<import('./paperFleet').PaperFleet>('/paper/fleet'),
  // health / config
  clock: () => get<{ now: number }>('/clock'),
  health: () => get<Health>('/health'),
  config: () => get<Config>('/config'),
  configDefaults: () => get<Config>('/config/defaults'),
  updateConfig: (patch: ConfigPatch) => put<Config>('/config', patch),

  // markets & candles
  markets: () => get<Market[]>('/markets'),
  movers: () => get<import('./types').MoversResponse>('/markets/movers'),
  assetClasses: () => get<import('./types').AssetClassesResponse>('/markets/classes'),
  candles: (q: CandleQuery, signal?: AbortSignal) => request<Candle[]>(`/candles${qs(q)}`, { signal }),
  ticker: (symbol: string) => get<Ticker>(`/ticker${qs({ symbol })}`),

  // scanners
  // ---- authentication ----
  authStatus: () => get<AuthStatus>('/auth/status'),
  setup: (body: { username: string; password: string; displayName?: string }) =>
    post<{ user: Me }>('/auth/setup', body),
  login: (body: { username: string; password: string }) => post<{ user: Me }>('/auth/login', body),
  logout: () => post<{ ok: true }>('/auth/logout'),
  me: () => get<Session>('/auth/me'),
  changePassword: (body: { current: string; next: string }) => post<{ ok: true }>('/auth/password', body),
  updateProfile: (body: { displayName: string }) => post<{ user: Me }>('/auth/profile', body),
  // risk and exchange state
  risk: () => get<RiskState>('/risk'),
  marketsToday: () => get<MarketsToday>('/markets/today'),
  gates: () => get<GatesView>('/gates'),
  context: () => get<ContextView>('/context'),
  opsMetricsHistory: (hours = 24) =>
    get<{ hours: number; rows: OpsMetricRow[] }>(`/ops/metrics/history?hours=${hours}`),
  ops: () =>
    get<{
      alerts?: {
        channel?: string
        active?: string[]
        lastSent?: { at: number; delivered: boolean } | null
        relay?: {
          state: 'ready' | 'failed' | 'offline'
          lastSent?: { at: number; delivered: boolean } | null
        }
        configured?: boolean
        sent?: number
        lastAt?: number | null
        lastError?: string | null
        recent?: Array<{ at: number; text: string; delivered: boolean }>
      }
    }>('/ops'),
  refreshMarketsToday: () => post<MarketsToday>('/markets/today/refresh'),
  /** Manual halt: no new entries until resumed; optionally flatten the paper book. */
  riskKill: (reason: string, closeAll = false) => post<RiskState>('/risk/kill', { reason, closeAll }),
  riskDrawdownUnlock: () => post<RiskState>('/risk/drawdown-unlock'),
  riskResume: (manualOnly = false) => post<RiskState>(manualOnly ? '/risk/resume' : '/risk/reset'),
  executionReconcile: () => post<unknown>('/execution/reconcile'),
  executionCloseAll: () => post<unknown>('/execution/close-all', { confirm: true, actor: 'dashboard' }),
  execution: () => get<ExecutionStatus>('/execution'),

  // incubator
  incubator: () => get<IncubatorView>('/incubator'),
  radar: (hours: number) => get<RadarView>(`/radar?hours=${hours}`),
  pairAgents: () => get<PairAgentsView>('/incubator/agents'),
  tapeAudit: (days: number) => get<TapeAuditView>(`/tape-audit?days=${days}`),
  scannerDuplicates: () => get<DuplicateGroup[]>('/scanners/duplicates'),
  lockStudy: (days: number) => get<LockStudyView>(`/research/lock?days=${days}`),
  runHealth: (hours: number) => get<RunHealthRow[]>(`/scanners/run-health?hours=${hours}`),
  incubatorOverlap: (days: number) => get<OverlapCluster[]>(`/incubator/overlap?days=${days}`),
  incubatorDecide: (v: { id: number; action: 'approve' | 'reject' | 'demote'; note?: string }) =>
    post<IncubatorPair>(`/incubator/${v.id}/${v.action}`, v.note ? { note: v.note } : {}),
  incubatorEvaluate: () => post<{ report: unknown }>('/incubator/evaluate'),
  screenQueue: () => get<ScreenQueueView>('/incubator/screen'),
  screenNow: (body: { ids?: string[]; author?: string; family?: string; tf: string; markets?: string[] }) =>
    post<ScreenJob>('/incubator/screen', body),
  screenCancel: (id: string) => del<ScreenJob>(`/incubator/screen/${encodeURIComponent(id)}`),
  users: () => get<{ users: Me[]; roles: RoleOption[] }>('/users'),
  createUser: (body: { username: string; password: string; role: Role; displayName?: string }) =>
    post<{ user: Me }>('/users', body),
  updateUser: (
    id: number,
    body: Partial<{ role: Role; displayName: string; disabled: boolean; password: string }>,
  ) => post<{ user: Me }>(`/users/${id}`, body),
  deleteUser: (id: number) => del<{ ok: true }>(`/users/${id}`),
  revokeSessions: (id: number) => post<{ ok: true }>(`/users/${id}/sessions/revoke`),
  shareLinks: () => get<{ links: ShareLink[]; maxHours: number }>('/share'),
  createShareLink: (body: { label: string; hours: number }) =>
    post<{ link: ShareLink; url: string }>('/share', body),
  revokeShareLink: (id: number) => del<{ link: ShareLink }>(`/share/${id}`),

  scanners: () => get<Scanner[]>('/scanners'),
  scannerContributions: () => get<Contributions>('/scanners/contributions'),
  scannerReadiness: (refresh = false) =>
    get<ScannerReadiness>(`/scanners/readiness${refresh ? '?refresh=1' : ''}`),
  scannerContract: (id: string, planId?: string | null) =>
    get<ScannerContractDetail>(
      `/scanners/${encodeURIComponent(id)}/contract${planId ? `?plan=${encodeURIComponent(planId)}` : ''}`,
    ),
  scannerContribution: (id: string) =>
    get<ContributionDetail>(`/scanners/${encodeURIComponent(id)}/contribution`),
  /** id/name/status/category/enabled/hidden only — the full list carries per-scanner stats for ~2000 scripts. */
  scannerIndex: () => get<ScannerIndexEntry[]>('/scanners?view=lite'),
  updateScanner: (id: string, body: ScannerUpdate) =>
    post<Scanner>(`/scanners/${encodeURIComponent(id)}`, body),
  runScanner: (id: string) => post<{ queued: number }>(`/scanners/${encodeURIComponent(id)}/run`),
  releaseScanner: (id: string) => post<{ released: boolean }>(`/scanners/${encodeURIComponent(id)}/release`),
  profileScanner: (id: string, body: { market?: string; tfs?: string[] } = {}) =>
    post<{ rows: ProfileRow[] }>(`/scanners/${encodeURIComponent(id)}/profile`, body),
  scannerProfile: (id: string) => get<{ rows: ProfileRow[] }>(`/scanners/${encodeURIComponent(id)}/profile`),
  scannerSource: (id: string) => get<ScannerSource>(`/scanners/${encodeURIComponent(id)}/source`),
  // decision 153: the Library
  library: () => get<LibraryList>('/library'),
  libraryDetail: (id: string) => get<LibraryDetail>(`/library/${encodeURIComponent(id)}`),
  libraryFavorite: (b: { id: string; on: boolean }) => post<{ favorites: string[] }>('/library/favorites', b),
  scannerOverlay: (id: string, symbol: string, tf: string) =>
    get<ScannerOverlay>(`/scanners/${encodeURIComponent(id)}/overlay${qs({ symbol, tf })}`),

  // signals / positions / trades
  signals: (q: SignalQuery = {}) => get<Signal[]>(`/signals${qs(q)}`),
  positions: () => get<Position[]>('/positions'),
  deskEth: (signal: AbortSignal) =>
    request<import('../../../shared/paperDesks').EthDeskView & { servedAt: number }>('/paper/desks/eth', {
      signal,
    }),
  deskStudy: (signal: AbortSignal) =>
    request<import('../../../shared/paperDesks').DeskStudy[]>('/paper/desks/study', { signal }),
  platformBook: (
    q: { from: string; to: string; desk?: string; strategy?: string; limit?: number },
    signal: AbortSignal,
  ) =>
    request<import('../../../shared/platformBook').PlatformBook>(`/paper/platform/book${qs(q)}`, { signal }),
  deskTrend: (signal: AbortSignal) =>
    request<import('../../../shared/trend').TrendView>('/paper/desks/trend', { signal }),
  deskMeme: (signal: AbortSignal) =>
    request<import('../../../shared/meme').Desk>('/paper/desks/meme', { signal }),
  memeBars: (symbol: string, tf: string, signal: AbortSignal) =>
    request<{ bars: import('../../../shared/meme').Bar[] }>(
      '/paper/desks/meme/chart?' + new URLSearchParams({ symbol, tf }),
      { signal },
    ),
  memeControl: (action: 'pause' | 'resume' | 'close', id?: string) =>
    post<{ ok: true }>('/paper/desks/meme/control', { action, id }),
  solanaControl: (action: 'pause' | 'resume' | 'close', id?: string) =>
    post<{ ok: true }>('/paper/desks/solana/control', { action, id }),
  deskSolana: (signal: AbortSignal) =>
    request<import('../../../shared/paperDesks').SolanaView & { servedAt: number }>('/paper/desks/solana', {
      signal,
    }),
  ethCalibration: () =>
    get<import('../../../shared/ethCalibration').EthCalibration | null>('/paper/eth/calibration'),
  ethAgents: (tf: string, scanner: string | undefined, signal: AbortSignal) =>
    request<import('../../../shared/ethAgents').AgentBoard>(`/paper/eth/agents${qs({ tf, scanner })}`, {
      signal,
    }),
  positionsHealth: () => get<import('../../../shared/positionHealth').PositionsHealth>('/positions/health'),
  ethMarketFrames: () => get<import('./ethPaper').EthMarketFrames>('/paper/eth/market'),
  ethLifecycle: (tf: string, scanner: string | undefined, signal: AbortSignal) =>
    request<import('../../../shared/ethLifecycle').EthLifecycle>(
      `/paper/eth/lifecycle${qs({ tf, scanner })}`,
      { signal },
    ),
  ethSetupWatch: (signal: AbortSignal) =>
    request<import('../../../shared/ethSetupWatch').EthWatchSnapshot>('/paper/eth/setup-watch', { signal }),
  ethFrameTiming: (signal: AbortSignal) =>
    request<import('../../../shared/ethFrameTiming').EthFrameTiming>('/paper/eth/frame-timing', { signal }),
  ethLiveBoard: (tf: string, signal: AbortSignal) =>
    request<import('./ethPaper').EthLiveBoard>(`/paper/eth/live${qs({ tf })}`, { signal }),
  ethFamilies: (hours: number) =>
    get<import('../../../shared/ethFamilies').FamilyReport>(`/paper/eth/families?hours=${hours}`),
  ethSetups: () => get<import('../../../shared/ethSetups').SetupLedger>('/paper/eth/setups'),
  ethFunnel: (hours: number) =>
    get<import('../../../shared/ethFunnel').FunnelReport>(`/paper/eth/funnel?hours=${hours}`),
  ethScorecard: () => get<import('../../../shared/ethFamilies').ScoreReport>('/paper/eth/scorecard'),
  ethSelector: (days: number) =>
    get<import('../../../shared/ethSelector').EthSelectorReport>(`/paper/eth/selector?days=${days}`),
  ethReadings: () => get<import('../../../shared/ethReadings').EthReadings>('/paper/eth/readings'),
  ethDisplayDepth: () => get<import('./ethPaper').EthDisplayDepth>('/paper/eth/depth'),
  ethPaperAllocations: () =>
    get<{ rows: import('./ethPaper').EthPaperAllocation[] }>('/paper/eth/allocations'),
  ethPaperDecisions: (q: import('./ethPaper').EthPaperQuery & { outcome?: 'rejected' | 'trades' }) =>
    get<
      import('./ethPaper').EthReportPage<
        Signal & {
          selector?: import('../../../shared/ethSelector').SelectorNote
          context?: import('../lib/signalContext').SignalContext
        }
      >
    >(`/paper/eth/decisions${qs(q)}`),
  ethPaperGates: (q: import('./ethPaper').EthPaperQuery) =>
    get<import('./ethPaper').EthReportPage<import('./ethPaper').EthGateReceipt>>(`/paper/eth/gates${qs(q)}`),
  ethFeeSchedule: () => get<import('./ethPaper').EthFeeSchedule>('/paper/eth/fees'),
  ethPaperFills: (q: import('./ethPaper').EthPaperQuery) =>
    get<import('./ethPaper').EthReportPage<import('./ethPaper').EthPaperFill>>(`/paper/eth/fills${qs(q)}`),
  ethPaperPerformance: (q: import('./ethPaper').EthPaperQuery) =>
    get<TradeDiagnostics>(`/paper/eth/performance${qs(q)}`),
  ethScannerEntry: (scannerId: string, tf: string) =>
    get<{ paused: boolean }>(`/paper/eth/scanner-entry${qs({ scannerId, tf })}`),
  setEthScannerEntry: (scannerId: string, tf: string, paused: boolean) =>
    post<{ paused: boolean }>('/paper/eth/scanner-entry', { scannerId, tf, paused }),
  closePosition: (id: number, fraction?: number) =>
    post<Position>(`/positions/${id}/close`, fraction === undefined ? undefined : { fraction }),
  /** Decision 380: the desk's hand on a position's levels, a resting entry, and a new entry. */
  moveStop: (id: number, sl: number) => post<Position>(`/positions/${id}/levels`, { sl }),
  moveTarget: (id: number, index: number, price: number) =>
    post<Position>(`/positions/${id}/levels`, { target: { index, price } }),
  cancelEthOrder: (id: number) => post<{ cancelled: number }>(`/paper/eth/orders/${id}/cancel`),
  ethManualOrder: (order: { side: 'long' | 'short'; tf: string; sl: number; tp: number[] }) =>
    post<{ action: string; positionId: number | null }>('/paper/eth/manual-order', order),
  closeAll: () => post<{ requested: number; closed: number; pending: number }>('/paper/close-all'),
  trades: (q: TradeQuery = {}) => get<Trade[]>(`/trades${qs(q)}`),
  tradesPage: (q: TradeQuery = {}) => get<TradePage>(`/trades/page${qs(q)}`),
  journal: (q: import('./journal').JournalQuery) => get<import('./journal').JournalPage>(`/journal${qs(q)}`),
  journalDetail: (book: string, id: number) =>
    get<import('./journal').JournalDetail>(`/journal/${id}${qs({ book })}`),
  journalExport: fetchJournalCsv,
  positionPath: (id: number) => get<{ position: PathLevels; path: PathPoint[] }>(`/positions/${id}/path`),
  orders: (limit = 200) => get<Order[]>(`/orders${qs({ limit })}`),
  stats: () => get<Stats>('/stats'),
  equity: (scanner?: string, limit = 2000) => get<EquityPoint[]>(`/equity${qs({ scanner, limit })}`),
  resetPaper: () => post<unknown>('/paper/reset'),

  // backtest
  backtest: (scanner: string, symbol: string, tf: string) =>
    get<BacktestResult>(`/backtest${qs({ scanner, symbol, tf })}`),
  runBacktest: (scanner: string, symbol: string, tf: string) =>
    post<BacktestResult>('/backtest/run', { scanner, symbol, tf }),

  // logs
  logs: (limit = 200, level?: LogLevel) => get<LogEntry[]>(`/logs${qs({ limit, level })}`),
  autoTune: () =>
    post<{
      applied: boolean
      tuned: number
      disabled: number
      report: Array<{ id: string; name: string; before: string[]; after: string[]; disabled: boolean }>
    }>('/scanners/auto-tune'),
  executionPlans: () => get<ExecutionPlansView>('/execution-plans'),
  decisionTrace: () =>
    get<
      Array<{
        id: number
        at: number
        symbol: string
        tf: string
        scanner_id: string
        stage: string
        reason: string | null
        signal_id: number | null
        position_id: number | null
        snapshot: {
          risk?: number
          notional?: number
          entryFee?: number
          standardExitFeeAtEntry?: number
          offerConfigured?: boolean
          offerEligibility?: string
          breakEvenPrice?: number
          entryLiquidity?: string
        }
      }>
    >('/decision-trace'),
  scannerPipeline: () =>
    get<{
      at: number
      since: number
      entryDepth: {
        enabled: boolean
        requests: number
        checks: number
        blocked: number
        errors: number
        inFlight: number
        queued: number
      }
      quarantined: number
      unallocated: Array<{ id: string; name: string }>
      shadowDispatch: {
        evidenceTurns?: number
        fairTurns?: number
        pending: number
        inFlight: number
        offered: number
        replaced: number
        expired: number
        finished: number
        maxWaitMs: number
      }
      queue: { queued: number; queuedLive: number; queuedMirror: number; queuedShadow: number }
      cells: Array<{
        scannerId: string
        symbol: string
        tf: string
        lastRun: number | null
        error: string | null
        runs: number
        failures: number
        entries24h: number
        actions: Array<{ action: string; n: number }>
        latest: { at: number; action: string; label: string } | null
      }>
    }>('/scanner-pipeline'),
  fundingGuard: () =>
    get<{
      at: number
      executionSupported: boolean
      settings?: { enabled: boolean; leadMinutes: number; scalpMaxR: number; swingMaxR: number }
      positions: Array<{
        id: number
        book: string
        symbol: string
        tf: string
        side: string
        fresh: boolean
        cost: number | null
        costR: number | null
        limitR: number
        nextAt: number | null
        ratePct: number | null
        near: boolean
        trigger: boolean
        enabled: boolean
      }>
    }>('/funding-guard'),
  allocationAudit: () => get<AllocationAudit>('/analytics/allocations'),
  analytics: () => get<Analytics>('/analytics'),
  performance: (q: import('./types').PerformanceFilter) =>
    get<import('./types').PerformanceReport>(`/analytics/performance${qs(q)}`),
  dailyReport: (days = 30) => get<DailyRow[]>(`/reports/daily?days=${days}`),
  reclaimTrials: () => get<ReclaimTrialsView>('/reclaim-trials'),
  trackers: () => get<TrackerView[]>('/trackers'),
  policyHealth: () =>
    get<{
      at: number
      windowDays: number
      haltEvents: number
      boundExits: { failures: number }
      allocation: { widthMs: number; pending: number }
      books: Array<{
        book: string
        matching: number
        capacityCompatible?: number
        scopeCompatible?: number
        sizingCompatible?: number
        executionCompatible?: number
        burstCompatible?: number
        totalClosed?: number
        outsideWindow?: number
        exclusions?: Array<{ reason: string; label: string; trades: number }>
        changed: number
        legacy: number
        quarantined: number
        pending: number
        reservedMargin: number
        adoptedOpen: number
      }>
    }>('/policy-health'),
  learning: () => get<Learning>('/learning'),
  ml: () => get<MlSnapshot>('/ml'),
  mlTrain: () => post<MlSnapshot>('/ml/train'),
  mlYardstick: (days = 60) => get<MlYardstick>(`/ml/yardstick?days=${days}`),
  mlScanner: (id: string) => get<MlScannerInsight>(`/ml/scanner/${id}`),
}

export type Api = typeof api
