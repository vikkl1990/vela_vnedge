import type { LogLevel, LogScope, Side, SignalKind } from './common.ts'
import type { ScannerStats } from './scanner.ts'
import type { ScriptTrade } from '../../../../shared/willyLifecycle.ts'

/**
 * GET /api/chart/script-lifecycle. The script's own alert lifecycle replayed by the server on closed
 * bars. Read-only: these are script-reported levels and outcomes, never bot fills.
 */
export interface ScriptLifecycle {
  scannerId: string
  /** The native profile the server actually ran; null when the script has no validated adapter. */
  sourceScannerId: string | null
  symbol: string
  tf: string
  status: 'ok' | 'unsupported'
  reason: string | null
  /** Open time (ms) of the first and last closed bar replayed. */
  from: number | null
  through: number | null
  bars: number
  trades: ScriptTrade[]
  /** Which reading produced the result: the validated author adapter or the scanner's configured reading. */
  reader?: 'author' | 'configured'
  /** What the reader reported, in time order (the newest 300). Empty for a script that reported nothing. */
  signals?: ScriptSignal[]
}

/** One entry or exit the script reported on a closed bar. Never a bot fill. */
export interface ScriptSignal {
  kind: 'entry' | 'exit'
  side: 'long' | 'short' | null
  /** Open time (ms) of the reporting bar. */
  time: number
  price: number | null
  stop: number | null
  targets: number[]
  score: number | null
  label: string
  exitType: string | null
}

export type WillyBoardState = 'ready' | 'pending' | 'unsupported' | 'error'

/** The latest entry a script reported on the board's frame. `outcome` is set by the author reader only. */
export interface WillyBoardSignal {
  side: 'long' | 'short'
  time: number
  price: number | null
  stop: number | null
  targets: number[]
  score: number | null
  label: string
  outcome: string | null
}

export interface WillyBoardScript {
  publication: string
  name: string
  role: string
  /** The scanner the server replayed for this publication. */
  scannerId: string | null
  reader: 'author' | 'configured' | null
  state: WillyBoardState
  reason: string | null
  /** Open time (ms) of the last closed bar the result covers. */
  through: number | null
  bars: number
  /** Entry signals in the replayed window. */
  entries: number
  latest: WillyBoardSignal | null
}

/**
 * GET /api/chart/willy-board. One row per Willy publication with whatever replay the server has cached;
 * it answers at once and replays missing or stale rows in the background.
 */
export interface WillyBoard {
  symbol: string
  tf: string
  at: number
  queue: { running: boolean; waiting: number }
  scripts: WillyBoardScript[]
}

// ---------- Signals, positions, trades ----------

export interface Signal {
  feeBudget?: import('../../../../shared/signalFees.ts').FeeBudget | null
  /** True when price/SL/TP came from the resulting position because the script sent none. */
  derived?: boolean
  id: number
  at: number
  barTime: number
  scannerId: string
  scannerName: string
  symbol: string
  tf: string
  kind: SignalKind
  side: Side | null
  price: number
  sl: number | null
  tp: (number | null)[]
  score: number | null
  label: string
  message: string
  /** Plain-English description of the signal. */
  summary?: string
  mlProb?: number | null
  source: string
  levelsSource: string
  action: string
  positionId: number | null
}

export interface Protection {
  floorAtR: number
  floorKeepR: number
  trailAfterR: number
  keepPct: number
  trailAtrMult: number
  trailDistanceR: number
  trailGiveBackPct: number
  trailSteps: [number, number][]
  trailStall: { minutes: number; factor: number } | null
  peakR: number
}
export interface PaperExecution {
  version: number
  marketQty: number
  desiredStop: number | null
  ackAt: number | null
  pending: {
    status: string
    reason: string
    last_error: string | null
    trigger_at: number
    ready_at: number
    qty: number
    filled_qty: number
  } | null
}
export interface Position {
  scalperUntil?: number
  fleetSource?: import('../paperFleet.ts').FleetSource | null
  entrySizeScale?: number | null
  execution?: PaperExecution
  protection?: Protection | null
  funding?: number
  grossTradingPnl?: number
  id: number
  scannerId: string
  scannerName: string
  symbol: string
  tf: string
  side: Side
  qty: number
  qtyOpen: number
  contractValue: number
  marginLeverage?: number
  /** The market's maintenance margin the liquidation was modelled on (percent); null before decision 94. */
  maintenanceMarginPct?: number | null
  leverage?: number
  liqPrice?: number | null
  notional?: number
  notionalEntry?: number
  margin?: number | null
  entryPrice: number
  entryAt: number
  sl: number | null
  slOriginal: number | null
  tp: (number | null)[]
  tpHit: boolean[]
  /** Contracts allocated to each target. A zero leg never fills; the split is configurable. */
  legs?: number[]
  /** Best favourable excursion so far, in R; the trail arms once it passes paper.trailAfterR. */
  peakR?: number | null
  breakEven: boolean
  markPrice: number
  unrealizedPnl: number
  realizedPnl: number
  fees: number
  riskAmount: number
  rMultiple: number | null
  /** Delta's own mark price (what an exchange liquidates against), when known. */
  exchangeMark?: number | null
}

export interface Fill {
  at: number
  price: number
  qty: number
  reason: string
}

export type ExitReason =
  'tp3' | 'sl' | 'be' | 'trail' | 'script_exit' | 'reversal' | 'manual' | 'tp_partial' | string

export interface Trade {
  accountingPending?: boolean
  funding?: number
  grossTradingPnl?: number
  id: number
  positionId: number
  /** Fingerprint of the settings that produced the trade (decision 90). */
  configFp?: string | null
  scannerId: string
  scannerName: string
  symbol: string
  tf: string
  side: Side
  qty: number
  entryPrice: number
  exitPrice: number
  entryAt: number
  exitAt: number
  pnl: number
  pnlPct: number
  fees: number
  rMultiple: number | null
  exitReason: ExitReason
  fills: Fill[]
}

export interface Order {
  accountingState?: string | null
  confirmedQty?: number | null
  expectedQty?: number | null
  pnl?: number | null
  /** Where the fill price came from: 'exchange' (restated from the exchange's fill), 'quote' (crossed the live spread), 'slippage' (modelled), or null. */
  priceSource?:
    | 'exchange'
    | 'quote'
    | 'depth'
    | 'slippage'
    | 'candle-model'
    | 'tape-limit-model'
    | 'limit-candle-model'
    | 'limit-tape-model'
    | 'limit-tick-depth-model'
    | null
  liquidity?: 'maker' | 'taker' | null
  id: number
  at: number
  positionId: number
  scannerId: string
  symbol: string
  side: 'buy' | 'sell'
  qty: number
  price: number
  fee: number
  reason: string
}

export interface Stats {
  equity: number
  initialEquity: number
  /** Net of closed trades: the same number the Trades page sums. */
  closedPnl: number
  closedFees: number
  /** Open positions: banked legs, fees and mark. equity = initial + closedPnl + openPnl. */
  openPnl: number
  openFees: number
  peakEquity: number
  drawdownPct: number
  openPositions: number
  trades: number
  wins: number
  losses: number
  winRatePct: number
  profitFactor: number
  maxDrawdownPct: number
  byScanner: Record<string, ScannerStats>
  bySymbol: Record<string, { trades: number; pnl: number }>
}

export interface EquityPoint {
  at: number
  equity: number
  realized: number
  unrealized: number
}

export interface BacktestResult {
  researchStatus?: 'current' | 'historical'
  at: number
  bars: number
  trades: Trade[]
  stats: Partial<ScannerStats> & Record<string, unknown>
  equity: { at: number; equity: number }[]
}

export interface LogEntry {
  at: number
  level: LogLevel
  scope: LogScope
  msg: string
  data?: unknown
}
