import { sourceReader, PRECISION_NATIVE } from '../scanners/sourceReaders.ts';
import { twoBarFailure } from './failedTradeExit.ts';
import {
  SETUP_LIFECYCLE,
  initSetupLifecycle,
  claimSetupExit,
  invalidatesSetup,
  type SetupExitEvent,
} from './setupLifecycle.ts';
import { nativeGeometryError } from '../scanners/plotLifecycle.ts';
import {
  BASKET_SCANNER,
  BASKET_MARKER,
  basketRefusal,
  basketLevels,
  basketSizing,
  basketStopRisk,
  sizeBasketEntry,
} from './basket.ts';
import { PartialExits, type TargetDelivery } from './partialExits.ts';
import {
  PartialMakerLedger,
  makerSlice,
  makerPrintKey,
  makerDepthEvidence,
  tickDepthMaker,
  type MakerProgress,
} from './partialMaker.ts';
import {
  reclaimRestoreRefusal,
  recoverReclaim,
  nextReclaimMinute,
  type ReclaimCheckpoint,
} from './reclaimRecovery.ts';
import { SymbolMap } from './symbolMap.ts';
import { priceTimeRefusal } from '../execution/observationTime.ts';
import { isExecutableTrade } from '../execution/tradeFreshness.ts';
import {
  quoteMakerCell,
  passiveMakerPrice,
  tradedVolume,
  makerTapeCell,
  feeAwareMakerCell,
  scopeFeeAwareMaker,
  freshMakerPrint,
} from './makerPricing.ts';
import { SOL_MAKER_FILTER_OFF, solMakerRiskSource } from '../scanners/solMakerExperiment.ts';
import { qualifiedEvidence, evidenceCoverage } from '../evidence/trades.ts';
import {
  PaperExitExecution,
  CAUSAL_EXIT_VERSION,
  CAUSAL_CANDLE_VERSION,
  type ExitBook,
} from './exitExecution.ts';
import { recordGatedSignal, type GateStage } from '../evidence/gatedSignals.ts';
import { transientTradingBlock } from '../delta/tradingStatus.ts';
import type { ExecutionPlanSnapshot } from './executionPlans.ts';
import { makeTradePolicy, saveTradePolicy, loadTradePolicy, type TradePolicy } from './tradePolicy.ts';
import { scannerExitPolicy } from './policy.ts';
import { applyFundingSettlement, closingFeeWaived, restingEntryStop } from './logic.ts';
import { recordFillBudget, fillBudget } from './decisionTrace.ts';
import { reviewEntry, recordEntryReview } from './entryRevalidation.ts';
import { feeBudget, recordFeeBudget, type FeeContext } from './feeBudget.ts';
import { depthBookKey } from './depthLiquidity.ts';
import { depthPlan } from './depthPlan.ts';
import {
  initEntryExecution,
  recordEntryExecution,
  recordEntryFillEvidence,
  entryFillAudit,
  type EntryFillEvidence,
  type EntryDepthSnapshot,
  type EntryAdmissionDepth,
  type LimitFillObservation,
} from './entryExecution.ts';
import { alignmentRule, alignmentRefusal } from './entryAlignment.ts';
import { createReclaim, advanceReclaim, type ReclaimState } from './reclaim.ts';
import { selectiveReclaimRule, trialRiskConfig, expansionRatio } from './selectiveEntry.ts';
import {
  ethFrameLane,
  ethWallet,
  isEthTerminalTp3,
  opposingEthOrder,
  oppositeTicketRefusal,
} from './ethPortfolio.ts';
import { confirmed, released, type Evaluation, type Subject } from '../research/ethAgentPolicy.ts';
import { spentEthEntry } from './ethEntryIdentity.ts';
import { protectEntry, scannerEntryConfig } from './entryProtection.ts';
import { initReclaimAudit, recordReclaimEvent } from './reclaimAudit.ts';
import type { Bar } from '../data/candleStore.ts';
import { withProductFees, type ProductFees } from './productFees.ts';
import { offerStatus, commissionRatePct, type EntryExecution } from './costs.ts';
import { EventEmitter } from 'node:events';
import type { Db } from '../db.ts';
import {
  paperOnlyCell,
  ethScannerPaperFor,
  scopeEthScannerPaper,
  isEthScalpCell,
  ETH_SCANNER_PAPER_FRAMES,
  TF_SECONDS,
  type AppConfig,
  type ExitMode,
  type ExitOverride,
  type PaperConfig,
} from '../config.ts';
import type { Side, ExitType, ScanEvent } from '../scanners/extractor.ts';
import { logger } from '../log.ts';
import { configFingerprint, sourceHash } from './fingerprint.ts';
import {
  feeFor,
  slip,
  roundTick,
  giveBackPct,
  type Position,
  type Fill,
  type PriceBar,
  type LevelResult,
  applyLiveBar,
  openR,
  reversalAllowed,
  applyScriptExit,
  applyTrade,
  applyMark,
  applyFunding,
  checkRiskVsFees,
  trendExit,
  computeStats,
  fillExit,
  openPosition,
  resolveLevels,
  sizeContracts,
  recordLeverage,
  unrealized,
  notionalOf,
  rMultiple,
  type TradeStats,
  exitConfigFor,
  earlyStallExit,
  earlyCutExit,
  staleExit,
  splitLegs,
  liquidationPrice,
  pnlOf,
  modelTrail,
  trailStop,
  stopMarketReference,
  stopReason,
} from './logic.ts';
import type { StructureLevel } from './luxExits.ts';
import { classOf, matchesClass } from '../markets/classes.ts';

const log = logger.scoped('paper');

/** Pricing provenance belongs to one fill, never to an engine-wide pending context. */
interface FillContext extends EntryFillEvidence {
  ref?: number;
  source?:
    | 'quote'
    | 'depth'
    | 'slippage'
    | 'exchange'
    | 'candle-model'
    | 'tape-limit-model'
    | 'limit-candle-model'
    | 'limit-tape-model'
    | 'limit-tick-depth-model';
}

export interface MarketInfo {
  contractValue: number;
  tickSize: number;
  maintenanceMarginPct?: number;
  maxLeverage?: number;
  productFees?: ProductFees;
}
export type EntryContext = {
  entryOrigin?: 'own' | 'copy';
  policy?: TradePolicy;
  executionPlan?: ExecutionPlanSnapshot;
  scannerId: string;
  scannerName: string;
  symbol: string;
  tf: string;
  market: MarketInfo;
  signalBar?: Pick<Bar, 'time' | 'high' | 'low' | 'close'>;
  atr?: number;
  refPrice: number;
  at: number;
  signalId: number | null;
  exitMode: ExitMode;
  features?: Record<string, number>;
  mlProb?: number | null;
  scoreOverride?: number;
  sizeScale?: number;
};
type ReclaimTrial = NonNullable<PaperConfig['reclaimTrials']>[number];
type PlannedReclaim = { price: number; expiresAt: number; ruleKey: string };

const entryObservation = (event: ScanEvent, ctx: EntryContext): NonNullable<PendingEntry['observation']> => ({
  event: structuredClone(event),
  context: { signalBar: ctx.signalBar, atr: ctx.atr, refPrice: ctx.refPrice, at: ctx.at },
});

export interface EntryDecision {
  action: 'opened' | 'ignored' | 'rejected' | 'reversed' | 'pending';
  reason?: string;
  position?: Position;
  closed?: Position;
  /** Tape mode: the position id reserved for an entry that fills at the next print after the latency window. */
  pendingId?: number;
}

/** Entry request passed to the portfolio risk layer (phase 3) before sizing. */
export interface RiskEntryRequest {
  scannerId: string;
  symbol: string;
  tf: string;
  side: Side;
  price: number;
  sl: number;
  atr?: number;
  at: number;
  /** Frozen ETH scanner policy requests skipping these two entry filters. */
  skipAtrAndChop?: true;
  /** A reversal: the open position this entry replaces; it does not count against caps or exposure (decision 77). */
  replacing?: number;
}
/** Portfolio risk layer hook (implemented by risk/manager.ts; optional so the engine and tests work without it). */
export interface RiskGate {
  /** Restore in-memory gate state if a synchronous account decision rolls back. */
  checkpoint?: () => () => void;
  leverageMult?: () => number;
  /** Veto (`reject`) or scale (`leverageMult` ≤ 1 from drawdown scaling) an entry before sizing. */
  gate(req: RiskEntryRequest): { reject?: string; leverageMult: number };
  /** Correlation / exposure cap once the candidate's notional is known; returns a rejection reason or null. */
  exposureCheck(req: {
    symbol: string;
    side: Side;
    tf: string;
    notional: number;
    replacing?: number;
  }): string | null;
}

/** A pending entry is abandoned this long after its latency window closes. */
export const PENDING_EXPIRY_MS = 60_000;

function intactNativeLevels(
  side: Side,
  price: number,
  stop: number | undefined,
  targets: number[],
  tick: number,
  resolved: LevelResult,
  requireTargets = true,
): boolean {
  const dir = side === 'long' ? 1 : -1;
  return (
    stop !== undefined &&
    dir * (price - stop) > 0 &&
    resolved.sl === roundTick(stop, tick) &&
    (!requireTargets || targets.length > 0) &&
    targets.length === resolved.tp.length &&
    targets.every((target, i) => dir * (target - price) > 0 && roundTick(target, tick) === resolved.tp[i])
  );
}

/** Decision 190: a candle or print received this long after its event can no longer fill a resting limit (a candle's event is its minute's start). */
export const LIMIT_LATE_MS = 3 * 60_000;
/** Candles mode: a due entry with no price update since the window closed fills at the mark after this long (the order is on the book; a quiet tape is not a reason not to fill). */
export const QUIET_FILL_MS = 1000;

/** Tape-mode entry waiting for its first print after signal time + latency. */
export interface PendingEntry {
  /** A failed depth observation cannot be reused as a fill after the book recovers. */
  depthObservedFrom?: number;
  /** A replacement also needs depth after the old position actually closed. */
  replacementClosedAt?: number;
  makerPartial?: MakerProgress;
  makerArrival?: { at: number; depth: NonNullable<EntryFillEvidence['admissionDepth']> };
  /** Fresh observations only after recovery; not persisted as an inferred exchange fill. */
  makerObservedFrom?: number;
  observation?: { event: ScanEvent; context: Pick<EntryContext, 'signalBar' | 'atr' | 'refPrice' | 'at'> };
  policy?: TradePolicy;
  reservation?: { qty: number; notional: number; margin: number; riskAmount: number };
  executionPlan?: ExecutionPlanSnapshot;
  id: number;
  scannerId: string;
  scannerName: string;
  symbol: string;
  tf: string;
  side: Side;
  signalPrice: number;
  levels: LevelResult;
  market: MarketInfo;
  at: number;
  dueAt: number;
  signalId: number | null;
  features?: Record<string, number>;
  mlProb: number | null;
  score?: number;
  leverageMult: number;
  sizeScale?: number;
  /** Decision 185: a resting maker limit — its price, when it lapses, and what the levels are resolved from at the fill. */
  limit?: {
    price: number;
    expiresAt: number;
    atr: number;
    sl?: number;
    tp?: number[];
    bars: number;
    quoteAnchor?: number;
    /** Decision 366: an ETH Paper post-only entry. Filled whole from a fresh public print through its price. */
    ethPaper?: true;
    feeAware?: true;
  };
  /** Decision 186: a reversal's held position, closed only when this entry fills (a cancelled reversal keeps it). */
  replacingId?: number;
  /** Native author close already requested; never turn this wait into another exit. */
  awaitingNativeClose?: boolean;
  continuationExpiresAt?: number;
  reclaim?: {
    state: ReclaimState;
    event: ScanEvent;
    context: EntryContext;
    ruleKey: string;
    checkpoint?: ReclaimCheckpoint;
    recovery?: { startedAt: number };
  };
  reclaimRuleKey?: string;
}

/**
 * Live paper-trading account. Persists positions/orders/equity to SQLite and emits
 * `position` ({type, position}), `trade` (closed position), `order` (fill) and `stats`.
 */
export class PaperEngine extends EventEmitter {
  /**
   * `simulated` keeps fills inside this book. `mirrored` means an exchange executor is
   * attached and will copy fills out; wick handling then stays on the candle path.
   * The executor sets this together with `executionIntent`.
   */
  fillMode: 'simulated' | 'mirrored' = 'simulated';
  /** Synchronous durable execution sink, called inside the fill transaction. */
  executionIntent?: (orderId: number, order: ReturnType<typeof orderOf>) => void;
  /** Wired only in production-feed paper mode; old bound policies retain their execution model. */
  causalExits = false;
  exitQuantity?: (p: Position, market: MarketInfo) => number;
  readonly exitExecution: PaperExitExecution;
  readonly partialExits: PartialExits;
  readonly partialMaker: PartialMakerLedger;
  private settlingExit = false;
  private decisionActive = false;
  private now: () => number;
  private logInfo(message: string) {
    this.db.afterCommit(() => log.info(message));
  }
  override emit(event: string | symbol, ...args: any[]): boolean {
    if (this.db?.inTransaction) {
      this.db.afterCommit(() => {
        super.emit(event, ...args);
      });
      return this.listenerCount(event) > 0;
    }
    return super.emit(event, ...args);
  }

  /** The signal outcome, paper mutations and inbox completion share one commit.
   * Keep original position identities on rollback; callers may still hold those objects. */
  commitDecision<T>(fn: () => T, exitPosition?: Position): T {
    return this.commitWithCheckpoint(fn, exitPosition);
  }

  private commitWithCheckpoint<T>(fn: () => T, exitPosition?: Position, fill?: PendingEntry): T {
    if (this.db.inTransaction || this.decisionActive)
      throw new Error('account decision must own its transaction');
    // Preserve map membership and iteration order for rollback. Only isolated shadow
    // fills have a bounded write set. Risk trips and execution hooks can affect other cells.
    const touched = new Set<number>();
    const scoped =
      fill && this.book === 2 && !this.risk && !this.executionIntent && this.fillMode === 'simulated';
    if (scoped) {
      touched.add(fill.id);
      if (fill.replacingId !== undefined) touched.add(fill.replacingId);
      if (fill.executionPlan?.basket) {
        const parent = this.findOpen(fill.scannerId, fill.symbol, fill.tf);
        if (parent) touched.add(parent.id);
      }
    }
    const snapshot = <V>(id: number, ref: V) => ({
      id,
      ref,
      saved: !scoped || touched.has(id) ? structuredClone(ref) : undefined,
    });
    const open = (exitPosition ? [[exitPosition.id, exitPosition] as const] : [...this.open]).map(
      ([id, ref]) => snapshot(id, ref),
    );
    const partial = exitPosition ? this.pending.get(exitPosition.id) : undefined;
    const pending = (
      exitPosition ? (partial ? [[partial.id, partial] as const] : []) : [...this.pending]
    ).map(([id, ref]) => snapshot(id, ref));
    const state = {
      peak: this.peak,
      maxDd: this.maxDd,
      recoveringEquity: this.recoveringEquity,
      lastEquityPoint: this.lastEquityPoint,
      lastEquityValue: this.lastEquityValue,
      fpSeen: new Set(this.fpSeen),
      lastPathAt: new Map(this.lastPathAt),
      peakSeen: new Map(this.peakSeen),
      priceSource: { ...this.priceSource },
    };
    const restoreRisk = this.risk?.checkpoint?.();
    this.decisionActive = true;
    try {
      return this.db.transaction(fn);
    } catch (e) {
      if (!exitPosition) {
        this.open.clear();
        this.pending.clear();
      } else this.pending.delete(exitPosition.id);
      for (const x of open) {
        if (x.saved) {
          for (const k of Object.keys(x.ref)) delete (x.ref as any)[k];
          Object.assign(x.ref, x.saved);
        }
        this.open.set(x.id, x.ref);
      }
      for (const x of pending) {
        if (x.saved) {
          for (const k of Object.keys(x.ref)) delete (x.ref as any)[k];
          Object.assign(x.ref, x.saved);
        }
        this.pending.set(x.id, x.ref);
      }
      const { priceSource, ...rest } = state;
      Object.assign(this, rest);
      Object.assign(this.priceSource, priceSource);
      this.closedCache = null;
      restoreRisk?.();
      throw e;
    } finally {
      this.decisionActive = false;
    }
  }
  /**
   * Which book this engine owns: 0 is the live paper account, 2 the incubator's shadow book.
   * Every row it writes carries this in `bt`, and every query it makes filters on it, so the books
   * never see each other's positions. (1 is the in-memory backtest and never reaches the table.)
   */
  readonly book: number;
  /** Ready, complete local history; null means the feed/history is still recovering. */
  reclaimHistory?: (symbol: string, from: number, to: number) => Bar[] | null;
  /** Live exchange status veto, also rechecked when a pending order fills. */
  fundingEntryBlock?: (
    symbol: string,
    side: Side,
    tf: string,
    notional: number,
    risk: number,
    at: number,
  ) => string | null;
  entryBlock?: (symbol: string, at: number) => string | null;
  private readonly kvPrefix: string;
  private db: Db;
  private cfgRef: () => AppConfig;
  private open = new SymbolMap<Position>();
  private closedCache: Position[] | null = null;
  private marks = new Map<string, number>();
  private markTimes = new Map<string, number>();
  private priceBars = new Map<string, PriceBar>();
  // A restored position has a cost basis but no current price until feed recovery.
  private recoveringEquity = false;
  private lastEquityPoint = 0;
  private lastEquityValue = NaN;
  /** Highest equity since the last reset and the deepest drawdown from it, persisted; the one source for every drawdown the UI shows. */
  private peak = 0;
  private maxDd = 0;
  // ---- phase 2: tape / mark / funding state ----
  /** Exchange mark price per symbol (from the `mark_price` channel); liquidation reference in tape mode. */
  private markPrices = new Map<string, { price: number; at: number }>();
  /** Wall-clock time of the last tape print per symbol (decides the 1m-candle fallback). */
  private lastTradeAt = new Map<string, number>();
  private lastTradeTime = new Map<string, number>();
  private pending = new SymbolMap<PendingEntry>();
  /** Portfolio risk layer; set by the composition root (app.ts). */
  risk: RiskGate | null = null;
  alignmentBars?: (symbol: string, tf: string) => import('../data/candleStore.ts').Bar[];
  private alignmentBlock(
    cell: {
      scannerId: string;
      symbol: string;
      tf: string;
      policy?: TradePolicy;
      executionPlan?: ExecutionPlanSnapshot;
    },
    side: Side,
    at: number,
  ): string | null {
    const rule = alignmentRule(
      cell.policy?.paper ?? cell.executionPlan?.paper ?? this.paper,
      solMakerRiskSource(cell.executionPlan?.sourceScannerId ?? cell.scannerId),
      cell.symbol,
      cell.tf,
    );
    return rule
      ? alignmentRefusal(rule, side, this.alignmentBars?.(cell.symbol, rule.contextTf) ?? [], at)
      : null;
  }
  /**
   * How entry prices were obtained since start. `slippage` means no fresh top-of-book was
   * available and the configured slippage model priced the fill; a high share of those means
   * the quote feed is not delivering and simulated fills are optimistic by about half a spread.
   */
  readonly priceSource = { quote: 0, slippage: 0, rejectedNoQuote: 0 };

  offerConfigFor?: (cfg: PaperConfig) => PaperConfig;
  marketFeesFor?: (symbol: string) => ProductFees | undefined;
  marketDepthPrice?: (
    symbol: string,
    side: Side,
    qty: number,
    notBefore?: number,
    consumed?: number,
  ) => { price?: number; reject?: string; depth?: EntryDepthSnapshot } | undefined;
  entryMarketQuantity?: (req: {
    scannerId: string;
    symbol: string;
    tf: string;
    qty: number;
    price: number;
    sl: number;
    at: number;
    market: MarketInfo;
    score?: number;
  }) => number;
  private executableEntryDepth(
    symbol: string,
    side: Side,
    qty: number,
    notBefore?: number,
    cell?: {
      scannerId: string;
      tf: string;
      price: number;
      sl: number;
      at: number;
      market: MarketInfo;
      score?: number;
      executionPlan?: ExecutionPlanSnapshot;
    },
  ) {
    if (this.book === 2 && cell && !cell.executionPlan && this.entryMarketQuantity)
      qty = this.entryMarketQuantity({ ...cell, symbol, qty });
    const quote = this.marketDepthPrice?.(symbol, side, qty, notBefore);
    if (this.book !== 0 || this.executionIntent || notBefore === undefined) return quote;
    if (
      symbol === 'ETHUSD' &&
      this.cfgRef().runtimeProfile === 'eth-scalping' &&
      this.cfgRef().execution.mode === 'paper' &&
      quote &&
      !quote.reject
    ) {
      if (
        !quote.depth ||
        ![quote.depth.receivedAt, quote.depth.exchangeAt].every(
          (t) => Number.isFinite(t) && t >= notBefore && t <= quote.depth!.evaluatedAt,
        )
      )
        return { reject: 'depth predates entry arrival' };
    }
    if (!quote?.depth) return quote;
    const d = quote.depth,
      key = depthBookKey(d),
      liquiditySide = side === 'long' ? 'short' : 'long';
    const used =
      this.db.get<{ consumed: number }>(
        'SELECT consumed FROM paper_exit_liquidity WHERE scope=? AND symbol=? AND side=? AND book_key=?',
        '0',
        symbol,
        liquiditySide,
        key,
      )?.consumed ?? 0;
    return used ? this.marketDepthPrice?.(symbol, side, qty, notBefore, used) : quote;
  }
  private consumeEntryDepth(pos: Position, context: FillContext) {
    if (this.book !== 0 || this.executionIntent || context.source !== 'depth' || !context.depth) return;
    const d = context.depth,
      side = pos.side === 'long' ? 'short' : 'long';
    this.db.run(
      'INSERT INTO paper_exit_liquidity(scope,symbol,side,book_key,consumed,at) VALUES(?,?,?,?,?,?) ON CONFLICT(scope,symbol,side,book_key) DO UPDATE SET consumed=consumed+excluded.consumed,at=excluded.at',
      '0',
      pos.symbol,
      side,
      depthBookKey(d),
      pos.qty,
      pos.entryAt,
    );
    this.db.run('DELETE FROM paper_exit_liquidity WHERE at<?', pos.entryAt - 86400000);
  }
  prepareEntryDepth?: (symbol: string) => Promise<void>;
  entryDepthGate?: (req: {
    symbol: string;
    qty: number;
    contractValue: number;
    maker?: boolean;
    at: number;
    price: number;
    sl: number;
    market: MarketInfo;
    scannerId: string;
    tf: string;
    score?: number;
    executionPlan?: ExecutionPlanSnapshot;
    fees: PaperConfig;
  }) => { reject?: string; crossingPct?: number; admissionDepth?: EntryAdmissionDepth };
  private depthRefusal(
    symbol: string,
    qty: number,
    cv: number,
    price: number,
    sl: number,
    cfg: PaperConfig,
    at: number,
    maker: boolean,
    cell: {
      scannerId: string;
      tf: string;
      market: MarketInfo;
      score?: number;
      executionPlan?: ExecutionPlanSnapshot;
      signalId?: number | null;
      id?: number;
    },
    evidence?: EntryFillEvidence,
  ): string | null {
    const d = this.entryDepthGate?.({
      symbol,
      qty,
      contractValue: cv,
      maker,
      at,
      price,
      sl,
      ...cell,
      fees: cfg,
    });
    if (d?.reject) {
      if (d.crossingPct !== undefined)
        recordFeeBudget(
          this.db,
          this.book,
          { ...cell, symbol, at },
          feeBudget(price, sl, cfg, symbol, d.crossingPct, { maker }, this.now(), 'depth-cost-refusal'),
        );
      return d.reject;
    }
    if (evidence && d?.admissionDepth) evidence.admissionDepth = d.admissionDepth;
    return d?.crossingPct !== undefined
      ? this.feeCheck(
          [price, sl, cfg, symbol, d.crossingPct, { maker }],
          { ...cell, symbol, at },
          'depth-admission',
          true,
        )
      : null;
  }

  private feeCheck(
    args: Parameters<typeof checkRiskVsFees>,
    context: FeeContext,
    phase: string,
    passed = false,
  ) {
    if (args[2].ethScannerPaper) return null;
    const refusal = checkRiskVsFees(...args);
    if (passed || refusal) {
      const [price, stop, cfg, symbol, crossing = 0, execution = {}] = args;
      recordFeeBudget(
        this.db,
        this.book,
        context,
        feeBudget(price, stop, cfg, symbol ?? context.symbol ?? '', crossing, execution, this.now(), phase),
      );
    }
    return refusal;
  }

  /** Keep an accepted paper order through a temporary data gap, without executing
   * its failed observation or extending its reservation, price or deadline. The
   * existing scheduler refreshes depth; only a later price event can try again. */
  private waitForEntryDepth(pe: PendingEntry, reason: string, at: number): boolean {
    if (
      this.cfgRef().execution.mode !== 'paper' ||
      ![0, 2].includes(this.book) ||
      this.executionIntent ||
      ![
        'fresh execution depth unavailable',
        'depth predates entry arrival',
        'observed entry depth already consumed',
        'risk market: fresh depth stale depth',
        'risk market: fresh depth missing depth',
        'risk market: fresh depth missing depth timestamp',
      ].includes(reason)
    )
      return false;
    pe.depthObservedFrom = Math.max(pe.depthObservedFrom ?? 0, at);
    this.pending.set(pe.id, pe);
    this.db.run(
      'UPDATE positions SET fills=json_set(fills,?,json(?)) WHERE id=?',
      pe.limit ? '$.limitEntry' : '$.pendingEntry',
      JSON.stringify(pe),
      pe.id,
    );
    if (pe.signalId)
      this.db.updateSignalAction(pe.signalId, `pending:waiting for fresh depth (${reason})`, pe.id);
    void this.prepareEntryDepth?.(pe.symbol);
    return true;
  }

  /**
   * Current ATR of a position's own timeframe (last closed bars), for the ATR trail. Without it the
   * trail falls back to a fixed R distance, which is not the rule the backtest measured.
   */
  atrFor?: (symbol: string, tf: string) => number | undefined;
  /** A scanner's own exit override, supplied by the app so the engine needs no config knowledge. */
  scannerExit?: (scannerId: string, entryAt?: number) => ExitOverride | undefined;
  /** Decision 190: the hash of a scanner's patched source, for the trade's fingerprint. */
  sourceHashFor?: (scannerId: string) => string | null | undefined;
  sourceCodeFor?: (scannerId: string) => string | undefined;
  // Optional only in the ETH execution process. An observation never grants a release.
  agentEntry?: (ctx: EntryContext, side: Side) => Evaluation | undefined;
  private agentScope() {
    const c = this.cfgRef();
    return (
      this.book === 0 &&
      !this.mirrored() &&
      this.causalExits &&
      c.runtimeProfile === 'eth-scalping' &&
      c.execution.mode === 'paper' &&
      c.execution.allowProduction === false &&
      c.symbols.length === 1 &&
      c.symbols[0] === 'ETHUSD'
    );
  }
  considerAgentExit(p: Position, first: Evaluation, next: Evaluation) {
    const policy = p.policy;
    if (
      !this.agentScope() ||
      !this.agentEntry ||
      !policy?.sourceHash ||
      policy.adoptedAt ||
      p.executionPlan ||
      p.bt ||
      p.symbol !== 'ETHUSD' ||
      p.status !== 'open' ||
      p.qtyOpen !== p.qty ||
      !this.causal(p) ||
      this.open.get(p.id) !== p ||
      this.pending.has(p.id) ||
      this.exitExecution.active(p.id) ||
      !next.market ||
      !confirmed(first, next) ||
      !released(
        { scanner: p.scannerId, tf: p.tf, policy: policy.id, source: policy.sourceHash, side: p.side },
        'exit',
      )
    )
      return false;
    const at = this.now();
    if (
      at < next.at ||
      at - next.market.exchange > 1000 ||
      first.at <= p.entryAt ||
      this.policyForCell(p).id !== policy.id
    )
      return false;
    const px = p.side === 'long' ? next.market.bid : next.market.ask;
    if (!p.sl || (p.side === 'long' ? px <= p.sl : px >= p.sl)) return false;
    // Submit to the native latency, accounting and depth allocator. No direct fills.
    this.commitDecision(() => this.requestExit(p, 'agent_pressure', p.qtyOpen, px, at), p);
    return true;
  }
  private agentRefusal(ctx: EntryContext, side?: Side) {
    if (
      !this.agentEntry ||
      !side ||
      !ctx.signalId ||
      !ctx.policy?.sourceHash ||
      ctx.policy.adoptedAt ||
      ctx.executionPlan ||
      ctx.entryOrigin === 'copy' ||
      ctx.symbol !== 'ETHUSD' ||
      !this.agentScope()
    )
      return;
    try {
      const signal = this.agentEntry(ctx, side);
      const key: Subject = {
        scanner: ctx.scannerId,
        tf: ctx.tf,
        policy: ctx.policy.id,
        source: ctx.policy.sourceHash,
        side,
      };
      if (signal?.at === ctx.at && signal.wait && released(key, 'entry'))
        return signal.chief.opposed
          ? 'agent: opposing scanner consensus'
          : signal.sniper
            ? 'agent: adverse flow and depth'
            : 'agent: weak results in similar indicator conditions';
    } catch (error) {
      log.warn('ETH agent observation skipped', String(error));
    }
  }
  private fpSeen = new Set<string>();

  /** The position timeframe's trend, +1 or −1, for the trend exit (set by the composition root). */
  trendFor?: (symbol: string, tf: string, emaLen?: number) => 1 | -1 | undefined;
  /** Decision 178: the market-structure stop of a market and timeframe as of its last closed bar; null while the structure has not spoken. */
  structureFor?: (symbol: string, tf: string) => StructureLevel | null;
  /** Decision 185: whether a resting limit entry may be used (false while an exchange executor mirrors this book with market orders). */
  limitEntryAllowed?: () => boolean;

  constructor(db: Db, cfgRef: () => AppConfig, opts: { book?: number; now?: () => number } = {}) {
    super();
    this.db = db;
    this.cfgRef = cfgRef;
    this.now = opts.now ?? (() => Date.now());
    this.book = opts.book ?? 0;
    this.exitExecution = new PaperExitExecution(db, this.book);
    this.partialExits = new PartialExits(db, this.exitExecution);
    this.partialMaker = new PartialMakerLedger(db, this.book);
    initEntryExecution(db);
    initSetupLifecycle(db);
    db.run(
      'CREATE TABLE IF NOT EXISTS paper_basket_entries(position_id INTEGER NOT NULL,sequence INTEGER NOT NULL,at INTEGER NOT NULL,qty INTEGER NOT NULL,price REAL NOT NULL,fee REAL NOT NULL,signal_bar INTEGER NOT NULL,plan_event_id INTEGER,context TEXT NOT NULL,PRIMARY KEY(position_id,sequence))',
    );
    initReclaimAudit(db);
    db.run(
      'CREATE UNIQUE INDEX IF NOT EXISTS basket_entry_event ON paper_basket_entries(plan_event_id) WHERE plan_event_id IS NOT NULL',
    );
    this.kvPrefix = this.book === 0 ? 'paper' : `book${this.book}`;
    this.db.run(
      'CREATE TABLE IF NOT EXISTS config_fingerprints (fp TEXT PRIMARY KEY, parts TEXT NOT NULL, first_at INTEGER NOT NULL)',
    );
    this.loadPeak();
    for (const row of db.all<any>(`SELECT * FROM positions WHERE status='open' AND bt=${this.book}`)) {
      const p = this.readPosition(row);
      this.open.set(p.id, p);
      // the peak already recorded is the one to beat: a restart must not re-stamp it as newly observed
      if (p.peakR !== undefined) this.peakSeen.set(p.id, p.peakR);
    }
    this.recoveringEquity = this.book === 0 && this.open.size > 0 && !this.db.readOnly;
    // pending tape entries do not survive a restart (their signal is seconds old at most); a resting limit (decision 185)
    // does, until it lapses — it can rest for hours, and a deploy must not cancel it
    for (const row of db.all<any>(
      `SELECT id, signal_id, fills FROM positions WHERE status='pending' AND bt=${this.book}`,
    )) {
      let kept: PendingEntry | null = null;
      let trial: PendingEntry | undefined;
      try {
        const j = JSON.parse(row.fills ?? 'null');
        if (j?.limitEntry?.limit && j.limitEntry.limit.expiresAt > this.now())
          kept = { ...j.limitEntry, id: row.id };
        trial = j?.limitEntry ?? j?.reclaimSetup ?? j?.pendingEntry;
      } catch {
        kept = null;
      }
      // A setup has no exchange order yet. Recover only committed pre-order progress;
      // short resting trial orders still cannot infer what filled while we were down.
      if (kept && !kept.limit?.feeAware && !kept.features?.reclaim_trial) {
        kept.makerObservedFrom = Math.max(kept.makerObservedFrom ?? 0, this.now());
        this.pending.set(kept.id, kept);
        continue;
      }
      let reason = 'pending entry dropped on restart';
      if (trial?.reclaim && !trial.limit) {
        const r = trial.reclaim;
        const invalid = reclaimRestoreRefusal(r.state, r.checkpoint, this.now());
        if (
          !invalid &&
          JSON.stringify(r.state.options) === r.ruleKey &&
          trial.policy &&
          r.context?.policy?.id === trial.policy.id &&
          trial.at === r.state.at &&
          this.reclaimAvailable(trial, r.ruleKey)
        ) {
          const restored = { ...trial, id: row.id, reclaim: { ...r, recovery: { startedAt: this.now() } } };
          this.pending.set(row.id, restored);
          this.auditReclaim(
            restored,
            'restored',
            this.now(),
            'waiting for complete minute continuity and a fresh confirmation',
          );
          continue;
        }
        reason = `pending entry dropped on restart: ${invalid ?? 'reclaim policy or allocation changed'}`;
      }
      if (trial) this.recordPendingGate(trial, reason);
      if (trial?.features?.reclaim_trial)
        this.auditReclaim(
          trial,
          'cancelled',
          this.now(),
          `restart cancelled short trial setup/order: ${reason}`,
        );
      db.run('DELETE FROM positions WHERE id=?', row.id);
      if (row.signal_id) db.updateSignalAction(row.signal_id, `rejected:${reason}`, null);
    }
    for (const row of db.all<{ position_id: number; state: string }>(
      "SELECT position_id,state FROM paper_maker_orders WHERE book=? AND status='partial'",
      this.book,
    )) {
      // Bad research state must not stop account protection or create a replacement fill.
      let pe: PendingEntry;
      try {
        pe = JSON.parse(row.state) as PendingEntry;
        const p = this.open.get(row.position_id);
        if (
          !p ||
          !pe.makerPartial ||
          pe.id !== row.position_id ||
          p.qty !== pe.makerPartial.filledQty ||
          !(
            tickDepthMaker(pe.executionPlan?.makerFill) ||
            this.makerTape(pe) ||
            this.configFor(pe).fillSource === 'tape'
          ) ||
          !pe.limit
        )
          throw Error('inconsistent partial maker recovery');
        if (
          pe.limit.feeAware ||
          p.qtyOpen !== p.qty ||
          this.exitExecution.active(p.id) ||
          pe.limit.expiresAt <= this.now() ||
          !this.planEnabled(pe.executionPlan)
        ) {
          this.partialMaker.save(
            pe.id,
            pe,
            'cancelled',
            this.now(),
            'recovery: expired, disabled or exit already started',
          );
          continue;
        }
      } catch (error) {
        this.db.run(
          "UPDATE paper_maker_orders SET status='cancelled',reason='invalid recovery state',updated_at=? WHERE position_id=?",
          this.now(),
          row.position_id,
        );
        log.error(`partial maker #${row.position_id} remainder cancelled: ${String(error)}`);
        continue;
      }
      pe.makerObservedFrom = this.now();
      this.pending.set(pe.id, pe);
    }
    this.logInfo(`loaded ${this.open.size} open ${this.book === 0 ? 'paper' : 'shadow'} positions`);
  }

  private entryPaper(cell: { scannerId: string; symbol: string; tf: string }, legacy = false): PaperConfig {
    const cfg = this.cfgRef();
    const accountPaper = this.book === 0 && cfg.execution.mode === 'paper';
    const paper = scopeFeeAwareMaker(this.paper, cfg, cell, this.book);
    const scoped = legacy ? paper : scopeEthScannerPaper(paper, cfg, cell, this.book);
    if (scoped.ethScannerPaper) return scoped;
    return accountPaper ? trialRiskConfig(scoped, selectiveReclaimRule(scoped, cell)) : scoped;
  }

  private configFor(cell: {
    scannerId: string;
    symbol: string;
    tf: string;
    entryAt?: number;
    at?: number;
    policy?: TradePolicy;
    executionPlan?: ExecutionPlanSnapshot;
  }): PaperConfig {
    return (
      cell.policy?.paper ??
      cell.executionPlan?.paper ??
      scannerEntryConfig(
        exitConfigFor(
          this.entryPaper(cell),
          cell.symbol,
          this.scannerExit?.(cell.scannerId, cell.entryAt ?? cell.at),
          cell.tf,
        ),
        this.cfgRef().scanners[cell.scannerId],
        cell.tf,
      )
    );
  }
  policyForCell(
    cell: { scannerId: string; symbol: string; tf: string; exitMode?: ExitMode; market?: MarketInfo },
    legacy = false,
  ): TradePolicy {
    const cfg = this.cfgRef(),
      exitMode = cell.exitMode ?? cfg.scanners[cell.scannerId]?.exitMode ?? 'both';
    const entryCfg = this.entryPaper(cell, legacy);
    const sizing = legacy
      ? entryCfg
      : withProductFees(
          this.offerConfigFor?.(entryCfg) ?? entryCfg,
          cell.market?.productFees ?? this.marketFeesFor?.(cell.symbol),
          cell.symbol,
        );
    const paper = scannerEntryConfig(
      exitConfigFor(
        sizing,
        cell.symbol,
        this.scannerExit?.(cell.scannerId) ?? scannerExitPolicy(cfg, cell.scannerId),
        cell.tf,
      ),
      cfg.scanners[cell.scannerId],
      cell.tf,
    );
    return makeTradePolicy(
      cfg,
      { ...cell, exitMode },
      paper,
      sizing,
      this.sourceHashFor?.(cell.scannerId) ?? null,
      this.book,
    );
  }
  private readPosition(row: any): Position {
    const p = rowToPosition(row);
    p.policy = loadTradePolicy(this.db, row.policy_id, row.policy_adopted_at);
    return p;
  }
  /** Run after source providers are wired, before feeds/entries start. */
  adoptLegacyPolicies(at = this.now()): number {
    let n = 0;
    this.commitDecision(() => {
      for (const p of [...this.open.values(), ...this.pending.values()])
        if (!p.policy && !p.executionPlan) {
          p.policy = { ...this.policyForCell(p, true), adoptedAt: at };
          saveTradePolicy(this.db, p.policy);
          const source = this.sourceCodeFor?.(p.scannerId);
          if (source && p.policy.sourceHash)
            this.db.run(
              'INSERT OR IGNORE INTO scanner_source_versions(hash,source) VALUES(?,?)',
              p.policy.sourceHash,
              source,
            );
          this.db.run(
            'UPDATE positions SET policy_id=?,policy_adopted_at=? WHERE id=?',
            p.policy.id,
            at,
            p.id,
          );
          if ('limit' in p && p.limit)
            this.db.run('UPDATE positions SET fills=? WHERE id=?', JSON.stringify({ limitEntry: p }), p.id);
          n++;
        }
      for (const pe of [...this.pending.values()])
        if (!pe.reservation && !pe.reclaim) {
          const price = pe.limit?.price ?? pe.signalPrice;
          const size = this.size(
            price,
            pe.levels.sl,
            pe.market,
            pe.score,
            pe.leverageMult,
            pe.replacingId,
            pe,
            { maker: !!pe.limit },
            pe.sizeScale,
          );
          if (size.qty < 1) {
            this.cancelPending(pe.id, 'legacy order has no reservable margin after restart');
            continue;
          }
          pe.reservation = this.reservation(size, price, pe.market.contractValue);
          if (pe.limit)
            this.db.run('UPDATE positions SET fills=? WHERE id=?', JSON.stringify({ limitEntry: pe }), pe.id);
        }
    });
    return n;
  }
  policyCoverage(cell: { scannerId: string; symbol: string; tf: string }, book = this.book, at = this.now()) {
    return evidenceCoverage(this.db, cell, book, this.policyForCell(cell), at);
  }
  private planEnabled(p: ExecutionPlanSnapshot | undefined): boolean {
    return (
      !p ||
      (this.book === 2 &&
        this.cfgRef().executionPlans?.some((x) => x.enabled && x.id === p.id && x.revision === p.revision) ===
          true)
    );
  }

  private get paper(): PaperConfig {
    return this.cfgRef().paper;
  }
  /** Account capacity is a runtime portfolio control, even for an older pending order. */
  private positionCap(cfg: PaperConfig): number {
    return this.book === 0 ? this.paper.maxOpenPositions : cfg.maxOpenPositions;
  }

  // ---- account state ----

  /** The database this book writes to (the executor's order ledger lives beside it). */
  get store(): Db {
    return this.db;
  }
  get initialEquity(): number {
    return this.db.kvGet<number>(`${this.kvPrefix}.initialEquity`) ?? this.paper.initialEquity;
  }

  closedPositions(): Position[] {
    if (!this.closedCache)
      this.closedCache = this.db
        .all<any>(
          `SELECT * FROM positions WHERE status='closed' AND bt=${this.book} ORDER BY exit_at ASC, id ASC`,
        )
        .map((r) => this.readPosition(r));
    return this.closedCache;
  }

  /** A committed close/accounting correction changes one journal row, not its
   * entire history. Keep the persisted representation and chronological order;
   * outer decision rollback still invalidates the cache before the next read. */
  private refreshClosedPosition(id: number): void {
    if (!this.closedCache) return;
    const row = this.db.get<any>(
      "SELECT * FROM positions WHERE id=? AND bt=? AND status='closed'",
      id,
      this.book,
    );
    if (!row) {
      this.closedCache = null;
      return;
    }
    const pos = this.readPosition(row);
    const existing = this.closedCache.findIndex((p) => p.id === id);
    if (existing >= 0) this.closedCache.splice(existing, 1);
    let lo = 0,
      hi = this.closedCache.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1,
        p = this.closedCache[mid];
      if ((p.exitAt ?? 0) < (pos.exitAt ?? 0) || ((p.exitAt ?? 0) === (pos.exitAt ?? 0) && p.id < pos.id))
        lo = mid + 1;
      else hi = mid;
    }
    this.closedCache.splice(lo, 0, pos);
  }

  realizedPnl(): number {
    return (
      this.closedPositions().reduce((a, p) => a + p.realizedPnl - p.fees, 0) +
      [...this.open.values()].reduce((a, p) => a + p.realizedPnl - p.fees, 0)
    );
  }

  private missingRecoveryMark(): boolean {
    if (!this.recoveringEquity) return false;
    for (const p of this.open.values()) {
      const price = this.marks.get(p.symbol);
      if (price === undefined || !Number.isFinite(price) || price <= 0) return true;
    }
    return false;
  }

  unrealizedPnl(): number {
    let u = 0;
    for (const p of this.open.values()) {
      const m = this.marks.get(p.symbol);
      if (m) u += unrealized(p, m);
    }
    return u;
  }

  /**
   * The live account compounds; a shadow book does not.
   *
   * Book 2 is evidence, not money: every pair must be sized against the same purse for its R to mean
   * the same thing on day one and day thirty. Left to compound, one lucky trade inflates the next
   * hundred — on the VM a single +1.1M win carried the purse to roughly 20M and later trades were
   * sized in hundreds of millions of contracts.
   */
  equity(): number {
    if (this.book !== 0) return this.initialEquity;
    const eq = this.initialEquity + this.realizedPnl() + this.unrealizedPnl();
    // Keep the value used by the existing risk checks. Incomplete observations
    // cannot establish a new high or a drawdown record.
    if (!this.missingRecoveryMark()) this.observeEquity(eq);
    return eq;
  }

  // ---- peak and drawdown (live account only) ----

  private loadPeak() {
    if (this.book !== 0) return;
    const p = this.db.kvGet<number>('paper.peakEquity');
    if (p && p > 0) {
      this.peak = p;
      this.maxDd = this.db.kvGet<number>('paper.maxDrawdownPct') ?? 0;
      return;
    }
    // first run on an existing account: rebuild both from the equity path recorded since the reset
    let peak = this.initialEquity,
      dd = 0;
    for (const r of this.db.all<{ equity: number }>(
      'SELECT equity FROM equity WHERE scanner_id IS NULL ORDER BY at',
    )) {
      if (r.equity > peak) peak = r.equity;
      else if (peak > 0) dd = Math.max(dd, ((peak - r.equity) / peak) * 100);
    }
    this.peak = peak;
    this.maxDd = dd;
    if (!this.db.readOnly) {
      this.db.kvSet('paper.peakEquity', peak);
      this.db.kvSet('paper.maxDrawdownPct', dd);
    }
  }

  private observeEquity(eq: number) {
    if (this.db.readOnly) return;
    if (!Number.isFinite(eq)) return;
    if (eq > this.peak) {
      this.peak = eq;
      this.db.kvSet('paper.peakEquity', eq);
      return;
    }
    const dd = this.peak > 0 ? ((this.peak - eq) / this.peak) * 100 : 0;
    if (dd > this.maxDd + 0.01) {
      this.maxDd = dd;
      this.db.kvSet('paper.maxDrawdownPct', dd);
    }
  }

  /** Highest equity since the last reset (a shadow book never moves). */
  peakEquity(): number {
    return this.book === 0 ? this.peak : this.initialEquity;
  }
  /** Drawdown right now from that peak, open positions included. */
  drawdownPct(): number {
    if (this.book !== 0) return 0;
    const eq = this.equity();
    return this.peak > 0 ? Math.max(0, ((this.peak - eq) / this.peak) * 100) : 0;
  }
  /** Deepest drawdown since the reset, on the same path. */
  maxDrawdownPct(): number {
    return Math.max(this.maxDd, this.drawdownPct());
  }

  /** The same override resolution used by fills, including script-mode policy. */
  view(p: Position, exchangeMark?: number | null) {
    return {
      ...positionView(p, this.mark(p.symbol), exchangeMark, this.configFor(p), this.now()),
      execution: this.exitExecution.view(p.id),
    };
  }
  /** Detached assumptions for research. This grants no execution or configuration authority. */
  advisoryObservation(p: Position) {
    const frozen = this.exitExecution.state(p.id);
    return {
      config: structuredClone(this.configFor(p)),
      marketQty:
        this.book === 0
          ? p.qtyOpen
          : frozen
            ? Math.max(1, Math.ceil((frozen.market_qty * p.qtyOpen) / p.qty))
            : null,
      exitPending: !!this.exitExecution.active(p.id),
    };
  }
  private sharedTargets(p: Position) {
    return this.book === 0 && p.symbol === 'ETHUSD' && !!p.policy?.paper.ethScannerPaper;
  }
  private partial(p: Position) {
    return (
      this.causal(p) &&
      (this.sharedTargets(p) ||
        p.executionPlan?.partialExitVersion === 1 ||
        p.legs.filter((q) => q > 0).length > 1)
    );
  }
  private setupLifecycle(cell: { executionPlan?: ExecutionPlanSnapshot }): boolean {
    return (
      this.book === 2 &&
      cell.executionPlan?.setupLifecycle === SETUP_LIFECYCLE &&
      !!cell.executionPlan.sourceHash &&
      this.causalExits &&
      !this.mirrored() &&
      this.cfgRef().execution.mode === 'paper'
    );
  }
  private independentClose(p: Position): boolean {
    if (!this.setupLifecycle(p)) return false;
    if (this.partial(p) && this.partialExits.closing(p)) return true;
    const active = this.exitExecution.active(p.id);
    return (
      !!active &&
      ['script_exit', 'script_flip', 'sl', 'be'].includes(active.reason) &&
      active.qty >= p.qtyOpen
    );
  }
  private ethFullClosePending(p: Position, at: number): boolean {
    if (
      !this.sharedTargets(p) ||
      !this.partial(p) ||
      this.cfgRef().runtimeProfile !== 'eth-scalping' ||
      this.cfgRef().execution.allowProduction ||
      p.policy?.paper.ethScannerPaper?.executionModel !== 'coordinated-depth-v1'
    )
      return false;
    const exit = this.exitExecution.active(p.id);
    return (
      !!exit &&
      exit.trigger_at <= at &&
      exit.qty - exit.filled_qty === p.qtyOpen &&
      ['script_flip', 'script_exit', 'script_tp3', 'sl', 'be'].includes(exit.reason)
    );
  }
  // A confirmed exit and fresh entry can arrive milliseconds apart. Bind them
  // to the same closed candle and held trade. A working stop alone is insufficient.
  private ethContinuation(p: Position, ev: ScanEvent, ctx: EntryContext, maxAge: number) {
    if (
      p.side !== ev.side ||
      ev.kind !== 'entry' ||
      ev.source !== 'alert' ||
      !ctx.signalId ||
      ctx.entryOrigin === 'copy' ||
      !Number.isSafeInteger(ev.barTime) ||
      ev.barTime < p.entryAt ||
      !this.ethFullClosePending(p, ctx.at)
    )
      return;
    const span = (TF_SECONDS[ctx.tf] ?? 0) * 1000;
    const close = ev.barTime + span;
    const expires = close + Math.min(span, (maxAge || 60) * 1000, PENDING_EXPIRY_MS);
    if (!span || ev.barTime % span !== 0 || ctx.at < close || ctx.at >= expires) return;
    const paired = this.db.get(
      `SELECT s.id FROM signals s JOIN signals x ON x.scanner_id=s.scanner_id
         AND x.symbol=s.symbol AND x.tf=s.tf AND x.bar_time=s.bar_time
       WHERE s.id=? AND s.scanner_id=? AND s.symbol=? AND s.tf=? AND s.side=? AND s.bar_time=?
         AND s.kind='entry' AND s.source='alert' AND s.action='received:awaiting decision'
         AND s.position_id IS NULL AND s.at BETWEEN ? AND ?
         AND x.at BETWEEN ? AND s.at AND x.id<s.id AND x.position_id=?
         AND x.kind='exit' AND x.source='alert' AND x.action='exit-requested' LIMIT 1`,
      ctx.signalId,
      p.scannerId,
      p.symbol,
      p.tf,
      p.side,
      ev.barTime,
      close,
      ctx.at,
      close,
      p.id,
    );
    return paired ? expires : undefined;
  }
  private mirrored(): boolean {
    return this.fillMode === 'mirrored' || Boolean(this.executionIntent);
  }
  private causal(p: Position) {
    return (
      this.causalExits &&
      !this.mirrored() &&
      this.cfgRef().execution.mode === 'paper' &&
      (p.executionPlan?.executionVersion ?? p.policy?.sim ?? 0) >= CAUSAL_EXIT_VERSION
    );
  }
  pendingExits() {
    return this.exitExecution.pending().filter((i) => {
      const p = this.open.get(i.position_id);
      return !!p && this.causal(p);
    });
  }
  /** Reports and position accounting share one transaction and rollback checkpoint. */
  settleExits(symbol: string, book: ExitBook | null, at = this.now()): number {
    let n = 0;
    for (const i of this.pendingExits()) {
      const p = this.open.get(i.position_id);
      if (!p || p.symbol !== symbol || !this.causal(p)) continue;
      let committed = false;
      try {
        this.commitDecision(() => {
          this.settlingExit = true;
          try {
            if (
              this.exitExecution.settle(
                p,
                book,
                at,
                Math.min(1000, this.configFor(p).quoteMaxAgeMs || 1000),
                (qty, price, reason) => {
                  // A depth VWAP already includes spread and visible impact. Do not charge either twice.
                  const cfg = this.configFor(p);
                  const f = fillExit(p, price, qty, reason, at, cfg, 'depth');
                  if (this.partial(p)) {
                    const before = p.tpHit[0];
                    this.partialExits.refresh(p);
                    if (!before && p.tpHit[0] && cfg.breakEvenAfterTp1 && p.status === 'open')
                      this.exitExecution.amend(p, p.entryPrice, at, cfg.latencyMs);
                  }
                  if (!this.applyFills(p, [f], { source: 'depth', ref: i.reference }))
                    throw Error('exit fill did not commit');
                  this.recordPath(p, f.price, at, f.reason, 'causal market exit from observed depth');
                },
                this.book === 0 &&
                  p.symbol === 'ETHUSD' &&
                  this.cfgRef().runtimeProfile === 'eth-scalping' &&
                  this.cfgRef().execution.mode === 'paper',
              )
            ) {
              committed = true;
              if (this.partial(p)) this.partialExits.drain(p, this.configFor(p).latencyMs);
            }
          } finally {
            this.settlingExit = false;
          }
        }, p);
        if (committed) n++;
      } catch (e) {
        log.error(`paper exit #${p.id} rolled back: ${String(e)}`);
      }
    }
    return n;
  }
  private requestExit(p: Position, reason: string, qty: number, reference: number, at: number) {
    if (this.pending.get(p.id)?.makerPartial)
      this.cancelPending(p.id, 'exit requested: cancel maker remainder');
    const existing = this.exitExecution.active(p.id);
    if (this.partial(p) && existing && /^tp[123]$/.test(existing.reason) && !/^tp[123]$/.test(reason))
      this.partialExits.full(p, reason, at, reference);
    const i = this.exitExecution.request(
      p,
      reason,
      qty,
      reference,
      Math.max(at, p.entryAt),
      this.configFor(p).latencyMs,
    );
    if (!existing || i.id !== existing.id) {
      this.recordPath(p, reference, at, 'exit requested', `${reason}; awaiting executable depth`);
      this.emit('position', { type: 'updated', position: p });
    }
    return i;
  }
  private causalPrice(
    p: Position,
    price: number,
    at: number,
    qty: number = 0,
    tradeTime = at,
    tradeId?: string,
    delivery?: TargetDelivery,
  ) {
    if (at < p.entryAt) return;
    if (this.exitExecution.active(p.id)) {
      if (this.partial(p)) {
        const run = () => {
          if (this.exitExecution.acknowledge(p, at)) this.persist(p);
          this.partialExits.protect(p, price, at, this.configFor(p).latencyMs);
        };
        if (this.decisionActive) run();
        else this.commitDecision(run, p);
      }
      return;
    }
    const run = () => {
      const ack = this.exitExecution.acknowledge(p, at),
        activeStop = p.sl,
        offBefore = p.trailOff;
      const probe = structuredClone(p),
        cfg = this.configFor(p);
      const fills = applyTrade(
        probe,
        { time: at, price, qty },
        cfg,
        this.markPrices.get(p.symbol)?.price,
        (cfg.trailAtrMult ?? 0) > 0 ? this.atrFor?.(p.symbol, p.tf) : undefined,
      );
      if (fills.some((f) => f.liquidity !== 'maker')) {
        const f = fills.find((f) => f.qty > 0)!;
        this.requestExit(p, f.reason, Math.min(f.qty, p.qtyOpen), price, at);
        if (ack) this.persist(p);
        return;
      }
      // Resting targets keep their separately audited through-price model in this phase.
      // A candle close alone cannot establish a resting fill.
      if (fills.length && qty > 0) {
        if (this.partial(p)) {
          const shared = this.sharedTargets(p);
          if (shared && !delivery) throw Error('Missing ETH target delivery');
          const before = p.tpHit[0],
            actual = this.partialExits.resting(
              p,
              price,
              qty,
              at,
              tradeTime,
              cfg,
              tradeId,
              shared ? delivery : undefined,
            );
          if (!before && p.tpHit[0] && cfg.breakEvenAfterTp1 && p.status === 'open') p.sl = p.entryPrice;
          if (actual.length) {
            if (!this.applyFills(p, actual, { source: 'tape-limit-model' }))
              throw Error('Target fill rolled back');
            if (shared) this.partialExits.linkOrders(p, actual, delivery!);
          }
        } else {
          Object.assign(p, probe);
          this.applyFills(p, fills, { source: 'tape-limit-model' });
        }
      } else if (!fills.length) Object.assign(p, probe);
      if (p.status === 'open') {
        const desired = p.sl;
        p.sl = activeStop;
        if (p.breakEven && activeStop !== p.entryPrice) p.breakEven = false;
        this.exitExecution.amend(p, desired, at, cfg.latencyMs);
        if (ack || desired !== activeStop || p.trailOff !== offBefore) this.persist(p);
        this.recordPath(p, price, at, ack ? 'stop acknowledged' : undefined);
        // Only the explicitly versioned research candidate. A candle or restart
        // catch-up cannot trigger this rule; onTrade already validates tick freshness.
        if (this.book === 2 && qty > 0 && twoBarFailure(p, price, at)) {
          this.requestExit(p, 'two_bar_failure', p.qtyOpen, price, at);
          return;
        }
        const maxHold = p.executionPlan?.maxHoldMinutes;
        if (maxHold && at - p.entryAt >= maxHold * 60000)
          this.requestExit(p, 'plan_time', p.qtyOpen, price, at);
        const early = earlyCutExit(structuredClone(p), price, at, cfg);
        if (early) {
          this.requestExit(p, early.reason, p.qtyOpen, price, at);
          return;
        }
        const stale = staleExit(
          structuredClone(p),
          { time: at, close: price },
          cfg,
          (TF_SECONDS[p.tf] ?? 0) * 1000,
        );
        if (stale) {
          this.requestExit(p, stale.reason, p.qtyOpen, price, at);
          return;
        }
        const scratch = structuredClone(p),
          stall = earlyStallExit(scratch, price, at, cfg);
        if (stall) this.requestExit(p, stall.reason, p.qtyOpen, price, at);
        if (cfg.trendExit?.enabled) {
          const f = trendExit(
            structuredClone(p),
            this.trendFor?.(p.symbol, p.tf, cfg.trendExit.emaLen),
            price,
            at,
            cfg,
          );
          if (f) this.requestExit(p, f.reason, p.qtyOpen, price, at);
        }
      }
    };
    if (this.decisionActive) run();
    else
      try {
        this.commitDecision(run, p);
      } catch (e) {
        log.error(`paper price #${p.id} rolled back: ${String(e)}`);
      }
  }
  openPositions(): Position[] {
    return [...this.open.values()];
  }
  position(id: number): Position | undefined {
    return (
      this.open.get(id) ??
      (this.db.get<any>('SELECT * FROM positions WHERE id=?', id)
        ? this.readPosition(this.db.get<any>('SELECT * FROM positions WHERE id=?', id))
        : undefined)
    );
  }

  /** Last traded price (ticker / tape / candle close): reference for unrealized P&L and market fills. */
  setMark(symbol: string, price: number) {
    if (Number.isFinite(price) && price > 0) {
      this.marks.set(symbol, price);
      this.markTimes.set(symbol, this.now());
      // A ticker may be the first valid price after a restart, before any trade.
      if (this.recoveringEquity) {
        try {
          this.recordEquity(false);
        } catch (error) {
          // The next ticker can retry. Keep processing the current price.
          log.error(`paper equity recovery failed: ${String(error)}`);
        }
      }
    }
  }
  /** Recovery cannot execute against the pre-crash signal price. Wait for a current quote/ticker. */
  hasFreshPrice(symbol: string, side: 'buy' | 'sell', at = this.now()): boolean {
    const age = this.paper.quoteMaxAgeMs > 0 ? this.paper.quoteMaxAgeMs : 10_000;
    const quote = this.quotes?.executable(symbol, side, age, at);
    return (
      !!(quote && Number.isFinite(quote) && quote > 0) ||
      ((this.marks.get(symbol) ?? 0) > 0 && at - (this.markTimes.get(symbol) ?? 0) <= age)
    );
  }

  /** Live top-of-book source (set by the realtime wiring); enables spread-crossing fills. */
  quotes: {
    executable(symbol: string, side: 'buy' | 'sell', maxAgeMs: number, now?: number): number | null;
    markState?(symbol: string):
      | {
          bestBid: number | null;
          bestAsk: number | null;
          at: number;
          quoteAt?: number | null;
          quoteExchangeAt?: number | null;
        }
      | undefined;
  } | null = null;

  /**
   * Price a market-style fill. With a fresh quote we cross the real spread (buy at ask,
   * sell at bid); otherwise we fall back to the configured slippage around `reference`.
   */
  /**
   * The book's round-trip cost right now, as a percent of price: the spread a market entry and a
   * market exit cross between them (decision 96). Zero when no fresh quote exists, so the check falls
   * back to fees alone rather than inventing a book.
   */
  spreadPct(symbol: string, cfg: PaperConfig, now = this.now()): number {
    if (!cfg.useSpread || !this.quotes?.markState) return 0;
    const q = this.quotes.markState(symbol);
    if (!q || q.bestBid == null || q.bestAsk == null || !(q.bestAsk > q.bestBid) || !(q.bestBid > 0))
      return 0;
    if ((cfg.quoteMaxAgeMs ?? 0) > 0 && q.quoteAt != null && now - q.quoteAt > (cfg.quoteMaxAgeMs ?? 0))
      return 0;
    return ((q.bestAsk - q.bestBid) / ((q.bestAsk + q.bestBid) / 2)) * 100;
  }

  marketPrice(
    symbol: string,
    side: 'buy' | 'sell',
    reference: number,
    cfg: PaperConfig,
    now = this.now(),
  ): { price: number; source: 'quote' | 'slippage' } {
    if (cfg.useSpread && this.quotes) {
      const q = this.quotes.executable(symbol, side, cfg.quoteMaxAgeMs ?? 0, now);
      if (q !== null && Number.isFinite(q) && q > 0) return { price: q, source: 'quote' };
    }
    return { price: reference, source: 'slippage' };
  }

  /**
   * Entry pricing. Exits never go through here: a position must always be closable, even with
   * no book. When `paper.requireQuote` is on, an entry that cannot be priced off a fresh
   * top-of-book is refused rather than filled at an assumed price.
   */
  private entryPrice(
    symbol: string,
    side: 'buy' | 'sell',
    reference: number,
    cfg: PaperConfig,
    now: number,
  ): { price: number; quoted: boolean } | { reject: string } {
    const quoted = this.marketPrice(symbol, side, reference, cfg, now);
    if (quoted.source === 'slippage' && cfg.useSpread && cfg.requireQuote) {
      this.priceSource.rejectedNoQuote++;
      return { reject: `no executable ${side === 'buy' ? 'ask' : 'bid'} within ${cfg.quoteMaxAgeMs ?? 0}ms` };
    }
    this.priceSource[quoted.source]++;
    return { price: quoted.price, quoted: quoted.source === 'quote' };
  }
  mark(symbol: string): number | undefined {
    return this.marks.get(symbol);
  }
  /** Exchange mark price (liquidation reference). */
  markPrice(symbol: string): number | undefined {
    return this.markPrices.get(symbol)?.price;
  }
  pendingEntries(): PendingEntry[] {
    return [...this.pending.values()];
  }
  ethPortfolio(replacing?: number) {
    const wallet = this.initialEquity + this.realizedPnl();
    return {
      ...ethWallet(
        this.open.values(),
        this.pending.values(),
        wallet,
        wallet + this.unrealizedPnl(),
        replacing,
      ),
      independentSides: this.independentEthSides(),
      ...(this.ethFrameLanes()
        ? {
            frames: Object.fromEntries(
              this.ethLaneFrames().map((tf) => [tf, this.ethFrameLane(tf, replacing)]),
            ),
          }
        : {}),
    };
  }
  private ethFrameLanes() {
    return this.book === 0 && this.cfgRef().ethScannerPaper?.frameLanes === true;
  }
  /**
   * Decision 367: a lane exists for each frame that has a scanner assigned. A frame nobody trades
   * takes no share, so opening 1h and 4h does not shrink the others until scanners run there.
   */
  private ethLaneFrames(): string[] {
    const cfg = this.cfgRef();
    const used = ETH_SCANNER_PAPER_FRAMES.filter((tf) =>
      Object.values(cfg.scanners).some(
        (s) =>
          s.enabled &&
          (s.pairs
            ? s.pairs.some((p) => p.symbol === 'ETHUSD' && p.tf === tf)
            : !!s.symbols?.includes('ETHUSD') && (s.timeframes ?? cfg.timeframes).includes(tf)),
      ),
    );
    return used.length ? used : ETH_SCANNER_PAPER_FRAMES;
  }
  private ethFrameLane(tf: string, replacing?: number) {
    const wallet = this.initialEquity + this.realizedPnl();
    return ethFrameLane(
      this.open.values(),
      this.pending.values(),
      wallet,
      wallet + this.unrealizedPnl(),
      tf,
      this.ethLaneFrames().length,
      replacing,
    );
  }
  private independentEthSides() {
    const c = this.cfgRef();
    return (
      this.book === 0 &&
      c.runtimeProfile === 'eth-scalping' &&
      c.execution.mode === 'paper' &&
      c.execution.allowProduction === false &&
      c.ethScannerPaper?.independentSides === true &&
      this.causalExits &&
      !this.mirrored()
    );
  }
  private occupiedSlots() {
    return new Set([...this.open.keys(), ...this.pending.keys()]).size;
  }
  /** True when a tape print for the symbol arrived within `tapeFallbackMs`. */
  tapeActive(symbol: string, now = this.now(), cfg = this.paper): boolean {
    const last = this.lastTradeAt.get(symbol);
    return last !== undefined && now - last <= (cfg.tapeFallbackMs ?? 5000);
  }

  // ---- signals → positions ----

  findOpen(scannerId: string, symbol: string, tf: string, side?: Side): Position | undefined {
    for (const p of this.open.values())
      if (p.scannerId === scannerId && p.symbol === symbol && p.tf === tf && (!side || p.side === side))
        return p;
    return undefined;
  }
  private findPending(scannerId: string, symbol: string, tf: string, side?: Side): PendingEntry | undefined {
    for (const p of this.pending.values())
      if (p.scannerId === scannerId && p.symbol === symbol && p.tf === tf && (!side || p.side === side))
        return p;
    return undefined;
  }

  // An unlabelled exit belongs to the author setup preceding its candle.
  // A closed, refused or ambiguous setup cannot transfer an exit to the other side.
  scriptExitPosition(scannerId: string, symbol: string, tf: string, side?: Side, event?: SetupExitEvent) {
    const first = this.findOpen(scannerId, symbol, tf, side);
    if (!first || side || !this.sharedTargets(first)) return first;
    const other = this.findOpen(scannerId, symbol, tf, first.side === 'long' ? 'short' : 'long');
    if (!other && !this.independentEthSides() && !first.policy?.paper.ethScannerPaper?.independentSides)
      return first;
    if (!event || !Number.isSafeInteger(event.barTime)) return undefined;
    const rows = this.db.all<{ id: number; position_id: number | null; side: Side; bar_time: number }>(
      `SELECT id,position_id,side,bar_time FROM signals
       WHERE scanner_id=? AND symbol=? AND tf=? AND kind='entry' AND bar_time<?
       ORDER BY bar_time DESC,id DESC LIMIT 2`,
      scannerId,
      symbol,
      tf,
      event.barTime,
    );
    const last = rows[0];
    if (!last || rows[1]?.bar_time === last.bar_time) return undefined;
    const p = first.side === last.side ? first : other;
    return p && p.id === last.position_id && p.signalId === last.id ? p : undefined;
  }

  /** Paper config with drawdown scaling applied (risk % and leverage bounds multiplied by `mult`). */
  private scaledCfg(mult: number, cfg = this.paper): PaperConfig {
    if (!(mult > 0) || mult >= 1) return cfg;
    const maxLeverage = Math.max(1, cfg.maxLeverage * mult);
    // decision 170: margin sizing reads neither riskPerTradePct nor maxLeverage (5× and 20× sit under it), so the drawdown
    // multiplier scales the margin posted per trade; the leverage tiers and the liquidation rule are unchanged
    const marginPerTrade = cfg.marginPerTrade === undefined ? undefined : cfg.marginPerTrade * mult;
    return {
      ...cfg,
      riskPerTradePct: cfg.riskPerTradePct * mult,
      maxLeverage,
      minLeverage: Math.min(maxLeverage, Math.max(1, cfg.minLeverage * mult)),
      marginPerTrade,
    };
  }

  /** Seconds between the close of the signal's bar and `at` (negative while the bar is still forming). */
  static signalAgeSec(ev: Pick<ScanEvent, 'barTime'>, tf: string, at: number): number {
    const tfSec = TF_SECONDS[tf] ?? 0;
    if (!ev.barTime || !tfSec) return 0;
    return (at - (ev.barTime + tfSec * 1000)) / 1000;
  }

  private reclaimRule(cell: { scannerId: string; symbol: string; tf: string }): ReclaimTrial | undefined {
    return this.paper.reclaimTrials?.find(
      (r) => r.enabled && r.scannerId === cell.scannerId && r.symbol === cell.symbol && r.tf === cell.tf,
    );
  }
  private auditReclaim(pe: PendingEntry, event: string, at: number, reason?: string) {
    if (pe.features?.reclaim_trial)
      recordReclaimEvent(
        this.db,
        pe,
        pe.reclaim?.ruleKey ?? pe.reclaimRuleKey ?? JSON.stringify(this.reclaimRule(pe)) ?? 'unknown',
        event,
        at,
        reason,
      );
  }
  private reclaimAvailable(cell: { scannerId: string; symbol: string; tf: string }, key?: string): boolean {
    const c = this.cfgRef(),
      rule = this.reclaimRule(cell),
      sc = c.scanners[cell.scannerId];
    return (
      this.book === 0 &&
      c.execution.mode === 'paper' &&
      (this.limitEntryAllowed?.() ?? true) &&
      !!rule &&
      (!key || key === JSON.stringify(rule)) &&
      !!sc?.enabled &&
      !!sc.pairs?.some((p) => p.symbol === cell.symbol && p.tf === cell.tf)
    );
  }
  private reclaimCount(cell: { scannerId: string; symbol: string; tf: string }, at: number) {
    const key = `paper.reclaim.${cell.scannerId}|${cell.symbol}|${cell.tf}`,
      day = Math.floor(at / 86_400_000);
    const saved = this.db.kvGet<{ day: number; entries: number }>(key);
    return { key, day, entries: saved?.day === day ? saved.entries : 0 };
  }
  /** Record a blocked observation, never an order or a synthetic training trade. */
  recordGatedEntry(
    ev: ScanEvent,
    ctx: EntryContext,
    reason: string,
    stage: GateStage = 'execution',
    book = this.book,
  ) {
    if (ctx.executionPlan || ev.kind !== 'entry' || !ev.side || ![0, 2].includes(book)) return;
    const policy = ctx.policy ?? this.policyForCell(ctx);
    saveTradePolicy(this.db, policy);
    const source = this.sourceCodeFor?.(ctx.scannerId);
    if (source && sourceHash(source) === policy.sourceHash)
      this.db.run(
        'INSERT OR IGNORE INTO scanner_source_versions(hash,source) VALUES(?,?)',
        policy.sourceHash,
        source,
      );
    const fee = this.configFor({ ...ctx, policy });
    recordGatedSignal(this.db, {
      ...ctx,
      at: this.now(),
      book,
      event: ev,
      stage,
      reason,
      policyId: policy.id,
      sourceHash: policy.sourceHash,
      snapshot: {
        policyId: policy.id,
        strategyId: policy.strategyId,
        signalAt: ctx.at,
        reference: ctx.refPrice,
        atr: ctx.atr ?? null,
        signalBar: ctx.signalBar ?? null,
        market: ctx.market,
        quote: this.quotes?.markState?.(ctx.symbol) ?? null,
        features: ctx.features ?? null,
        mlProb: ctx.mlProb ?? null,
        sizeScale: ctx.sizeScale ?? 1,
        fees: { takerPct: fee.feeRatePct, makerPct: fee.makerFeeRatePct, taxPct: fee.feeTaxPct },
        offerEligibility: offerStatus(fee),
      },
    });
  }

  private feeAwareEligible(
    cell: { scannerId: string; symbol: string; tf: string; executionPlan?: ExecutionPlanSnapshot },
    cfg: PaperConfig,
  ) {
    const runtime = this.cfgRef();
    return (
      this.book === 0 &&
      this.causalExits &&
      this.fillMode === 'simulated' &&
      !this.executionIntent &&
      !cell.executionPlan &&
      runtime.execution.mode === 'paper' &&
      !ethScannerPaperFor(runtime, cell, this.book) &&
      paperOnlyCell(runtime, cell) &&
      feeAwareMakerCell(cfg, cell) &&
      feeAwareMakerCell(runtime, cell)
    );
  }

  private scannerPaperEntryRefusal(
    cell: { symbol: string; tf: string; executionPlan?: ExecutionPlanSnapshot },
    paper: PaperConfig,
  ): string | null {
    const live = ethScannerPaperFor(this.cfgRef(), cell, this.book);
    if (!live && !paper.ethScannerPaper) return null;
    if (
      (live?.independentSides === true || paper.ethScannerPaper?.independentSides === true) &&
      (!this.independentEthSides() ||
        paper.ethScannerPaper?.independentSides !== true ||
        paper.ethScannerPaper.executionModel !== 'coordinated-depth-v1')
    )
      return 'independent ETH Paper policy changed or unavailable';
    if (
      !live ||
      !paper.ethScannerPaper ||
      !this.causalExits ||
      this.fillMode !== 'simulated' ||
      this.executionIntent ||
      cell.executionPlan ||
      !this.entryDepthGate ||
      !this.marketDepthPrice
    )
      return 'scanner entry requires the active ETH Paper depth policy';
    return null;
  }

  private paperOnlyRefusal(cell: { symbol: string; tf: string }): string | null {
    const cfg = this.cfgRef();
    if (cfg.runtimeProfile === 'eth-scalping' && (this.book !== 0 || !isEthScalpCell(cell)))
      return 'ETH scalping profile permits only ETH Paper entries';
    return paperOnlyCell(cfg, cell) &&
      (this.book !== 0 || cfg.execution.mode !== 'paper' || this.executionIntent)
      ? 'cell reserved for paper execution'
      : null;
  }

  onEntry(ev: ScanEvent, ctx: EntryContext): EntryDecision {
    const hold = this.paperOnlyRefusal(ctx);
    if (hold) return { action: 'rejected', reason: hold };
    if (
      sourceReader(ctx.executionPlan?.sourceScannerId ?? ctx.scannerId) &&
      (!ctx.executionPlan ||
        this.book !== 2 ||
        this.cfgRef().execution.mode !== 'paper' ||
        this.executionIntent ||
        !this.causalExits)
    )
      return { action: 'rejected', reason: 'updated native profile requires tested causal shadow execution' };
    if (ctx.scannerId === SOL_MAKER_FILTER_OFF && !ctx.executionPlan)
      return { action: 'rejected', reason: 'SOL trend-filter variant requires an isolated research plan' };
    if (ctx.scannerId === BASKET_SCANNER && !ctx.executionPlan?.basket)
      return { action: 'rejected', reason: 'basket scanner requires an isolated execution plan' };
    if (ctx.executionPlan?.basket) {
      if (
        this.book !== 2 ||
        this.cfgRef().execution.mode !== 'paper' ||
        this.executionIntent ||
        !this.causalExits ||
        ctx.executionPlan.sourceScannerId !== BASKET_SCANNER ||
        ev.side !== 'long' ||
        ev.label !== BASKET_MARKER ||
        ctx.executionPlan.paper.limitEntry?.enabled
      )
        return {
          action: 'rejected',
          reason: 'basket requires its paper-only shadow adapter and market entries',
        };
      if (!this.decisionActive) return this.commitDecision(() => this.onEntry(ev, ctx));
      const held = this.findOpen(ctx.scannerId, ctx.symbol, ctx.tf),
        ms = (TF_SECONDS[ctx.tf] ?? 0) * 1000;
      if (!ms || !Number.isFinite(ev.barTime) || ev.barTime + ms > ctx.at)
        return { action: 'rejected', reason: 'basket requires a closed source bar' };
      if (held && this.exitExecution.active(held.id))
        return { action: 'rejected', reason: 'basket: exit already requested' };
      const refuse = basketRefusal(held, ctx.refPrice, ev.barTime);
      if (refuse) return { action: 'rejected', reason: refuse };
      if (!held) {
        const last = this.db.get<any>(
          "SELECT exit_at,exit_reason FROM positions WHERE json_extract(fills,'$.executionPlan.id')=? AND bt=2 AND status='closed' ORDER BY exit_at DESC LIMIT 1",
          ctx.executionPlan.id,
        );
        if (last && ev.barTime / ms - Math.floor(last.exit_at / ms) <= (last.exit_reason === 'tp1' ? 0 : 3))
          return { action: 'rejected', reason: 'basket: author cooldown after confirmed close' };
      }
      ctx = {
        ...ctx,
        features: {
          ...ctx.features,
          basket_signal_bar: ev.barTime,
          ...(held ? { basket_parent: held.id } : {}),
        },
      };
    }
    if (!this.planEnabled(ctx.executionPlan))
      return { action: 'rejected', reason: 'research plan disabled or wrong book' };
    if (ctx.executionPlan?.setupLifecycle && !this.setupLifecycle(ctx))
      return {
        action: 'rejected',
        reason: 'setup lifecycle requires the causal paper shadow adapter and pinned source',
      };
    if (ctx.executionPlan?.setupLifecycle) {
      if (
        !Number.isFinite(ev.barTime) ||
        ev.barTime <= 0 ||
        !(ctx.tf in TF_SECONDS) ||
        ev.barTime + TF_SECONDS[ctx.tf] * 1000 > ctx.at
      )
        return { action: 'rejected', reason: 'setup lifecycle requires a confirmed source bar' };
      if (
        ctx.executionPlan.sourceScannerId === PRECISION_NATIVE &&
        ev.authorEntryAt !== ev.barTime + TF_SECONDS[ctx.tf] * 1000
      )
        return { action: 'rejected', reason: 'Precision entry requires its source trade identity' };
      ctx = {
        ...ctx,
        features: {
          ...ctx.features,
          setup_source_bar: ev.barTime,
          ...(ev.authorEntryAt !== undefined ? { setup_author_entry_at: ev.authorEntryAt } : {}),
        },
      };
    }
    if (!ctx.executionPlan && !ctx.policy) ctx = { ...ctx, policy: this.policyForCell(ctx) };
    if (ctx.policy) {
      saveTradePolicy(this.db, ctx.policy);
      const source = this.sourceCodeFor?.(ctx.scannerId);
      if (source && ctx.policy.sourceHash)
        this.db.run(
          'INSERT OR IGNORE INTO scanner_source_versions(hash,source) VALUES(?,?)',
          ctx.policy.sourceHash,
          source,
        );
    }
    const feeConfig = this.configFor(ctx);
    const protection = feeConfig.ethScannerPaper
      ? 'native'
      : ctx.executionPlan
        ? undefined
        : ctx.policy?.reading.entryProtection;
    const auditConfig = configFingerprint(this.cfgRef(), ctx.scannerId, ctx.tf, {
      source: this.sourceHashFor?.(ctx.scannerId) ?? null,
      book: this.book,
      symbol: ctx.symbol,
      ethScannerPaper: feeConfig.ethScannerPaper,
      plan: ctx.executionPlan,
    });
    this.db.run(
      'INSERT OR IGNORE INTO config_fingerprints(fp,parts,first_at) VALUES(?,?,?)',
      auditConfig.fp,
      JSON.stringify(auditConfig.parts),
      this.now(),
    );
    const write = (stage: string, reason: string | null, positionId: number | null = null) =>
      this.db.run(
        'INSERT INTO decision_trace(at,book,signal_id,position_id,scanner_id,symbol,tf,stage,reason,snapshot) VALUES(?,?,?,?,?,?,?,?,?,?)',
        this.now(),
        this.book,
        ctx.signalId,
        positionId,
        ctx.scannerId,
        ctx.symbol,
        ctx.tf,
        stage,
        reason,
        JSON.stringify({
          version: 3,
          entryOrigin: ctx.entryOrigin
            ? { version: 1, source: ctx.entryOrigin, sizeScale: ctx.sizeScale ?? 1 }
            : null,
          policyId: ctx.policy?.id ?? null,
          strategyId: ctx.policy?.strategyId ?? null,
          executionPlan: ctx.executionPlan
            ? {
                id: ctx.executionPlan.id,
                revision: ctx.executionPlan.revision,
                signature: ctx.executionPlan.signature,
              }
            : null,
          configFp: auditConfig.fp,
          signalAt: ctx.at,
          reference: ctx.refPrice,
          side: ev.side,
          atr: ctx.atr ?? null,
          scannerStop: ev.sl ?? null,
          scannerTargets: ev.tp ?? [],
          entryProtection: protection ?? 'inherit',
          quote: this.quotes?.markState?.(ctx.symbol) ?? null,
          market: ctx.market,
          sizeScale: ctx.sizeScale ?? 1,
          feeRatePct: feeConfig.feeRatePct,
          makerFeeRatePct: feeConfig.makerFeeRatePct,
          feeTaxPct: feeConfig.feeTaxPct,
          minRiskFeeRatio: feeConfig.ethScannerPaper ? 0 : this.paper.minRiskFeeRatio,
          ...(feeConfig.ethScannerPaper ? { ethScannerPaper: feeConfig.ethScannerPaper } : {}),
          maxStopLossPct: this.entryPaper(ctx).maxStopLossPct,
          signalBar: ctx.signalBar ?? null,
          offerConfigured: !!this.paper.scalperOffer?.enabled,
          offerEligibility: offerStatus(this.paper),
          sourceHash: this.sourceHashFor?.(ctx.scannerId) ?? null,
        }),
      );
    write('received', null);
    try {
      const agentWait = this.agentRefusal(ctx, ev.side);
      const blocked = this.scannerPaperEntryRefusal(ctx, feeConfig);
      const repeated =
        !blocked &&
        this.book === 0 &&
        feeConfig.ethScannerPaper &&
        ctx.symbol === 'ETHUSD' &&
        ctx.tf === '1m' &&
        this.cfgRef().runtimeProfile === 'eth-scalping'
          ? spentEthEntry(this.db, ctx.scannerId, ev)
          : undefined;
      const decision: EntryDecision = blocked
        ? { action: 'rejected', reason: blocked }
        : repeated
          ? { action: 'ignored', reason: repeated }
          : agentWait
            ? { action: 'rejected', reason: agentWait }
            : this.decideEntry(protectEntry(ev, protection), ctx);
      write(decision.action, decision.reason ?? null, decision.position?.id ?? decision.pendingId ?? null);
      if (decision.action === 'rejected' || decision.action === 'ignored')
        this.recordGatedEntry(ev, ctx, decision.reason ?? decision.action);
      return decision;
    } catch (error) {
      write('error', 'entry processing failed; inspect service log');
      throw error;
    }
  }

  private decideEntry(ev: ScanEvent, ctx: EntryContext): EntryDecision {
    if (
      this.book === 0 &&
      this.paper.reclaimTrials?.some(
        (r) =>
          !r.enabled &&
          r.minSignalBarAtr === undefined &&
          r.scannerId === ctx.scannerId &&
          r.symbol === ctx.symbol &&
          r.tf === ctx.tf,
      )
    )
      return { action: 'rejected', reason: 'reclaim trial disabled' };
    const rule = this.book === 0 ? this.reclaimRule(ctx) : undefined;
    if (!rule) return this.executeEntry(ev, ctx);
    const refuse = (reason: string): ReturnType<PaperEngine['onEntry']> => {
      recordReclaimEvent(this.db, ctx, JSON.stringify(rule), 'refused', ctx.at, reason);
      return { action: 'rejected', reason };
    };
    if (!this.reclaimAvailable(ctx)) return refuse('reclaim trial requires an allocated paper-only cell');
    if (rule.minSignalBarAtr !== undefined) {
      const ratio = expansionRatio(ctx.signalBar, ev.barTime, ctx.atr);
      if (ratio === null || ctx.at < ev.barTime + (TF_SECONDS[ctx.tf] ?? 0) * 1000)
        return refuse('selective reclaim requires the completed signal candle and ATR');
      // Reversals retain the ordinary admission/close order, matching limitWhenFlatOnly in replay.
      if (this.findOpen(ctx.scannerId, ctx.symbol, ctx.tf)) return this.executeEntry(ev, ctx);
      const prior = this.findPending(ctx.scannerId, ctx.symbol, ctx.tf);
      if (prior?.features?.reclaim_trial)
        this.cancelPending(prior.id, 'reclaim setup replaced by fresh signal');
      if (ratio <= rule.minSignalBarAtr) {
        recordReclaimEvent(
          this.db,
          ctx,
          JSON.stringify(rule),
          'ordinary',
          ctx.at,
          `signal range ${ratio.toFixed(2)} ATR; ordinary entry policy`,
        );
        return this.executeEntry(ev, ctx);
      }
      // The research reference is the source candle close; current quotes still enforce passivity.
      ctx = { ...ctx, refPrice: ctx.signalBar!.close };
    }
    if (this.findOpen(ctx.scannerId, ctx.symbol, ctx.tf))
      return { action: 'ignored', reason: 'reclaim trial already holds a position' };
    const previous = this.findPending(ctx.scannerId, ctx.symbol, ctx.tf);
    if (previous) this.cancelPending(previous.id, 'reclaim setup replaced by fresh signal');
    if (this.paper.maxOpenPositions > 0 && this.occupiedSlots() >= this.paper.maxOpenPositions)
      return refuse('max open positions');
    const age = PaperEngine.signalAgeSec(ev, ctx.tf, ctx.at);
    if (this.paper.maxSignalAgeSec > 0 && age > this.paper.maxSignalAgeSec)
      return refuse('stale reclaim signal');
    if (!(ctx.atr && ctx.atr > 0)) return refuse('reclaim setup needs ATR');
    if (this.reclaimCount(ctx, ctx.at).entries >= rule.maxDailyEntries)
      return refuse('reclaim trial daily order limit');
    const cfg = this.configFor(ctx);
    const levels = resolveLevels(
      { side: ev.side!, price: ctx.refPrice, sl: ev.sl, tp: ev.tp, atr: ctx.atr },
      cfg,
      ctx.market.tickSize,
    );
    if ('error' in levels) return refuse(levels.error);
    if (cfg.skipScriptStops && levels.source !== 'atr-fallback')
      return refuse("the scanner's own stop: reclaim trial uses ATR stops");
    const block =
      this.entryBlock?.(ctx.symbol, ctx.at) ??
      this.alignmentBlock(ctx, ev.side!, ctx.at) ??
      this.risk?.gate({ ...ctx, side: ev.side!, price: ctx.refPrice, sl: levels.sl }).reject;
    if (block) return refuse(block);
    const state = createReclaim(
      {
        side: ev.side!,
        at: ctx.at,
        reference: ctx.refPrice,
        atr: ctx.atr,
        stop: levels.sl,
        tick: ctx.market.tickSize,
      },
      rule,
    );
    const id = this.nextId(),
      ruleKey = JSON.stringify(rule);
    const pe: PendingEntry = {
      id,
      ...ctx,
      observation: entryObservation(ev, ctx),
      side: ev.side!,
      signalPrice: ctx.refPrice,
      levels,
      dueAt: ctx.at,
      mlProb: ctx.mlProb ?? null,
      leverageMult: 1,
      features: { ...ctx.features, reclaim_trial: 1 },
      sizeScale: Math.min(ctx.sizeScale ?? 1, rule.sizeScale),
      reclaim: { state, event: ev, context: ctx, ruleKey, checkpoint: { version: 1, at: ctx.at } },
    };
    this.pending.set(id, pe);
    this.auditReclaim(pe, 'setup', ctx.at);
    this.db.run(
      'UPDATE positions SET scanner_id=?,scanner_name=?,symbol=?,tf=?,side=?,entry_price=?,entry_at=?,signal_id=?,fills=? WHERE id=?',
      ctx.scannerId,
      ctx.scannerName,
      ctx.symbol,
      ctx.tf,
      ev.side,
      ctx.refPrice,
      ctx.at,
      ctx.signalId,
      JSON.stringify({ reclaimSetup: pe }),
      id,
    );
    return {
      action: 'pending',
      reason: 'reclaim trial: waiting for completed 1m pullback and reclaim',
      pendingId: id,
    };
  }
  /** Only closed live minutes may advance a setup; tape/partial candles only fill its later order. */
  onClosedMinute(symbol: string, bar: Bar, at = this.now(), historical = false): void {
    if (historical || at < bar.time + 60_000 || at > bar.time + 90_000) return;
    if (!this.decisionActive) {
      if (![...this.pending.values()].some((pe) => pe.symbol === symbol && pe.reclaim)) return;
      // Confirmation, setup replacement, order budget and audit form one transition.
      // A failed write must not advance the in-memory minute or consume the setup.
      try {
        this.commitDecision(() => this.onClosedMinute(symbol, bar, at, historical));
      } catch (e) {
        log.error(`reclaim minute for ${symbol} rolled back: ${String(e)}`);
      }
      return;
    }
    for (const pe of [...this.pending.values()]) {
      if (pe.symbol !== symbol || !pe.reclaim) continue;
      if (!this.reclaimAvailable(pe, pe.reclaim.ruleKey)) {
        this.cancelPending(pe.id, 'reclaim trial disabled or changed');
        continue;
      }
      const r = pe.reclaim,
        before = r.state.phase,
        previousMinute = r.state.last?.time;
      const through = this.configFor(pe).limitFill === 'through';
      if (r.recovery) {
        // Even a recently closed candle cannot place an order if it closed offline.
        if (bar.time + 60_000 <= r.recovery.startedAt || bar.time < nextReclaimMinute(r.state)) continue;
        if (!pe.policy || pe.policy.strategyId !== this.policyForCell(pe).strategyId) {
          this.cancelPending(pe.id, 'reclaim policy changed during restart');
          continue;
        }
        const history = this.reclaimHistory?.(symbol, nextReclaimMinute(r.state), bar.time - 60_000);
        if (history === null) continue; // Original setup deadline remains in housekeeping.
        const recovered = recoverReclaim(
          r.state,
          r.checkpoint!,
          (TF_SECONDS[pe.tf] ?? 0) * 1000,
          bar.time,
          history ?? [],
          through,
        );
        if ('reject' in recovered) {
          this.cancelPending(pe.id, recovered.reject);
          continue;
        }
        r.state = recovered.state;
        delete r.recovery;
        this.auditReclaim(
          pe,
          'recovered',
          at,
          `${recovered.minutes} completed minutes checked; no historical order or fill`,
        );
      }
      const step = advanceReclaim(r.state, bar, at, through);
      if (before === 'pullback' && r.state.phase === 'reclaim') this.auditReclaim(pe, 'pullback', at);
      if (step.kind === 'cancelled') {
        this.cancelPending(pe.id, `reclaim ${step.reason}`);
        continue;
      }
      if (step.kind !== 'placed') {
        if (r.state.last?.time !== previousMinute) {
          r.checkpoint = { version: 1, at };
          this.db.run('UPDATE positions SET fills=? WHERE id=?', JSON.stringify({ reclaimSetup: pe }), pe.id);
        }
        continue;
      }
      this.auditReclaim(pe, 'confirmed', at);
      const rule = this.reclaimRule(pe)!,
        count = this.reclaimCount(pe, at);
      if (count.entries >= rule.maxDailyEntries) {
        this.cancelPending(pe.id, 'reclaim trial daily order limit');
        continue;
      }
      // The unfilled setup is replaced synchronously by an ordinary audited limit.
      this.pending.delete(pe.id);
      this.db.run('DELETE FROM positions WHERE id=?', pe.id);
      const d = this.executeEntry(
        r.event,
        { ...r.context, at, features: pe.features, sizeScale: pe.sizeScale },
        { price: r.state.limit!, expiresAt: at + rule.orderMinutes * 60_000, ruleKey: r.ruleKey },
      );
      if (d.action === 'pending') this.db.kvSet(count.key, { day: count.day, entries: count.entries + 1 });
      this.auditReclaim(
        { ...pe, id: d.pendingId ?? pe.id },
        d.action === 'pending' ? 'ordered' : 'refused',
        at,
        d.reason,
      );
      if (pe.signalId) this.db.updateSignalAction(pe.signalId, `${d.action}:${d.reason ?? ''}`, null);
    }
  }
  private executeEntry(ev: ScanEvent, ctx: EntryContext, planned?: PlannedReclaim): EntryDecision {
    // the market's and the scanner's own rules, so a stop width they ask for is used at entry and
    // then carried on the position for the rest of the trade (decision 43)
    const cfg = this.configFor(ctx);
    const alignment = this.alignmentBlock(ctx, ev.side!, ctx.at);
    if (alignment) return { action: 'rejected', reason: alignment };
    if (
      ctx.sizeScale !== undefined &&
      !(Number.isFinite(ctx.sizeScale) && ctx.sizeScale > 0 && ctx.sizeScale <= 1)
    )
      return { action: 'rejected', reason: 'invalid entry size scale' };
    const exchangeBlock = this.entryBlock?.(ctx.symbol, ctx.at);
    if (exchangeBlock) return { action: 'rejected', reason: exchangeBlock };
    // A signal acted on long after its bar closed could not have been taken at these prices
    // (restarts and deep queues used to replay bar-old signals straight into the book).
    const maxAge = cfg.maxSignalAgeSec ?? 0;
    if (maxAge > 0 && !planned) {
      const age = PaperEngine.signalAgeSec(ev, ctx.tf, ctx.at);
      if (age > maxAge)
        return {
          action: 'rejected',
          reason: `stale signal: bar closed ${age.toFixed(0)}s ago (max ${maxAge}s)`,
        };
    }
    // Opposing legs consume separate slots and full margin. Neither leg becomes
    // a reversal credit, even when the other leg has a close in flight.
    const slotSide = cfg.ethScannerPaper?.independentSides ? ev.side : undefined;
    const existing = this.findOpen(ctx.scannerId, ctx.symbol, ctx.tf, slotSide);
    if (planned && existing) return { action: 'ignored', reason: 'reclaim trial already holds a position' };
    // Reversal policy (decision 77): the replacement must pass every admission check — price, levels, fees,
    // risk gate, size, exposure — with the existing position counted as gone; only then is the existing
    // position closed. A replacement that cannot be admitted leaves the position as it was.
    let replacing: Position | undefined;
    const independentClose = !!existing && this.independentClose(existing);
    const continuationExpiresAt =
      existing && cfg.ethScannerPaper?.executionModel && !planned
        ? this.ethContinuation(existing, ev, ctx, maxAge)
        : undefined;
    const awaitingNativeClose =
      continuationExpiresAt !== undefined ||
      independentClose ||
      (!!existing &&
        this.book === 2 &&
        ctx.executionPlan?.nativeReentryVersion === 1 &&
        this.partial(existing) &&
        this.partialExits.closing(existing));
    if (existing) {
      if (existing.side === ev.side && !ctx.executionPlan?.basket && !awaitingNativeClose)
        return { action: 'ignored', reason: 'already in position' };
      if (!ctx.executionPlan?.basket) {
        if (existing.side !== ev.side && !independentClose) {
          if (!cfg.allowReversal)
            return { action: 'ignored', reason: 'opposite signal while in position (reversal disabled)' };
          const markNow = this.marks.get(existing.symbol) ?? ctx.refPrice;
          if (!reversalAllowed(existing, markNow, cfg)) {
            return {
              action: 'ignored',
              reason: `reversal held: position at ${openR(existing, markNow).toFixed(2)}R, below the ${cfg.reversalMinR}R needed to bank it`,
            };
          }
        }
        replacing = existing;
      }
    }
    const refused = (reason: string): EntryDecision => {
      if (!replacing) return { action: 'rejected', reason };
      // An ETH script exit is delivered independently of the next entry.
      // Report a working close accurately without changing reversal admission.
      const prefix =
        independentClose || this.ethFullClosePending(replacing, ctx.at)
          ? 'replacement refused; independent close retained'
          : awaitingNativeClose
            ? 'native re-entry refused; existing close retained'
            : 'reversal refused, position kept';
      return { action: 'rejected', reason: `${prefix}: ${reason}` };
    };
    let closed: Position | undefined;
    if (this.findPending(ctx.scannerId, ctx.symbol, ctx.tf, slotSide))
      return { action: 'ignored', reason: 'entry already pending' };
    if (cfg.ethScannerPaper?.executionModel && !slotSide) {
      const conflict = opposingEthOrder(this.open.values(), this.pending.values(), ev.side!, replacing?.id);
      if (conflict) return refused(conflict);
    }
    const positionCap = this.positionCap(cfg);
    if (positionCap > 0 && this.occupiedSlots() - (replacing ? 1 : 0) >= positionCap)
      return refused(`max open positions (${positionCap})`);
    // A market entry pays the spread: buy at the ask, sell at the bid when a fresh quote exists.
    // The script's own price is only a reference and is often minutes old by the time we act.
    const le = planned
        ? {
            enabled: true,
            tfs: [ctx.tf],
            books: ['account'] as Array<'account' | 'shadow'>,
            atr: 0,
            bars: (planned.expiresAt - ctx.at) / ((TF_SECONDS[ctx.tf] ?? 1) * 1000),
            atrByTf: undefined,
          }
        : cfg.limitEntry,
      tfMs = (TF_SECONDS[ctx.tf] ?? 0) * 1000;
    if (
      le?.enabled &&
      !replacing &&
      le.tfs.includes(ctx.tf) &&
      le.books.includes(this.book === 0 ? 'account' : 'shadow') &&
      this.limitEntryAllowed?.() === false
    )
      return refused('execution adapter cannot honor resting maker entry; market substitution disabled');
    // Decision 366: the ETH desk rests at the quote, so it needs no ATR to place the order.
    const ethRest = !!cfg.ethScannerPaper?.limitEntry && this.book === 0 && !planned;
    let willRestLimit = !!(
      le?.enabled &&
      !replacing &&
      le.tfs.includes(ctx.tf) &&
      le.books.includes(this.book === 0 ? 'account' : 'shadow') &&
      ((ctx.atr ?? 0) > 0 || ethRest) &&
      tfMs > 0 &&
      (this.limitEntryAllowed?.() ?? true)
    );
    const reference = ev.price && ev.price > 0 ? ev.price : ctx.refPrice;
    const quoted = this.entryPrice(ctx.symbol, ev.side === 'long' ? 'buy' : 'sell', reference, cfg, ctx.at);
    if ('reject' in quoted) return refused(`unpriceable: ${quoted.reject}`);
    // Admit a resting order at its intended price, not at a market price it will never pay.
    const quoteAnchor = willRestLimit && !planned && (ethRest || quoteMakerCell(cfg, ctx));
    if (quoteAnchor && !quoted.quoted)
      return refused('unpriceable: quote-anchored maker entry requires a fresh executable quote');
    const limitReference = quoteAnchor ? quoted.price : reference;
    const limitOffset = le?.atrByTf?.[ctx.tf] ?? le?.atr ?? 0;
    let limitPrice: number | undefined;
    if (willRestLimit) {
      const tick = ctx.market.tickSize;
      if (!(tick > 0)) return refused('maker entry requires a positive tick size');
      limitPrice = passiveMakerPrice(
        ev.side!,
        planned?.price ?? limitReference,
        planned ? 0 : limitOffset,
        ctx.atr ?? 0,
        tick,
        quoted.quoted ? quoted.price : undefined,
      );
      if (!(limitPrice > 0 && Number.isFinite(limitPrice))) return refused('invalid maker entry price');
    }
    let price = limitPrice ?? quoted.price;
    const entryContext: FillContext = { ref: reference, source: quoted.quoted ? 'quote' : 'slippage' };
    const geometry = ctx.executionPlan?.basket
      ? basketLevels(price, ctx.market.tickSize, existing)
      : { sl: ev.sl, tp: ev.tp };
    if (cfg.ethScannerPaper && ev.sl === undefined) return refused('scanner entry did not publish a stop');
    const nativeError = nativeGeometryError(
      ctx.executionPlan?.sourceScannerId ?? ctx.scannerId,
      ev.side!,
      price,
      geometry.sl,
      geometry.tp,
    );
    if (nativeError) return refused(nativeError);
    const levels = resolveLevels(
      { side: ev.side!, price, ...geometry, atr: ctx.atr },
      cfg,
      ctx.market.tickSize,
    );
    if ('error' in levels) return refused(levels.error);
    const roundedNativeError = nativeGeometryError(
      ctx.executionPlan?.sourceScannerId ?? ctx.scannerId,
      ev.side!,
      price,
      levels.sl,
      levels.tp,
    );
    if (roundedNativeError) return refused(roundedNativeError);
    const feeAware = this.feeAwareEligible(ctx, cfg);
    const scannerLevels = feeAware || !!cfg.ethScannerPaper;
    const requiresTargets = feeAware || ctx.policy?.exitMode === 'levels';
    const tick = ctx.market.tickSize;
    if (scannerLevels && !intactNativeLevels(ev.side!, price, ev.sl, ev.tp, tick, levels, requiresTargets))
      return refused('executable price crossed or changed the scanner stop or targets');

    // Decision 146: keep the default account ATR-stop policy except where native stops are explicitly enabled.
    const nativeAllowed = !ctx.executionPlan && ctx.policy?.reading.entryProtection === 'native';
    if (
      (this.book === 0 || ctx.executionPlan?.requireAtrStop) &&
      cfg.skipScriptStops &&
      !nativeAllowed &&
      levels.source !== 'atr-fallback'
    )
      return refused("the scanner's own stop: the account takes only the ATR stop (decision 146)");
    const spread = this.spreadPct(ctx.symbol, cfg, ctx.at);
    const marketFeeErr = this.feeCheck(
      [price, levels.sl, cfg, ctx.symbol, spread, { maker: willRestLimit }],
      ctx,
      'initial-admission',
      true,
    );
    let feeAwareExpiry: number | undefined;
    if (marketFeeErr) {
      // Wait for a genuine reduction in entry commission. The authored stop and
      // targets remain fixed and the order can never pay more than the market quote.
      if (
        !feeAware ||
        willRestLimit ||
        replacing ||
        planned ||
        !quoted.quoted ||
        !(tick > 0) ||
        !(spread > 0) ||
        !this.makerFillBook ||
        this.limitEntryAllowed?.() === false
      )
        return refused(marketFeeErr);
      const closedAt = ev.barTime + tfMs;
      const deadline = Math.min(ctx.at + 60_000, closedAt + (cfg.maxSignalAgeSec || 60) * 1000);
      if (!(closedAt > 0 && tfMs > 0 && closedAt <= ctx.at && deadline > ctx.at + cfg.latencyMs))
        return refused(marketFeeErr);
      const passive = passiveMakerPrice(ev.side!, reference, 0, 0, tick, quoted.price);
      if (!intactNativeLevels(ev.side!, passive, ev.sl, ev.tp, tick, levels)) return refused(marketFeeErr);
      if (
        this.feeCheck(
          [passive, levels.sl, cfg, ctx.symbol, spread, { maker: true }],
          ctx,
          'maker-fallback-admission',
          true,
        )
      )
        return refused(marketFeeErr);
      price = limitPrice = passive;
      feeAwareExpiry = deadline;
      willRestLimit = true;
    }
    // portfolio risk layer: kill switches, position caps, cooldowns, regime filter, drawdown scaling
    let leverageMult = 1;
    if (this.risk) {
      const g = this.risk.gate({
        scannerId: ctx.scannerId,
        symbol: ctx.symbol,
        tf: ctx.tf,
        side: ev.side!,
        price,
        sl: levels.sl,
        atr: ctx.atr,
        at: ctx.at,
        ...(cfg.ethScannerPaper?.skipAtrAndChop ? { skipAtrAndChop: true } : {}),
        replacing: replacing?.id,
      });
      if (g.reject) return refused(`risk ${g.reject}`);
      leverageMult = g.leverageMult;
    }
    let size = this.size(
      price,
      levels.sl,
      ctx.market,
      ev.score ?? ctx.scoreOverride,
      leverageMult,
      replacing?.id,
      {
        scannerId: ctx.scannerId,
        symbol: ctx.symbol,
        tf: ctx.tf,
        at: ctx.at,
        policy: ctx.policy,
        executionPlan: ctx.executionPlan,
      },
      { maker: willRestLimit, quoted: !willRestLimit && quoted.quoted },
      ctx.sizeScale,
    );
    if (size.qty < 1) return refused(size.reason ?? 'size');
    if (
      !willRestLimit &&
      this.cfgRef().execution.mode === 'paper' &&
      (this.limitEntryAllowed?.() ?? true) &&
      (this.book === 0 || !!ctx.executionPlan || !!this.entryMarketQuantity) &&
      this.executableEntryDepth(
        ctx.symbol,
        ev.side!,
        size.qty,
        cfg.latencyMs > 0 || cfg.fillSource === 'tape' ? undefined : ctx.at,
        { ...ctx, price, sl: levels.sl, score: ev.score ?? ctx.scoreOverride },
      ) !== undefined
    ) {
      const plan = depthPlan(
        size,
        price,
        ev.side!,
        (n) =>
          this.executableEntryDepth(
            ctx.symbol,
            ev.side!,
            n,
            cfg.latencyMs > 0 || cfg.fillSource === 'tape' ? undefined : ctx.at,
            { ...ctx, price, sl: levels.sl, score: ev.score ?? ctx.scoreOverride },
          )!,
        (p) =>
          this.size(
            p,
            levels.sl,
            ctx.market,
            ev.score ?? ctx.scoreOverride,
            leverageMult,
            replacing?.id,
            {
              scannerId: ctx.scannerId,
              symbol: ctx.symbol,
              tf: ctx.tf,
              at: ctx.at,
              policy: ctx.policy,
              executionPlan: ctx.executionPlan,
            },
            { quoted: true },
            ctx.sizeScale,
          ),
      );
      if ('reject' in plan) return refused(plan.reject);
      price = plan.price;
      size = plan.size;
      quoted.quoted = true;
      entryContext.source = 'depth';
      entryContext.depth = plan.depth;
      if (levels.tp.some((tp) => (ev.side === 'long' ? price >= tp : price <= tp)))
        return refused('depth price moved past target');
      const valid = resolveLevels(
        { side: ev.side!, price, sl: levels.sl, tp: levels.tp },
        cfg,
        ctx.market.tickSize,
      );
      if ('error' in valid) return refused(`depth price moved past levels (${valid.error})`);
      if (scannerLevels && !intactNativeLevels(ev.side!, price, ev.sl, ev.tp, tick, valid, requiresTargets))
        return refused('depth price crossed or changed the scanner stop or targets');
      const g = this.risk?.gate({
        scannerId: ctx.scannerId,
        symbol: ctx.symbol,
        tf: ctx.tf,
        side: ev.side!,
        price,
        sl: levels.sl,
        atr: ctx.atr,
        at: ctx.at,
        ...(cfg.ethScannerPaper?.skipAtrAndChop ? { skipAtrAndChop: true } : {}),
        replacing: replacing?.id,
      });
      if (g?.reject) return refused(`risk ${g.reject}`);
    }
    // A resting entry takes no liquidity: it is admitted at its own price and checked against fresh depth below.
    if (cfg.ethScannerPaper && entryContext.source !== 'depth' && !(willRestLimit && ethRest))
      return refused('fresh execution depth unavailable');
    const marginBlock = this.scannerMarginRefusal(cfg, size, price, ctx.market.contractValue);
    if (marginBlock) return refused(marginBlock);
    const reserveBlock = this.oppositeHeadroom(cfg, ev.side!, size, price, ctx.market.contractValue, ctx.at);
    if (reserveBlock) return refused(reserveBlock);
    const depthBlock = this.depthRefusal(
      ctx.symbol,
      size.qty,
      ctx.market.contractValue,
      price,
      levels.sl,
      cfg,
      ctx.at,
      willRestLimit,
      { ...ctx, score: ev.score ?? ctx.scoreOverride },
      entryContext,
    );
    if (depthBlock) return refused(depthBlock);
    const fundingBlock = this.fundingEntryBlock?.(
      ctx.symbol,
      ev.side!,
      ctx.tf,
      size.qty * ctx.market.contractValue * price,
      size.riskAmount,
      ctx.at,
    );
    if (fundingBlock) return refused(fundingBlock);
    if (this.risk) {
      const x = this.risk.exposureCheck({
        symbol: ctx.symbol,
        side: ev.side!,
        tf: ctx.tf,
        notional: size.qty * ctx.market.contractValue * price,
        replacing: replacing?.id,
      });
      if (x) return refused(`risk ${x}`);
    }
    const deferReversal =
      Boolean(replacing) &&
      (awaitingNativeClose ||
        this.causal(replacing!) ||
        cfg.fillSource === 'tape' ||
        (cfg.latencyMs ?? 0) > 0);
    if (replacing && !deferReversal) {
      const ref = ev.price && ev.price > 0 ? ev.price : ctx.refPrice;
      const exitQuote = this.marketPrice(
        replacing.symbol,
        replacing.side === 'long' ? 'sell' : 'buy',
        ref,
        cfg,
        ctx.at,
      );
      if (
        !this.applyFills(
          replacing,
          [
            fillExit(
              replacing,
              exitQuote.price,
              replacing.qtyOpen,
              'reversal',
              ctx.at,
              this.configFor(replacing),
              exitQuote.source === 'quote' ? 'quoted' : true,
            ),
          ],
          { ref, source: exitQuote.source },
        )
      )
        return refused('the position to be replaced could not be closed (write failed)');
      closed = replacing;
    }
    // decision 185: on the timeframes named, the entry rests as a maker limit back from the signal price
    if (willRestLimit && (le || feeAwareExpiry !== undefined)) {
      const off = limitOffset;
      const bars = feeAwareExpiry !== undefined ? (feeAwareExpiry - ctx.at) / tfMs : le!.bars;
      const id = this.nextId();
      const pe: PendingEntry = {
        id,
        observation: entryObservation(ev, ctx),
        policy: ctx.policy,
        reservation: this.reservation(size, price, ctx.market.contractValue),
        executionPlan: ctx.executionPlan,
        scannerId: ctx.scannerId,
        scannerName: ctx.scannerName,
        symbol: ctx.symbol,
        tf: ctx.tf,
        side: ev.side!,
        signalPrice: reference,
        levels,
        market: ctx.market,
        at: ctx.at,
        dueAt: ctx.at + Math.max(0, cfg.latencyMs ?? 0),
        signalId: ctx.signalId,
        features: ctx.features,
        mlProb: ctx.mlProb ?? null,
        score: ev.score ?? ctx.scoreOverride,
        leverageMult,
        sizeScale: ctx.sizeScale,
        reclaimRuleKey: planned?.ruleKey,
        limit: {
          price: limitPrice!,
          expiresAt: feeAwareExpiry ?? planned?.expiresAt ?? ctx.at + bars * tfMs,
          atr: ctx.atr ?? 0,
          sl: ev.sl,
          tp: ev.tp,
          bars,
          ...(feeAwareExpiry !== undefined ? { feeAware: true } : {}),
          ...(quoteAnchor ? { quoteAnchor: quoted.price } : {}),
          ...(ethRest ? { ethPaper: true as const } : {}),
        },
      };
      this.pending.set(id, pe);
      this.emit('pending', { type: 'placed', entry: pe }); // decision 190: the tape audit registers the order at once
      this.db.run(
        'UPDATE positions SET scanner_id=?, scanner_name=?, symbol=?, tf=?, side=?, entry_price=?, entry_at=?, signal_id=?, fills=? WHERE id=?',
        pe.scannerId,
        pe.scannerName,
        pe.symbol,
        pe.tf,
        pe.side,
        limitPrice,
        pe.at,
        pe.signalId,
        JSON.stringify({ limitEntry: pe }),
        id,
      );
      const limitDescription =
        feeAwareExpiry !== undefined
          ? `post-only fee fallback, rests ${Math.round((feeAwareExpiry - ctx.at) / 1000)}s`
          : ethRest
            ? `post-only at the quote, rests ${Math.round((bars * tfMs) / 1000)}s`
            : `${off} ATR back from ${quoteAnchor ? 'quote ' : 'signal '}${limitReference}, rests ${bars} bars`;
      this.logInfo(
        `${this.book ? 'INCUBATOR ' : ''}LIMIT ${pe.side.toUpperCase()} ${pe.symbol} ${pe.tf} @ ${limitPrice} (${limitDescription}) [${ctx.scannerId}]`,
      );
      return {
        action: 'pending',
        reason:
          feeAwareExpiry !== undefined
            ? `fee-aware post-only limit at ${limitPrice}`
            : ethRest
              ? `post-only limit at ${limitPrice}, cancelled unfilled after ${Math.round((bars * tfMs) / 1000)} s`
              : planned
                ? `reclaim trial: maker limit at ${limitPrice}, expires in ${Math.round((planned.expiresAt - ctx.at) / 60_000)} minutes`
                : `resting limit at ${limitPrice}, ${off} ATR back${quoteAnchor ? ' from executable quote' : ''}, for ${bars} ${ctx.tf} bars`,
        pendingId: id,
        closed,
      };
    }
    if (awaitingNativeClose || deferReversal || cfg.fillSource === 'tape' || (cfg.latencyMs ?? 0) > 0) {
      // latency model (decision 75: every mode): the order reaches the book latencyMs after the signal and fills at the
      // first price after that — a tape print, or in candles mode the next 1m candle update, or the mark once the feed is quiet
      const id = this.nextId();
      const pe: PendingEntry = {
        id,
        observation: entryObservation(ev, ctx),
        policy: ctx.policy,
        reservation: this.reservation(size, price, ctx.market.contractValue),
        executionPlan: ctx.executionPlan,
        scannerId: ctx.scannerId,
        scannerName: ctx.scannerName,
        symbol: ctx.symbol,
        tf: ctx.tf,
        side: ev.side!,
        signalPrice: price,
        levels,
        market: ctx.market,
        at: ctx.at,
        dueAt: ctx.at + (cfg.latencyMs ?? 0),
        signalId: ctx.signalId,
        features: ctx.features,
        mlProb: ctx.mlProb ?? null,
        score: ev.score ?? ctx.scoreOverride,
        leverageMult,
        sizeScale: ctx.sizeScale,
        ...(deferReversal ? { replacingId: replacing!.id } : {}),
        ...(awaitingNativeClose ? { awaitingNativeClose: true } : {}),
        ...(continuationExpiresAt !== undefined ? { continuationExpiresAt } : {}),
      };
      this.pending.set(id, pe);
      this.db.run(
        'UPDATE positions SET scanner_id=?, scanner_name=?, symbol=?, tf=?, side=?, entry_price=?, entry_at=?, signal_id=?, fills=? WHERE id=?',
        pe.scannerId,
        pe.scannerName,
        pe.symbol,
        pe.tf,
        pe.side,
        price,
        pe.at,
        pe.signalId,
        JSON.stringify({ pending: { dueAt: pe.dueAt, levels }, pendingEntry: pe }),
        id,
      );
      this.logInfo(
        `PENDING ${pe.side.toUpperCase()} ${pe.symbol} @~${price.toFixed(2)} fills at first price after +${cfg.latencyMs ?? 0}ms [${ctx.scannerId}]`,
      );
      return {
        action: 'pending',
        reason: awaitingNativeClose
          ? 'awaiting native close and a fresh entry fill'
          : cfg.fillSource === 'tape'
            ? 'awaiting tape fill'
            : 'awaiting fill after the latency window',
        pendingId: id,
        closed,
      };
    }
    const pos = this.openAt(
      this.nextId(),
      {
        market: ctx.market,
        policy: ctx.policy,
        executionPlan: ctx.executionPlan,
        scannerId: ctx.scannerId,
        scannerName: ctx.scannerName,
        symbol: ctx.symbol,
        tf: ctx.tf,
        side: ev.side!,
        qty: size.qty,
        contractValue: ctx.market.contractValue,
        maintenanceMarginPct: ctx.market.maintenanceMarginPct,
        entryPrice: price,
        at: ctx.at,
        sl: levels.sl,
        tp: levels.tp,
        riskAmount: size.riskAmount,
        levelsSource: levels.source,
        signalId: ctx.signalId,
        leverage: size.leverage,
        marginLeverage: size.marginLeverage,
        features: ctx.features,
        mlProb: ctx.mlProb ?? null,
        quoted: quoted.quoted,
        scannerTag: ctx.scannerId,
        entryReview: reviewEntry({
          side: ev.side!,
          tf: ctx.tf,
          signalAt: ctx.at,
          at: ctx.at,
          signalBar: ctx.signalBar,
          bars: [],
        }),
      },
      cfg,
      entryContext,
    );
    return { action: closed ? 'reversed' : 'opened', position: pos, closed };
  }

  /**
   * Decision 144: the leverage the cell's shadow record asks for under margin sizing. The record is the scanner's last
   * closed shadow trades on the same market and timeframe, net of fees, closed before `at`.
   */
  cellLeverage(
    cell: { scannerId: string; symbol: string; tf: string; at: number; policy?: TradePolicy },
    cfg: PaperConfig,
  ): { leverage: number; avgR: number | null; n: number } {
    const m = cfg.marginLeverage ?? {
      base: 5,
      strong: 20,
      weak: 5,
      strongAboveR: 0.05,
      weakBelowR: -0.05,
      minTrades: 5,
      lookback: 30,
    };
    const policy = cell.policy ?? this.policyForCell(cell);
    const rows = qualifiedEvidence(this.db, cell, policy, {
      ...(cfg.ethScannerPaper ? { book: 0 } : {}),
      at: cell.at,
      limit: m.lookback,
    });
    return recordLeverage(
      rows.map((x) => x.r),
      m,
    );
  }

  private marginAllocation(cfg: PaperConfig, cell?: Parameters<PaperEngine['cellLeverage']>[0]) {
    const wantedLeverage =
      cfg.sizingMode === 'margin' && cell ? this.cellLeverage(cell, cfg).leverage : undefined;
    const bounds = cfg.ethScannerPaper;
    const paper =
      bounds && wantedLeverage === bounds.maxLeverage && wantedLeverage > bounds.minLeverage
        ? { ...cfg, marginPerTrade: bounds.maxMarginUsd }
        : cfg;
    return { wantedLeverage, paper };
  }

  /** Deployable single-entry size for shadow liquidity checks, independent of occupied account slots. */
  previewDepthQuantity(req: {
    symbol: string;
    tf: string;
    scannerId: string;
    price: number;
    sl: number;
    market: MarketInfo;
    score?: number;
    at: number;
    maker?: boolean;
  }): number {
    const allocation = this.marginAllocation(this.policyForCell(req).sizing, req);
    const cfg = this.scaledCfg(this.risk?.leverageMult?.() ?? 1, allocation.paper);
    const equity = this.equity();
    const { wantedLeverage } = allocation;
    return sizeContracts(
      req.price,
      req.sl,
      {
        equity,
        availableMargin: equity,
        contractValue: req.market.contractValue,
        tickSize: req.market.tickSize,
        maintenanceMarginPct: req.market.maintenanceMarginPct,
        maxLeverage: req.market.maxLeverage,
        cfg,
        wantedLeverage,
        entryExecution: { maker: req.maker },
      },
      0,
      req.score,
    ).qty;
  }

  private size(
    price: number,
    sl: number,
    market: MarketInfo,
    score: number | undefined,
    leverageMult: number,
    replacing?: number,
    cell?: {
      scannerId: string;
      symbol: string;
      tf: string;
      at: number;
      policy?: TradePolicy;
      executionPlan?: ExecutionPlanSnapshot;
    },
    entryExecution?: EntryExecution,
    sizeScale = 1,
  ) {
    const sizing =
      cell?.policy?.sizing ?? cell?.executionPlan?.paper ?? (cell ? this.entryPaper(cell) : this.paper);
    const allocation = cell?.executionPlan ? undefined : this.marginAllocation(sizing, cell);
    const cfg = this.scaledCfg(leverageMult, allocation?.paper ?? sizing);
    if (cell?.executionPlan?.basket) {
      const held = this.findOpen(cell.scannerId, cell.symbol, cell.tf);
      const error = basketRefusal(held, price, Infinity);
      const sl = basketLevels(price, market.tickSize, held).sl;
      const budget = basketSizing(cfg, cell.executionPlan.referenceEquity, sl, held);
      if (error || !budget || (held && this.exitExecution.active(held.id)))
        return {
          qty: 0,
          riskAmount: 0,
          leverage: 0,
          marginLeverage: 0,
          reason: error ?? 'basket: aggregate risk or margin budget exhausted',
        };
      if (cell.executionPlan.basketAccountingVersion === 2)
        return sizeBasketEntry(
          price,
          sl,
          {
            equity: cell.executionPlan.referenceEquity,
            availableMargin: cell.executionPlan.referenceEquity,
            contractValue: market.contractValue,
            tickSize: market.tickSize,
            maintenanceMarginPct: market.maintenanceMarginPct,
            maxLeverage: market.maxLeverage,
            cfg,
            wantedLeverage: cfg.marginLeverage?.base,
            entryExecution,
          },
          held,
        );
      return sizeContracts(
        price,
        sl,
        {
          equity: cell.executionPlan.referenceEquity,
          availableMargin: cell.executionPlan.referenceEquity,
          contractValue: market.contractValue,
          tickSize: market.tickSize,
          maintenanceMarginPct: market.maintenanceMarginPct,
          maxLeverage: market.maxLeverage,
          cfg: budget,
          wantedLeverage: cfg.marginLeverage?.base,
          entryExecution,
        },
        0,
        score,
      );
    }
    if (cell?.executionPlan)
      return sizeContracts(
        price,
        sl,
        {
          equity: cell.executionPlan.referenceEquity,
          availableMargin: cell.executionPlan.referenceEquity,
          contractValue: market.contractValue,
          tickSize: market.tickSize,
          maintenanceMarginPct: market.maintenanceMarginPct,
          maxLeverage: market.maxLeverage,
          cfg,
          wantedLeverage: cfg.marginLeverage?.base,
          entryExecution,
        },
        0,
        score,
      );
    const wantedLeverage = allocation?.wantedLeverage;
    // Shadow cells are independent experiments with a fixed reference purse. Summing their
    // synthetic positions lets one market consume another's margin/leverage ceiling and
    // starves both new entries and deferred fills. Only the account shares portfolio capital.
    const portfolio =
      this.book === 0 && cfg.ethScannerPaper?.executionModel ? this.ethPortfolio(replacing) : undefined;
    const others =
      this.book === 2 || portfolio ? [] : [...this.open.values()].filter((p) => p.id !== replacing);
    const reservations =
      this.book === 0 && !portfolio
        ? [...this.pending.values()]
            .filter((p) => p.replacingId !== replacing || replacing === undefined)
            .map((p) => p.reservation)
            .filter((r): r is NonNullable<PendingEntry['reservation']> => !!r)
        : [];
    const openNotional =
      others.reduce((a, p) => a + notionalOf(p), 0) + reservations.reduce((a, r) => a + r.notional, 0);
    const reservedMargin =
      others.reduce((a, p) => a + notionalOf(p) / (p.marginLeverage || p.leverage || cfg.maxLeverage), 0) +
      reservations.reduce((a, r) => a + r.margin, 0);
    const wallet =
      portfolio?.wallet ?? (this.book === 0 ? this.initialEquity + this.realizedPnl() : this.initialEquity);
    // Decision 365: a frame's lane only narrows the wallet. It never lends one frame another's share.
    const lane =
      portfolio && cell && isEthScalpCell(cell) && this.ethFrameLanes()
        ? this.ethFrameLane(cell.tf, replacing)
        : undefined;
    const laneBinds = !!lane && lane.available < portfolio!.available;
    const sized = sizeContracts(
      price,
      sl,
      {
        equity: this.equity(),
        availableMargin: laneBinds ? lane.available : (portfolio?.available ?? wallet - reservedMargin),
        contractValue: market.contractValue,
        tickSize: market.tickSize,
        maintenanceMarginPct: market.maintenanceMarginPct,
        maxLeverage: market.maxLeverage,
        cfg,
        wantedLeverage,
        entryExecution,
        sizeScale,
      },
      portfolio?.committedNotional ?? openNotional,
      score,
    );
    if (!laneBinds || lane.available >= (cfg.ethScannerPaper?.minMarginUsd ?? 0)) return sized;
    const laneLimit =
      cell!.tf +
      ' margin lane is full (' +
      lane.committed.toFixed(2) +
      ' of its ' +
      lane.cap.toFixed(2) +
      ' USD share committed)';
    return {
      ...sized,
      laneLimit,
      ...(sized.qty < 1 && /margin/.test(sized.reason ?? '') ? { reason: laneLimit } : {}),
    };
  }

  private oppositeHeadroom(
    cfg: PaperConfig,
    side: Position['side'],
    size: ReturnType<typeof sizeContracts>,
    price: number,
    contractValue: number,
    at: number,
  ) {
    if (!cfg.ethScannerPaper?.reserveOpposite || !this.independentEthSides()) return null;
    const sides = new Set<Position['side']>();
    for (const p of this.open.values()) if (p.symbol === 'ETHUSD' && p.qtyOpen > 0) sides.add(p.side);
    // fillPending removes its own reservation before sizing.
    for (const p of this.pending.values()) if (p.symbol === 'ETHUSD' && p.reservation) sides.add(p.side);
    if (sides.size !== 1 || !sides.has(side)) return null;
    const quote = this.marketPrice('ETHUSD', side === 'short' ? 'buy' : 'sell', 0, cfg, at);
    return oppositeTicketRefusal(
      cfg,
      side,
      sides,
      this.ethPortfolio().available,
      { qty: size.qty, price, contractValue, leverage: size.marginLeverage },
      quote.price,
    );
  }

  private scannerMarginRefusal(
    cfg: PaperConfig,
    size: ReturnType<typeof sizeContracts>,
    price: number,
    contractValue: number,
  ): string | null {
    const bounds = cfg.ethScannerPaper;
    if (!bounds) return null;
    const used = (size.qty * price * contractValue) / size.marginLeverage;
    if (bounds.wholeContractBounds) {
      if (used > bounds.maxMarginUsd + 1e-8)
        return `contract size exceeds the $${bounds.maxMarginUsd} scanner maximum`;
      if (used >= bounds.minMarginUsd - 1e-8) return null;
    } else if (
      size.qty >= Math.floor((bounds.minMarginUsd * size.marginLeverage) / (price * contractValue))
    ) {
      return null;
    }
    return (
      size.laneLimit ?? `risk or available margin cannot fund the $${bounds.minMarginUsd} scanner minimum`
    );
  }

  private capReserved(pe: PendingEntry, size: ReturnType<typeof sizeContracts>) {
    if (!pe.reservation || size.qty <= pe.reservation.qty) return size;
    const ratio = pe.reservation.qty / size.qty;
    return {
      ...size,
      qty: pe.reservation.qty,
      riskAmount: size.riskAmount * ratio,
      leverage: size.leverage * ratio,
    };
  }
  private reservation(
    size: ReturnType<typeof sizeContracts>,
    price: number,
    cv: number,
  ): NonNullable<PendingEntry['reservation']> {
    const notional = size.qty * price * cv;
    return {
      qty: size.qty,
      notional,
      margin: notional / (size.marginLeverage || size.leverage || 1),
      riskAmount: size.riskAmount,
    };
  }

  private openAt(
    id: number,
    p: Omit<Parameters<typeof openPosition>[0], 'id' | 'cfg' | 'bt' | 'lastPriceBar'> & {
      market: MarketInfo;
      scannerTag: string;
      policy?: TradePolicy;
      executionPlan?: ExecutionPlanSnapshot;
      entryReview?: ReturnType<typeof reviewEntry>;
    },
    cfg: PaperConfig,
    context: FillContext,
    marketQty?: number,
  ): Position {
    // `quoted` entries already crossed the real spread; openPosition adds depth impact only
    const pos = openPosition({ ...p, id, cfg, bt: false, lastPriceBar: this.priceBars.get(p.symbol) });
    if (p.executionPlan?.basket) {
      const held = this.findOpen(p.scannerId, p.symbol, p.tf);
      const refused = basketRefusal(held, pos.entryPrice, p.features!.basket_signal_bar);
      if (refused) throw Error(refused);
      pos.fills[0].planEventId = p.features?.plan_event_id;
      if (held) return this.addBasket(held, pos, p.market, p.features!.basket_signal_bar, context);
      pos.basket = {
        version: 1,
        entries: 1,
        lastEntry: pos.entryPrice,
        lowestEntry: pos.entryPrice,
        marginUsed: (pos.entryPrice * pos.qty * pos.contractValue) / pos.marginLeverage!,
        lastSignalBar: p.features!.basket_signal_bar,
      };
      const geometry = basketLevels(pos.entryPrice, p.market.tickSize);
      pos.sl = pos.slOriginal = geometry.sl;
      pos.tp = geometry.tp;
      pos.legs = [pos.qty];
      pos.tpHit = [false];
      pos.riskAmount = (pos.entryPrice - pos.sl) * pos.qty * pos.contractValue;
      if (p.executionPlan.basketAccountingVersion === 2) {
        pos.riskAmount = basketStopRisk(
          cfg,
          pos.sl,
          pos.qty,
          pos.contractValue,
          pos.entryPrice * pos.qty * pos.contractValue,
          pos.fees,
        );
        if (
          pos.riskAmount > (p.executionPlan.referenceEquity * cfg.maxStopLossPct!) / 100 + 1e-8 ||
          pos.basket.marginUsed > 50 + 1e-8
        )
          throw Error('basket fill exceeds aggregate cost or margin budget');
      }
    }
    pos.executionPlan = p.executionPlan;
    pos.policy = p.policy;
    try {
      const f = configFingerprint(this.cfgRef(), pos.scannerId, pos.tf, {
        source: this.sourceHashFor?.(pos.scannerId) ?? null,
        book: this.book,
        symbol: pos.symbol,
        ethScannerPaper: pos.policy?.paper.ethScannerPaper,
        plan: p.executionPlan,
      });
      pos.configFp = f.fp;
      // decision 190: the full settings behind a fingerprint, kept once, so a hash can always be explained
      if (!this.fpSeen.has(f.fp)) {
        this.fpSeen.add(f.fp);
        this.db.run(
          'INSERT OR IGNORE INTO config_fingerprints(fp, parts, first_at) VALUES (?,?,?)',
          f.fp,
          JSON.stringify(f.parts),
          this.now(),
        );
      }
    } catch {
      /* a trade without a fingerprint is still a trade */
    }
    // the position, its entry fill and the signal's outcome commit together; events go out only after the commit
    // (decision 77: a crash between the writes used to leave a position without its order, or a signal pointing nowhere)
    this.db.transaction(() => {
      if (this.causal(pos))
        this.exitExecution.register(
          pos,
          marketQty ?? (pos.executionPlan ? pos.qty : (this.exitQuantity?.(pos, p.market) ?? pos.qty)),
        );
      this.persistFill(pos, pos.fills[0], context);
      if (pos.basket) this.recordBasketEntry(pos, pos.fills[0], context);
      this.persist(pos);
      this.consumeEntryDepth(pos, context);
      recordFillBudget(this.db, pos, this.book, cfg);
      if (p.entryReview) recordEntryReview(this.db, pos, this.book, p.entryReview);
      recordEntryExecution(
        this.db,
        pos,
        this.book,
        cfg,
        context.source,
        this.quotes?.markState?.(pos.symbol),
      );
      recordEntryFillEvidence(this.db, pos, this.book, context.source, context.ref, context);
      if (pos.features?.reclaim_trial)
        recordReclaimEvent(this.db, pos, JSON.stringify(this.reclaimRule(pos)), 'filled', pos.entryAt);
      if (pos.signalId) this.db.updateSignalAction(pos.signalId, 'opened', pos.id);
    });
    this.open.set(id, pos);
    this.emit('order', orderOf(pos, pos.fills[0])); // the fill precedes the open position (executor: entry before bracket)
    this.emit('position', { type: 'opened', position: pos });
    this.recordEquity(true);
    this.logInfo(
      `${this.book ? 'INCUBATOR ' : ''}OPEN ${pos.side.toUpperCase()} ${pos.symbol} x${pos.qty} @ ${pos.entryPrice.toFixed(2)} ${pos.leverage.toFixed(1)}x sl ${pos.sl} tp ${pos.tp.join('/')} liq ${pos.liqPrice?.toFixed(1) ?? '-'} [${p.scannerTag}]`,
    );
    return pos;
  }

  private recordBasketEntry(pos: Position, fill: Fill, context: FillContext) {
    const cfg = this.configFor(pos);
    // The first-entry diagnostic tables remain immutable. Every leg has its own
    // order-keyed evidence here, not a later quote or the basket's average price.
    const audit = entryFillAudit(
      pos,
      fill,
      cfg,
      context.source,
      context.ref,
      context,
      this.quotes?.markState?.(pos.symbol),
    );
    this.db.run(
      'INSERT INTO paper_basket_entries VALUES(?,?,?,?,?,?,?,?,?)',
      pos.id,
      pos.basket!.entries,
      fill.at,
      fill.qty,
      fill.price,
      fill.fee,
      pos.basket!.lastSignalBar,
      fill.planEventId ?? null,
      JSON.stringify({ ...context, audit, budget: fillBudget(pos, cfg) }),
    );
  }
  private addBasket(
    held: Position,
    leg: Position,
    market: MarketInfo,
    bar: number,
    context: FillContext,
  ): Position {
    if (!this.decisionActive || !held.basket || !this.partial(held))
      throw Error('basket addition requires atomic shadow execution');
    const fill = leg.fills[0],
      cfg = this.configFor(held),
      qty = held.qty + leg.qty;
    const price = (held.entryPrice * held.qty + leg.entryPrice * leg.qty) / qty;
    const sl = basketLevels(leg.entryPrice, market.tickSize, held).sl;
    // Recheck at the actual fill price; never repair an over-budget fill by booking it first.
    const budget = basketSizing(cfg, held.executionPlan!.referenceEquity, sl, held);
    const stopFill = slip(sl, 'sell', cfg, sl * leg.qty * leg.contractValue);
    const loss =
      (leg.entryPrice - stopFill) * leg.qty * leg.contractValue +
      fill.fee +
      feeFor(stopFill, leg.qty, leg.contractValue, cfg);
    if (
      !budget ||
      loss > (held.executionPlan!.referenceEquity * budget.maxStopLossPct!) / 100 + 1e-8 ||
      (leg.entryPrice * leg.qty * leg.contractValue) / leg.marginLeverage! > budget.marginPerTrade! + 1e-8
    )
      throw Error('basket fill exceeds reserved margin');
    const aggregateRisk = basketStopRisk(
      cfg,
      sl,
      qty,
      held.contractValue,
      price * qty * held.contractValue,
      held.fees + fill.fee,
      held.realizedPnl,
    );
    if (
      held.executionPlan!.basketAccountingVersion === 2 &&
      aggregateRisk > (held.executionPlan!.referenceEquity * cfg.maxStopLossPct!) / 100 + 1e-8
    )
      throw Error('basket fill exceeds aggregate stop cost budget');
    held.basket = {
      ...held.basket,
      entries: held.basket.entries + 1,
      lastEntry: leg.entryPrice,
      lowestEntry: Math.min(held.basket.lowestEntry, leg.entryPrice),
      marginUsed:
        held.basket.marginUsed + (leg.entryPrice * leg.qty * leg.contractValue) / leg.marginLeverage!,
      lastSignalBar: bar,
    };
    held.qty = held.qtyOpen = qty;
    held.entryPrice = price;
    held.sl = held.slOriginal = sl;
    held.tp = [roundTick(price * 1.04, market.tickSize)];
    held.legs = [qty];
    held.tpHit = [false];
    held.marginLeverage = (price * qty * held.contractValue) / held.basket.marginUsed;
    held.leverage = (price * qty * held.contractValue) / held.executionPlan!.referenceEquity;
    held.liqPrice = liquidationPrice('long', price, held.marginLeverage, cfg, held.maintenanceMarginPct);
    held.riskAmount = (price - sl) * qty * held.contractValue;
    held.fees += fill.fee;
    held.fills.push(fill);
    if (held.executionPlan!.basketAccountingVersion === 2) held.riskAmount = aggregateRisk;
    // Excursions before a cost-basis change cannot be reinterpreted under the new risk distance.
    held.peakR = 0;
    held.worstR = 0;
    held.peakAt = fill.at;
    held.worstAt = fill.at;
    this.peakSeen.set(held.id, 0);
    this.db.run("DELETE FROM positions WHERE id=? AND status='pending' AND bt=2", leg.id);
    this.db.run(
      'UPDATE paper_execution_positions SET market_qty=?,desired_stop=NULL,ack_at=NULL,queued_stop=NULL,queued_ack_at=NULL,stop_active_at=? WHERE position_id=? AND book=2',
      qty,
      fill.at,
      held.id,
    );
    this.db.run('INSERT OR REPLACE INTO paper_stop_amendments VALUES(?,?,?)', held.id, fill.at, sl);
    this.persistFill(held, fill, context);
    this.recordBasketEntry(held, fill, context);
    this.persist(held);
    recordFillBudget(this.db, held, this.book, cfg, 'basket-add');
    this.emit('order', orderOf(held, fill));
    this.emit('position', { type: 'updated', position: held });
    this.recordPath(
      held,
      leg.entryPrice,
      fill.at,
      'basket add',
      'confirmed addition; shared bracket recalculated',
    );
    return held;
  }

  private partialMakerModel(pe: PendingEntry) {
    // An ETH Paper limit fills whole or not at all: a slice could sit below the desk's minimum margin.
    if (pe.limit?.ethPaper) return false;
    return (
      tickDepthMaker(this.makerModel(pe)) ||
      (this.causalExits &&
        this.cfgRef().execution.mode === 'paper' &&
        !this.executionIntent &&
        (this.makerTape(pe) || this.configFor(pe).fillSource === 'tape'))
    );
  }
  private makerModel(pe: PendingEntry): ExecutionPlanSnapshot['makerFill'] {
    return pe.limit?.feeAware ? 'tick-depth-v1' : pe.executionPlan?.makerFill;
  }
  makerFillBook?: (symbol: string, at: number, model?: ExecutionPlanSnapshot['makerFill']) => ExitBook | null;
  needsMakerBook(symbol: string, at: number, model: ExecutionPlanSnapshot['makerFill']): boolean {
    for (const pe of this.pending.forSymbol(symbol))
      if (
        pe.symbol === symbol &&
        this.makerModel(pe) === model &&
        pe.limit &&
        !pe.makerArrival &&
        at >= pe.dueAt &&
        at < pe.limit.expiresAt
      )
        return true;
    return false;
  }
  private makerTape(pe: PendingEntry, cfg = this.configFor(pe)) {
    if (this.cfgRef().execution.mode !== 'paper' || this.executionIntent) return false;
    if (pe.limit?.feeAware) return this.feeAwareEligible(pe, cfg);
    // Fresh public prints only, never a candle's low or high.
    if (pe.limit?.ethPaper) return this.book === 0;
    if (pe.executionPlan?.makerFill) return this.book === 2 && tickDepthMaker(pe.executionPlan.makerFill);
    return !!cfg.makerTapeCells?.length && makerTapeCell(cfg, pe);
  }
  /** A post-only arrival is acknowledged only from a fresh book after configured latency. */
  observeMakerBook(
    symbol: string,
    book: ExitBook | null,
    at = this.now(),
    model?: ExecutionPlanSnapshot['makerFill'],
  ) {
    // Rollback restores the map; iterate a snapshot so a failed write cannot loop forever.
    for (const pe of this.pending.forSymbol(symbol)) {
      if (model !== undefined && this.makerModel(pe) !== model) continue;
      if (
        pe.symbol !== symbol ||
        !tickDepthMaker(this.makerModel(pe)) ||
        !this.makerTape(pe) ||
        pe.makerArrival ||
        !pe.limit ||
        at < pe.dueAt ||
        at >= pe.limit.expiresAt ||
        !book ||
        book.receivedAt < pe.dueAt
      )
        continue;
      const depth = makerDepthEvidence(book, at, 1, pe.market.contractValue);
      if (!depth) continue;
      const passive =
        pe.side === 'long'
          ? pe.limit.price < Math.min(...depth.asks.map((l) => l.price))
          : pe.limit.price > Math.max(...depth.bids.map((l) => l.price));
      if (!passive) {
        this.cancelPending(pe.id, 'post-only maker would cross at observed arrival');
        continue;
      }
      try {
        this.commitWithCheckpoint(
          () => {
            pe.makerArrival = { at, depth };
            this.db.run(
              "UPDATE positions SET fills=? WHERE id=? AND status='pending'",
              JSON.stringify({ limitEntry: pe }),
              pe.id,
            );
          },
          undefined,
          pe,
        );
      } catch (error) {
        log.error(`maker arrival #${pe.id} rolled back: ${String(error)}`);
      }
    }
  }

  /** Decision 185: whether prices between `low` and `high` filled a resting limit (through it, or touching it, per `limitFill`). */
  private limitTouched(pe: PendingEntry, low: number, high: number): boolean {
    const L = pe.limit!.price,
      through = (this.configFor(pe).limitFill ?? 'through') === 'through';
    return pe.side === 'long' ? (through ? low < L : low <= L) : through ? high > L : high >= L;
  }

  /** Decision 185: fill a resting limit at its own price as a maker; levels from the fill, every gate asked again. */
  private fillLimit(
    pe: PendingEntry,
    at: number,
    eventAt: number,
    observation: LimitFillObservation['trigger'],
    printId?: string | number,
  ): Position | null {
    const hold = this.paperOnlyRefusal(pe);
    if (hold) {
      this.cancelPending(pe.id, hold);
      return null;
    }
    const ethLive = ethScannerPaperFor(this.cfgRef(), pe, this.book);
    if (ethLive ? !pe.limit?.ethPaper || !ethLive.limitEntry?.frames.includes(pe.tf) : pe.limit?.ethPaper) {
      this.cancelPending(pe.id, 'ETH scanner Paper policy replaced the resting entry');
      return null;
    }
    if (tickDepthMaker(this.makerModel(pe)) && (!this.makerTape(pe) || !this.causalExits)) {
      this.cancelPending(pe.id, 'partial maker model unavailable outside paper tape execution');
      return null;
    }
    const partial = this.partialMakerModel(pe) && observation.kind === 'trade',
      strict = tickDepthMaker(this.makerModel(pe)),
      held = this.open.get(pe.id);
    const key =
      observation.kind === 'trade' ? makerPrintKey(eventAt, observation.price, observation.qty, printId) : '';
    const available =
      partial && observation.kind === 'trade'
        ? this.partialMaker.available(pe.id, pe.symbol, key, observation.qty)
        : 0;
    if (
      partial &&
      (!available ||
        observation.kind !== 'trade' ||
        (strict && (!pe.makerArrival || eventAt < pe.makerArrival.at)))
    )
      return null;
    this.pending.delete(pe.id);
    // the scanner's and the market's own stop and exit rules, as at entry (decision 190: the global ones were used)
    const cfg = this.configFor(pe),
      L = pe.limit!;
    const cancel = (reason: string) => {
      if (held && pe.makerPartial) {
        this.pending.set(pe.id, pe);
        this.cancelPending(pe.id, reason);
        return null;
      }
      this.auditReclaim(pe, 'cancelled', at, reason);
      this.db.run('DELETE FROM positions WHERE id=?', pe.id);
      if (pe.signalId) this.db.updateSignalAction(pe.signalId, `rejected:${reason}`, null);
      this.logInfo(`LIMIT ${pe.symbol} cancelled: ${reason} [${pe.scannerId}]`);
      this.emit('pending', { type: 'cancelled', id: pe.id, reason });
      return null;
    };
    if (
      pe.features?.copy_pilot &&
      (!this.cfgRef().incubator.mirror?.enabled ||
        !this.cfgRef().incubator.mirror?.pilot ||
        this.cfgRef().execution.mode !== 'paper')
    )
      return cancel('copy pilot disabled');
    if (pe.features?.reclaim_trial && !this.reclaimAvailable(pe, pe.reclaimRuleKey))
      return cancel('reclaim trial disabled or changed');
    if (!this.planEnabled(pe.executionPlan)) return cancel('research plan disabled');
    if (pe.executionPlan?.basket) {
      const held = this.findOpen(pe.scannerId, pe.symbol, pe.tf);
      if (
        this.cfgRef().execution.mode !== 'paper' ||
        this.book !== 2 ||
        this.executionIntent ||
        !this.causalExits ||
        (pe.features?.basket_parent !== undefined && held?.id !== pe.features.basket_parent)
      )
        return cancel('basket: parent closed or paper adapter unavailable');
      if (held && this.exitExecution.active(held.id)) return cancel('basket: exit already requested');
    }
    if (pe.limit && this.limitEntryAllowed?.() === false)
      return cancel('execution adapter cannot honor resting maker entry');
    if (L.ethPaper) {
      // The same vetoes a market entry meets at its fill (decision 366).
      const blocked = this.scannerPaperEntryRefusal(pe, cfg);
      if (blocked) return cancel(blocked);
      if (!cfg.ethScannerPaper?.limitEntry)
        return cancel('ETH scanner Paper policy replaced the resting entry');
      if (observation.kind !== 'trade') {
        // Only a public print can fill it; anything else leaves the order resting.
        this.pending.set(pe.id, pe);
        return null;
      }
      if (cfg.ethScannerPaper.independentSides) {
        if (this.findOpen(pe.scannerId, pe.symbol, pe.tf, pe.side))
          return cancel('ETH position already open on this side');
      } else {
        const conflict = opposingEthOrder(this.open.values(), this.pending.values(), pe.side, undefined);
        if (conflict) return cancel(conflict);
      }
    }
    const alignment = this.alignmentBlock(pe, pe.side, at);
    if (alignment) return cancel(alignment);
    // decision 190: expiry is part of the fill, judged on the exchange's event time; a message that arrives more than
    // LIMIT_LATE_MS after its event is too late to act on, whatever the scheduler did in between
    if (eventAt >= L.expiresAt)
      return cancel(
        `no fill: the limit lapsed at ${new Date(L.expiresAt).toISOString()} before price came back to ${L.price}`,
      );
    if (at - eventAt > LIMIT_LATE_MS)
      return cancel(
        `no fill: the price update arrived ${Math.round((at - eventAt) / 1000)}s after its event`,
      );
    const exchangeBlock = this.entryBlock?.(pe.symbol, at);
    if (exchangeBlock) {
      if (transientTradingBlock(exchangeBlock)) {
        this.pending.set(pe.id, pe);
        return null;
      }
      return cancel(exchangeBlock);
    }
    if (this.makerTape(pe)) {
      const quote = this.entryPrice(pe.symbol, pe.side === 'long' ? 'buy' : 'sell', L.price, cfg, at);
      if ('reject' in quote) return cancel(`unpriceable maker observation: ${quote.reject}`);
    }
    const levels = resolveLevels(
      { side: pe.side, price: L.price, sl: L.sl, tp: L.tp, atr: L.atr },
      cfg,
      pe.market.tickSize,
    );
    if ('error' in levels) return cancel(`limit filled past its levels (${levels.error})`);
    if (L.feeAware && !intactNativeLevels(pe.side, L.price, L.sl, L.tp ?? [], pe.market.tickSize, levels))
      return cancel('scanner stop or targets changed before maker fill');
    if (
      L.ethPaper &&
      !intactNativeLevels(
        pe.side,
        L.price,
        L.sl,
        L.tp ?? [],
        pe.market.tickSize,
        levels,
        pe.policy?.exitMode === 'levels',
      )
    )
      return cancel('limit price crossed or changed the scanner stop or targets');
    // a maker entry crosses no spread; the exit still pays it, as checkRiskVsFees counts
    const feeErr = this.feeCheck(
      [
        L.price,
        levels.sl,
        cfg,
        pe.symbol,
        this.spreadPct(pe.symbol, cfg, at),
        {
          maker: true,
        },
      ],
      pe,
      'maker-fill-refusal',
    );
    if (feeErr) return cancel(feeErr);
    const positionCap = this.positionCap(cfg);
    if (positionCap > 0 && this.open.size - (held ? 1 : 0) >= positionCap)
      return cancel(`max open positions (${positionCap})`);
    let leverageMult = pe.leverageMult;
    if (this.risk) {
      const g = this.risk.gate({
        scannerId: pe.scannerId,
        symbol: pe.symbol,
        tf: pe.tf,
        side: pe.side,
        price: L.price,
        sl: levels.sl,
        at,
        ...(cfg.ethScannerPaper?.skipAtrAndChop ? { skipAtrAndChop: true } : {}),
        replacing: held?.id,
      });
      if (g.reject) return cancel(`risk ${g.reject}`);
      leverageMult = g.leverageMult;
    }
    let size = this.size(
      L.price,
      levels.sl,
      pe.market,
      pe.score,
      leverageMult,
      held?.id,
      {
        scannerId: pe.scannerId,
        symbol: pe.symbol,
        tf: pe.tf,
        at,
        policy: pe.policy,
        executionPlan: pe.executionPlan,
      },
      { maker: true },
      pe.sizeScale,
    );
    if (held) {
      const qty = Math.max(0, size.qty - held.qty),
        ratio = qty / (size.qty || 1);
      size = { ...size, qty, riskAmount: size.riskAmount * ratio, leverage: size.leverage * ratio };
    }
    size = this.capReserved(pe, size);
    if (size.qty < 1) return cancel(size.reason ?? 'size');
    if (L.ethPaper) {
      const marginBlock = this.scannerMarginRefusal(cfg, size, L.price, pe.market.contractValue);
      if (marginBlock) return cancel(marginBlock);
      const reserveBlock = this.oppositeHeadroom(cfg, pe.side, size, L.price, pe.market.contractValue, at);
      if (reserveBlock) return cancel(reserveBlock);
    }
    const evidence: EntryFillEvidence = {};
    let makerDepth: ReturnType<typeof makerDepthEvidence> = null;
    if (strict) {
      const depth = makerDepthEvidence(
        this.makerFillBook?.(pe.symbol, at, this.makerModel(pe)) ?? null,
        at,
        size.qty,
        pe.market.contractValue,
      );
      if (!depth) {
        this.pending.set(pe.id, pe);
        return null;
      }
      makerDepth = depth;
      evidence.admissionDepth = depth;
    }
    const depthBlock = this.depthRefusal(
      pe.symbol,
      size.qty,
      pe.market.contractValue,
      L.price,
      levels.sl,
      cfg,
      at,
      true,
      pe,
      evidence,
    );
    if (depthBlock) return this.waitForEntryDepth(pe, depthBlock, at) ? null : cancel(depthBlock);
    const fundingBlock = this.fundingEntryBlock?.(
      pe.symbol,
      pe.side,
      pe.tf,
      size.qty * pe.market.contractValue * L.price,
      size.riskAmount,
      at,
    );
    if (fundingBlock) return cancel(fundingBlock);
    if (this.risk) {
      const x = this.risk.exposureCheck({
        symbol: pe.symbol,
        side: pe.side,
        tf: pe.tf,
        notional: size.qty * pe.market.contractValue * L.price,
      });
      if (x) return cancel(`risk ${x}`);
    }
    const context: FillContext = {
      ...evidence,
      ref: L.price,
      source: strict
        ? 'limit-tick-depth-model'
        : observation.kind === 'trade'
          ? 'limit-tape-model'
          : 'limit-candle-model',
      limit: {
        placedAt: pe.at,
        expiresAt: L.expiresAt,
        eventAt,
        observedAt: at,
        trigger: observation,
        ...(strict
          ? {
              model: this.makerModel(pe)!,
              arrivalAt: pe.makerArrival!.at,
              arrivalDepth: pe.makerArrival!.depth,
              fillDepth: makerDepth!,
            }
          : {}),
      },
    };
    let slice: { qty: number; marketQty: number } | null = null;
    if (partial) {
      if (held && (held.qtyOpen !== held.qty || this.exitExecution.active(held.id)))
        return cancel('exit already started');
      if (!pe.makerPartial) {
        const marketQty = pe.executionPlan
          ? size.qty
          : this.book === 0
            ? size.qty
            : evidence.admissionDepth?.checkedQty;
        // Shadow quantities are virtual. Only a contemporaneous account-sized depth check
        // establishes their executable scale; never use research purse size as market volume.
        if (!Number.isSafeInteger(marketQty) || !marketQty || marketQty <= 0)
          return cancel('missing executable maker quantity');
        if (!Number.isSafeInteger(size.qty) || marketQty > size.qty)
          return cancel('invalid virtual maker quantity or executable scale');
        pe.makerPartial = {
          targetQty: size.qty,
          targetMarketQty: marketQty,
          filledQty: 0,
          filledMarketQty: 0,
          riskAmount: size.riskAmount,
          leverage: size.leverage,
          marginLeverage: size.marginLeverage,
        };
      }
      const plan = pe.makerPartial;
      slice = makerSlice(plan, available);
      if (!slice) {
        this.pending.set(pe.id, pe);
        return null;
      }
      // A later risk/capital cut cannot be bypassed by the original reservation.
      if (slice.qty > size.qty)
        return cancel('remaining maker quantity exceeds current risk or capital allowance');
      size = {
        ...size,
        qty: slice.qty,
        riskAmount: (plan.riskAmount * slice.qty) / plan.targetQty,
        leverage: (plan.leverage * slice.qty) / plan.targetQty,
        marginLeverage: plan.marginLeverage,
      };
    }
    let pos: Position;
    if (held && slice) {
      const plan = pe.makerPartial!,
        fee = feeFor(L.price, size.qty, held.contractValue, cfg, true);
      const f: Fill = {
        at,
        price: L.price,
        qty: size.qty,
        reason: 'entry',
        fee,
        pnl: 0,
        liquidity: 'maker',
        feeWaived: false,
        feeGross: fee,
        feeDiscount: 0,
      };
      held.qty += size.qty;
      held.qtyOpen += size.qty;
      held.riskAmount += size.riskAmount;
      held.leverage += size.leverage;
      held.fees += fee;
      held.fills.push(f);
      held.legs = splitLegs(held.qty, cfg.tpSplit, held.tp.length);
      this.persistFill(held, f, context);
      this.persist(held);
      if (this.exitExecution.state(held.id))
        this.db.run(
          'UPDATE paper_execution_positions SET market_qty=? WHERE position_id=?',
          plan.filledMarketQty + slice.marketQty,
          held.id,
        );
      const notional = held.qty * held.contractValue * held.entryPrice;
      this.db.run(
        'UPDATE entry_execution SET notional=?,entry_fee=?,expected_exit_fee=? WHERE position_id=?',
        notional,
        held.fills.filter((x) => x.reason === 'entry').reduce((s, x) => s + x.fee, 0),
        (notional * commissionRatePct(cfg)) / 100,
        held.id,
      );
      this.emit('order', orderOf(held, f));
      this.emit('position', { type: 'updated', position: held });
      pos = held;
    } else
      pos = this.openAt(
        pe.id,
        {
          market: pe.market,
          policy: pe.policy,
          executionPlan: pe.executionPlan,
          scannerId: pe.scannerId,
          maker: true,
          scannerName: pe.scannerName,
          symbol: pe.symbol,
          tf: pe.tf,
          side: pe.side,
          qty: size.qty,
          contractValue: pe.market.contractValue,
          maintenanceMarginPct: pe.market.maintenanceMarginPct,
          entryPrice: L.price,
          at,
          ...(slice ? { openedAt: eventAt } : {}),
          sl: levels.sl,
          tp: levels.tp,
          riskAmount: size.riskAmount,
          levelsSource: levels.source,
          signalId: pe.signalId,
          leverage: size.leverage,
          marginLeverage: size.marginLeverage,
          features: pe.features,
          mlProb: pe.mlProb,
          scannerTag: `${pe.scannerId} limit +${Math.round((at - pe.at) / 60_000)}m`,
          entryReview: this.reviewPendingEntry(pe, at),
        },
        cfg,
        context,
        slice?.marketQty,
      );
    if (slice) {
      const plan = pe.makerPartial!;
      plan.filledQty += slice.qty;
      plan.filledMarketQty += slice.marketQty;
      const remaining = plan.targetQty - plan.filledQty;
      pe.reservation = this.reservation(
        {
          ...size,
          qty: remaining,
          riskAmount: (plan.riskAmount * remaining) / plan.targetQty,
          leverage: (plan.leverage * remaining) / plan.targetQty,
        },
        L.price,
        pe.market.contractValue,
      );
      if (remaining) this.pending.set(pe.id, pe);
      this.partialMaker.save(pe.id, pe, remaining ? 'partial' : 'filled', at);
      this.partialMaker.consume(pe.id, pe.symbol, key, slice.marketQty, at);
      this.db.run(
        'INSERT INTO paper_maker_reports(order_id,position_id,book,at,market_qty,qty,print_key,evidence) VALUES(?,?,?,?,?,?,?,?)',
        pos.fills.at(-1)!.orderId!,
        pos.id,
        this.book,
        at,
        slice.marketQty,
        slice.qty,
        key,
        JSON.stringify(context),
      );
    }
    return pos;
  }

  /** Fill a pending entry at `price` (first print after the latency window, or the 1m close when the tape is silent). */
  private fillPending(
    pe: PendingEntry,
    priceIn: number,
    at: number,
    source: 'tape' | 'candle',
    receivedAt = this.now(),
  ): Position | null {
    if (!this.decisionActive) {
      try {
        return this.commitWithCheckpoint(
          () => this.fillPending(pe, priceIn, at, source, receivedAt),
          undefined,
          pe,
        );
      } catch (e) {
        log.error(`pending ${source} fill for #${pe.id} ${pe.symbol} rolled back: ${String(e)}`);
        return null;
      }
    }
    const hold = this.paperOnlyRefusal(pe);
    if (hold) {
      this.cancelPending(pe.id, hold);
      return null;
    }
    let price = priceIn;
    this.pending.delete(pe.id);
    const cfg = this.configFor(pe);
    const cancel = (reason: string) => {
      this.db.run('DELETE FROM positions WHERE id=?', pe.id);
      if (pe.signalId) this.db.updateSignalAction(pe.signalId, `rejected:${reason}`, null);
      this.logInfo(`PENDING ${pe.symbol} cancelled: ${reason} [${pe.scannerId}]`);
      this.emit('pending', { type: 'cancelled', id: pe.id, reason });
      return null;
    };
    const scannerPaperRefusal = this.scannerPaperEntryRefusal(pe, cfg);
    if (scannerPaperRefusal) return cancel(scannerPaperRefusal);
    if (!this.planEnabled(pe.executionPlan)) return cancel('research plan disabled');
    if (pe.executionPlan?.basket) {
      const held = this.findOpen(pe.scannerId, pe.symbol, pe.tf);
      if (
        this.cfgRef().execution.mode !== 'paper' ||
        this.book !== 2 ||
        this.executionIntent ||
        !this.causalExits ||
        (pe.features?.basket_parent !== undefined && held?.id !== pe.features.basket_parent)
      )
        return cancel('basket: parent closed or paper adapter unavailable');
      if (held && this.exitExecution.active(held.id)) return cancel('basket: exit already requested');
    }
    if (pe.limit && this.limitEntryAllowed?.() === false)
      return cancel('execution adapter cannot honor resting maker entry');
    const alignment = this.alignmentBlock(pe, pe.side, receivedAt);
    if (alignment) return cancel(alignment);
    if (
      pe.features?.copy_pilot &&
      (!this.cfgRef().incubator.mirror?.enabled ||
        !this.cfgRef().incubator.mirror?.pilot ||
        this.cfgRef().execution.mode !== 'paper')
    )
      return cancel('copy pilot disabled');
    // expiry belongs in the fill path, not only in housekeeping: a print can arrive past the
    // deadline before the next housekeeping tick and would otherwise still be filled
    if (pe.continuationExpiresAt !== undefined && receivedAt >= pe.continuationExpiresAt)
      return cancel('ETH follow-up signal expired');
    if (receivedAt > pe.dueAt + PENDING_EXPIRY_MS)
      return cancel(`no fill within ${PENDING_EXPIRY_MS / 1000}s of the latency window`);
    // The author has issued an independent close. Do not cancel the fresh entry merely
    // because that close is partial, and do not sell the residual a second time.
    // Price, fees, risk and exposure are all rechecked below after actual closure.
    if (pe.awaitingNativeClose && pe.replacingId !== undefined && this.open.has(pe.replacingId)) {
      this.pending.set(pe.id, pe);
      return null;
    }
    const exchangeBlock = this.entryBlock?.(pe.symbol, receivedAt);
    if (exchangeBlock) {
      if (transientTradingBlock(exchangeBlock)) {
        this.pending.set(pe.id, pe);
        return null;
      }
      return cancel(exchangeBlock);
    }
    // A tape print wakes the order; it is not an executable market quote. Every deferred market
    // entry rechecks the current book and requireQuote policy, just like an immediate entry.
    let quoted = false;
    const context: FillContext = { ref: priceIn, source: 'slippage' };
    {
      const q = this.entryPrice(pe.symbol, pe.side === 'long' ? 'buy' : 'sell', price, cfg, receivedAt);
      if ('reject' in q) return cancel(`unpriceable: ${q.reject}`);
      context.source = q.quoted ? 'quote' : 'slippage';
      price = q.price;
      quoted = q.quoted;
    }
    // the signal's levels are absolute; the fill price must still sit on the right side of them
    const geometry = pe.executionPlan?.basket
      ? basketLevels(price, pe.market.tickSize, this.findOpen(pe.scannerId, pe.symbol, pe.tf))
      : { sl: pe.levels.sl, tp: pe.levels.tp };
    const nativeError = nativeGeometryError(
      pe.executionPlan?.sourceScannerId ?? pe.scannerId,
      pe.side,
      price,
      geometry.sl,
      geometry.tp,
    );
    if (nativeError) return cancel(nativeError);
    const levels = resolveLevels({ side: pe.side, price, ...geometry }, cfg, pe.market.tickSize);
    if ('error' in levels) return cancel(`price moved past levels before fill (${levels.error})`);
    const roundedNativeError = nativeGeometryError(
      pe.executionPlan?.sourceScannerId ?? pe.scannerId,
      pe.side,
      price,
      levels.sl,
      levels.tp,
    );
    if (roundedNativeError) return cancel(roundedNativeError);
    const feeAware = feeAwareMakerCell(cfg, pe);
    const scannerLevels = feeAware || !!cfg.ethScannerPaper;
    const requiresTargets = feeAware || pe.policy?.exitMode === 'levels';
    if (
      scannerLevels &&
      !intactNativeLevels(
        pe.side,
        price,
        geometry.sl,
        geometry.tp,
        pe.market.tickSize,
        levels,
        requiresTargets,
      )
    )
      return cancel('executable price crossed or changed the scanner stop or targets');
    const feeErr = this.feeCheck(
      [price, levels.sl, cfg, pe.symbol, this.spreadPct(pe.symbol, cfg, receivedAt)],
      pe,
      'market-fill-refusal',
    );
    if (feeErr) return cancel(feeErr);
    // decision 186: a reversal's held position is still open; it is closed only if this entry fills
    const held = pe.replacingId !== undefined ? this.open.get(pe.replacingId) : undefined;
    if (cfg.ethScannerPaper?.executionModel) {
      if (pe.replacingId !== undefined && !held && pe.replacementClosedAt === undefined) {
        const closed = this.db.get<{ exit_at: number }>(
          "SELECT exit_at FROM positions WHERE id=? AND bt=0 AND status='closed' AND symbol=? AND scanner_id=? AND tf=?",
          pe.replacingId,
          pe.symbol,
          pe.scannerId,
          pe.tf,
        );
        if (!closed || !(closed.exit_at > 0 && closed.exit_at <= receivedAt))
          return cancel('ETH replacement has no confirmed predecessor exit');
        pe.replacementClosedAt = closed.exit_at;
      }
      if (cfg.ethScannerPaper.independentSides) {
        if (held || this.findOpen(pe.scannerId, pe.symbol, pe.tf, pe.side))
          return cancel('ETH position already open on this side');
      } else {
        const conflict = opposingEthOrder(this.open.values(), this.pending.values(), pe.side, held?.id);
        if (conflict) return cancel(conflict);
      }
    }
    const positionCap = this.positionCap(cfg);
    if (positionCap > 0 && this.open.size - (held ? 1 : 0) >= positionCap)
      return cancel(`max open positions (${positionCap})`);
    // the portfolio risk layer was consulted when the entry was queued; the book can have
    // halted, hit a cap or changed the drawdown scaling since, so ask it again at fill time
    let leverageMult = pe.leverageMult;
    if (this.risk) {
      const g = this.risk.gate({
        scannerId: pe.scannerId,
        symbol: pe.symbol,
        tf: pe.tf,
        side: pe.side,
        price,
        sl: levels.sl,
        at: receivedAt,
        ...(cfg.ethScannerPaper?.skipAtrAndChop ? { skipAtrAndChop: true } : {}),
        replacing: held?.id,
      });
      if (g.reject) return cancel(`risk ${g.reject}`);
      leverageMult = g.leverageMult;
    }
    let size = this.size(
      price,
      levels.sl,
      pe.market,
      pe.score,
      leverageMult,
      held?.id,
      {
        scannerId: pe.scannerId,
        symbol: pe.symbol,
        tf: pe.tf,
        at: receivedAt,
        policy: pe.policy,
        executionPlan: pe.executionPlan,
      },
      { quoted },
      pe.sizeScale,
    );
    if (size.qty < 1) return cancel(size.reason ?? 'size');
    size = this.capReserved(pe, size);
    const depthReadyAt = Math.max(pe.dueAt, pe.replacementClosedAt ?? 0);
    if (
      this.cfgRef().execution.mode === 'paper' &&
      (this.limitEntryAllowed?.() ?? true) &&
      (this.book === 0 || !!pe.executionPlan || !!this.entryMarketQuantity) &&
      this.executableEntryDepth(pe.symbol, pe.side, size.qty, depthReadyAt, {
        ...pe,
        price,
        sl: levels.sl,
        at: receivedAt,
      }) !== undefined
    ) {
      const plan = depthPlan(
        size,
        price,
        pe.side,
        (n) =>
          this.executableEntryDepth(pe.symbol, pe.side, n, depthReadyAt, {
            ...pe,
            price,
            sl: levels.sl,
            at: receivedAt,
          })!,
        (p) =>
          this.size(
            p,
            levels.sl,
            pe.market,
            pe.score,
            leverageMult,
            held?.id,
            {
              scannerId: pe.scannerId,
              symbol: pe.symbol,
              tf: pe.tf,
              at: receivedAt,
              policy: pe.policy,
              executionPlan: pe.executionPlan,
            },
            { quoted: true },
            pe.sizeScale,
          ),
      );
      if ('reject' in plan)
        return this.waitForEntryDepth(pe, plan.reject, receivedAt) ? null : cancel(plan.reject);
      price = plan.price;
      size = plan.size;
      quoted = true;
      context.source = 'depth';
      context.depth = plan.depth;
      if (levels.tp.some((tp) => (pe.side === 'long' ? price >= tp : price <= tp)))
        return cancel('depth price moved past target');
      const valid = resolveLevels(
        { side: pe.side, price, sl: levels.sl, tp: levels.tp },
        cfg,
        pe.market.tickSize,
      );
      if ('error' in valid) return cancel(`depth price moved past levels (${valid.error})`);
      if (
        scannerLevels &&
        !intactNativeLevels(
          pe.side,
          price,
          geometry.sl,
          geometry.tp,
          pe.market.tickSize,
          valid,
          requiresTargets,
        )
      )
        return cancel('depth price crossed or changed the scanner stop or targets');
      const g = this.risk?.gate({
        scannerId: pe.scannerId,
        symbol: pe.symbol,
        tf: pe.tf,
        side: pe.side,
        price,
        sl: levels.sl,
        at: receivedAt,
        ...(cfg.ethScannerPaper?.skipAtrAndChop ? { skipAtrAndChop: true } : {}),
        replacing: held?.id,
      });
      if (g?.reject) return cancel(`risk ${g.reject}`);
    }
    if (cfg.ethScannerPaper && context.source !== 'depth')
      return this.waitForEntryDepth(pe, 'fresh execution depth unavailable', receivedAt)
        ? null
        : cancel('fresh execution depth unavailable');
    size = this.capReserved(pe, size);
    const limitMargin = this.scannerMarginRefusal(cfg, size, price, pe.market.contractValue);
    if (limitMargin) return cancel(limitMargin);
    const reserveBlock = this.oppositeHeadroom(
      cfg,
      pe.side,
      size,
      price,
      pe.market.contractValue,
      receivedAt,
    );
    if (reserveBlock) return cancel(reserveBlock);
    const depthBlock = this.depthRefusal(
      pe.symbol,
      size.qty,
      pe.market.contractValue,
      price,
      levels.sl,
      cfg,
      receivedAt,
      false,
      pe,
      context,
    );
    if (depthBlock) return this.waitForEntryDepth(pe, depthBlock, receivedAt) ? null : cancel(depthBlock);
    const fundingBlock = this.fundingEntryBlock?.(
      pe.symbol,
      pe.side,
      pe.tf,
      size.qty * pe.market.contractValue * price,
      size.riskAmount,
      receivedAt,
    );
    if (fundingBlock) return cancel(fundingBlock);
    if (this.risk) {
      const x = this.risk.exposureCheck({
        symbol: pe.symbol,
        side: pe.side,
        tf: pe.tf,
        notional: size.qty * pe.market.contractValue * price,
        replacing: held?.id,
      });
      if (x) return cancel(`risk ${x}`);
    }
    if (held && held.status === 'open') {
      const exitQuote = this.marketPrice(
        held.symbol,
        held.side === 'long' ? 'sell' : 'buy',
        priceIn,
        cfg,
        receivedAt,
      );
      if (
        !this.applyFills(
          held,
          [
            fillExit(
              held,
              exitQuote.price,
              held.qtyOpen,
              'reversal',
              receivedAt,
              this.configFor(held),
              exitQuote.source === 'quote' ? 'quoted' : true,
            ),
          ],
          { ref: priceIn, source: exitQuote.source },
        )
      ) {
        // A durable causal exit request is not a failed close. Keep the
        // replacement queued; its original deadline and every fill-time
        // price/fee/risk check remain in force. No margin is freed before the exit report.
        if (this.causal(held) && this.exitExecution.active(held.id)) {
          pe.awaitingNativeClose = true;
          this.pending.set(pe.id, pe);
          return null;
        }
        return cancel('reversal: the held position could not be closed');
      }
    }
    const pos = this.openAt(
      pe.id,
      {
        market: pe.market,
        policy: pe.policy,
        executionPlan: pe.executionPlan,
        scannerId: pe.scannerId,
        quoted,
        scannerName: pe.scannerName,
        symbol: pe.symbol,
        tf: pe.tf,
        side: pe.side,
        qty: size.qty,
        contractValue: pe.market.contractValue,
        maintenanceMarginPct: pe.market.maintenanceMarginPct,
        entryPrice: price,
        at: receivedAt,
        sl: levels.sl,
        tp: levels.tp,
        riskAmount: size.riskAmount,
        levelsSource: pe.levels.source,
        signalId: pe.signalId,
        leverage: size.leverage,
        marginLeverage: size.marginLeverage,
        features: pe.features,
        mlProb: pe.mlProb,
        scannerTag: `${pe.scannerId} ${source} +${at - pe.at}ms`,
        entryReview: this.reviewPendingEntry(pe, receivedAt),
      },
      cfg,
      context,
    );
    return pos;
  }

  private reviewPendingEntry(pe: PendingEntry, at: number) {
    return reviewEntry({
      side: pe.side,
      tf: pe.tf,
      signalAt: pe.observation?.context.at ?? pe.at,
      at,
      signalBar: pe.observation?.context.signalBar,
      bars: this.alignmentBars?.(pe.symbol, '1m') ?? [],
    });
  }

  private recordPendingGate(pe: PendingEntry, reason: string) {
    const observation = pe.observation ?? pe.reclaim;
    if (!observation) return; // Legacy orders did not retain their source event; do not invent it.
    this.recordGatedEntry(
      observation.event,
      { ...pe, ...observation.context, policy: pe.policy, exitMode: pe.policy?.exitMode ?? 'both' },
      reason,
      'pending',
    );
  }

  /** Cancel a pending entry (manual or expiry). */
  cancelPending(id: number, reason = 'cancelled'): boolean {
    const pe = this.pending.get(id);
    if (!pe) return false;
    if (!this.decisionActive)
      return this.commitWithCheckpoint(() => this.cancelPending(id, reason), undefined, pe);
    if (!pe.makerPartial) this.recordPendingGate(pe, reason);
    this.auditReclaim(pe, 'cancelled', this.now(), reason);
    this.pending.delete(id);
    if (pe.makerPartial && this.open.has(id)) {
      this.partialMaker.save(id, pe, 'cancelled', this.now(), reason);
    } else {
      this.db.run('DELETE FROM positions WHERE id=?', id);
      if (pe.signalId) this.db.updateSignalAction(pe.signalId, `rejected:${reason}`, null);
    }
    this.emit('pending', { type: 'cancelled', id, reason });
    return true;
  }

  /** Expire pending entries that neither the tape nor a candle could fill within a minute past their due time. */
  housekeeping(now = this.now()): void {
    // Durable research close receipts retry outside entry transactions. A retry
    // requests a present-time exit; it cannot synthesize an offline execution.
    if (!this.decisionActive) this.emit('housekeeping', now);
    for (const pe of [...this.pending.values()]) {
      const hold = this.paperOnlyRefusal(pe);
      if (hold) {
        this.cancelPending(pe.id, hold);
        continue;
      }
      if (tickDepthMaker(this.makerModel(pe)) && (!this.makerTape(pe) || !this.causalExits)) {
        this.cancelPending(pe.id, 'partial maker model unavailable outside paper tape execution');
        continue;
      }
      if (
        pe.features?.reclaim_trial &&
        !this.reclaimAvailable(pe, pe.reclaim?.ruleKey ?? pe.reclaimRuleKey)
      ) {
        this.cancelPending(pe.id, 'reclaim trial disabled or changed');
        continue;
      }
      if (pe.reclaim) {
        if (now >= pe.reclaim.state.at + pe.reclaim.state.options.setupMinutes * 60_000 + 30_000)
          this.cancelPending(pe.id, 'reclaim setup expired');
        continue;
      }
      if (pe.continuationExpiresAt !== undefined && now >= pe.continuationExpiresAt) {
        this.cancelPending(pe.id, 'ETH follow-up signal expired');
        continue;
      }
      if (pe.limit ? now >= pe.limit.expiresAt : now > pe.dueAt + PENDING_EXPIRY_MS) {
        this.cancelPending(
          pe.id,
          pe.makerPartial
            ? 'unfilled maker remainder expired'
            : pe.limit
              ? `no fill: price did not come back to ${pe.limit.price} within ${pe.limit.bars} ${pe.tf} bars`
              : `no fill within ${PENDING_EXPIRY_MS / 1000}s of the latency window`,
        );
        continue;
      }
      const exchangeBlock = this.entryBlock?.(pe.symbol, now);
      if (exchangeBlock) {
        if (!transientTradingBlock(exchangeBlock)) this.cancelPending(pe.id, exchangeBlock);
        continue;
      }
      if (pe.limit) continue;
      // candles mode: the window has closed and no candle update has come for the symbol — fill at the mark
      if (this.configFor(pe).fillSource !== 'tape' && now >= pe.dueAt + QUIET_FILL_MS) {
        const m = this.marks.get(pe.symbol);
        if (m && m > 0) this.fillPending(pe, m, now, 'candle', now);
      }
    }
  }

  // ---- phase 2: tape, mark price, funding ----

  /** One print from the tape. Fills due pending entries, then checks liquidation (on mark), stop and resting targets. */
  onTrade(
    symbol: string,
    price: number,
    qty: number,
    time: number,
    observedAt = this.now(),
    tradeId?: string,
    aggressor: TargetDelivery['aggressor'] = null,
  ): void {
    // Reject before marks, tape liveness, pending orders or stops can change.
    // A delayed packet is history, even if it is the first print after a restart.
    if (!isExecutableTrade({ price, qty, timeMs: time }, observedAt)) return;
    const reordered = time < (this.lastTradeTime.get(symbol) ?? -Infinity);
    if (!reordered) {
      this.lastTradeTime.set(symbol, time);
      this.lastTradeAt.set(symbol, observedAt);
      this.marks.set(symbol, price);
    }
    const filled = new Set<number>();
    const delivery: TargetDelivery = { aggressor };
    for (const pe of this.pending.forSymbol(symbol)) {
      const cfg = this.configFor(pe),
        makerTape = !!pe.limit && this.makerTape(pe, cfg);
      // V2 matches fresh public executions in receipt order. A slightly reordered
      // print can fill a resting order but cannot rewind marks, trails or tape age.
      // V1 and every account policy retain their original monotonic semantics.
      if (reordered && pe.executionPlan?.makerFill !== 'tick-depth-v2') continue;
      if ((cfg.fillSource !== 'tape' && !makerTape) || pe.reclaim) continue;
      if (time < pe.dueAt && !pe.limit?.feeAware) continue;
      if (pe.depthObservedFrom !== undefined && time <= pe.depthObservedFrom) continue;
      if (pe.limit && pe.makerObservedFrom !== undefined && time <= pe.makerObservedFrom) continue;
      if (
        makerTape &&
        !freshMakerPrint(
          qty,
          time,
          observedAt,
          Math.max(pe.at, pe.makerObservedFrom ?? pe.at),
          pe.limit!.expiresAt,
          cfg.quoteMaxAgeMs,
        )
      )
        continue;
      if (pe.limit?.feeAware && !pe.makerPartial) {
        const dir = pe.side === 'long' ? 1 : -1;
        if ((price - pe.levels.sl) * dir <= 0 || pe.levels.tp.some((target) => (price - target) * dir >= 0)) {
          this.cancelPending(pe.id, 'scanner stop or target reached before maker fill');
          continue;
        }
      }
      if (time < pe.dueAt || (pe.limit?.quoteAnchor !== undefined && !tradedVolume(qty))) continue;
      if (pe.limit && !(time >= pe.at && this.limitTouched(pe, price, price))) continue;
      const held = pe.makerPartial ? this.open.get(pe.id) : undefined;
      if (held) {
        if (this.causal(held) && !reordered)
          this.causalPrice(held, price, observedAt, qty, time, tradeId, delivery);
        const stop = held.sl !== null && (held.side === 'long' ? price <= held.sl : price >= held.sl);
        const target = held.tp.some(
          (tp, i) => !held.tpHit[i] && held.legs[i] > 0 && (held.side === 'long' ? price >= tp : price <= tp),
        );
        // If a causal exit transaction failed, leave its restored remainder intact
        // for retry, but never add exposure on this adverse observation.
        if (this.causal(held) && (stop || target) && this.pending.has(pe.id)) continue;
        if (
          !this.pending.has(pe.id) ||
          stop ||
          target ||
          held.qtyOpen !== held.qty ||
          this.exitExecution.active(pe.id)
        ) {
          if (this.pending.has(pe.id)) this.cancelPending(pe.id, 'exit reached: cancel maker remainder');
          continue;
        }
      }
      const fill = () => {
        if (pe.limit) {
          const pos = this.fillLimit(pe, observedAt, time, { kind: 'trade', price, qty }, tradeId);
          if (pos) {
            // A gap can cross both the resting entry and its stop. Do not give the
            // new position a free recovery until the next print. Only adverse stops
            // are evaluated here; this print cannot earn a same-fill target/trail.
            if (pos.sl !== null && (pos.side === 'long' ? price <= pos.sl : price >= pos.sl)) {
              const cfg = this.configFor(pos);
              const exits = applyTrade(
                pos,
                { time: observedAt, price, qty },
                cfg,
                this.markPrices.get(symbol)?.price,
              );
              if (exits.length && this.applyFills(pos, exits))
                for (const f of exits)
                  this.recordPath(pos, f.price, observedAt, f.reason, 'entry print crossed stop (tape)');
            }
          }
          return pos;
        }
        return this.fillPending(pe, price, time, 'tape', observedAt);
      };
      // Tape entries need the same entry + adverse-stop atomicity as candle fills.
      // Publish fill events only after success; a failure keeps the order available
      // for a fresh observation without replaying a partially committed callback.
      if (this.decisionActive) {
        const pos = fill();
        if (pos) filled.add(pos.id);
      } else
        try {
          const pos = this.commitWithCheckpoint(fill, undefined, pe);
          if (pos) filled.add(pos.id);
        } catch (e) {
          log.error(`tape fill for #${pe.id} ${symbol} rolled back: ${String(e)}`);
        }
    }
    if (reordered) return;
    const mark = this.markPrices.get(symbol)?.price;
    const positions = this.open.forSymbol(symbol);
    if (this.book === 0 && symbol === 'ETHUSD' && this.cfgRef().ethScannerPaper)
      positions.sort((a, b) => a.entryAt - b.entryAt || a.id - b.id);
    for (const pos of positions) {
      if (pos.symbol === symbol && this.causal(pos) && !filled.has(pos.id) && time >= pos.entryAt) {
        this.causalPrice(pos, price, observedAt, qty, time, tradeId, delivery);
        continue;
      }
      if (
        this.configFor(pos).fillSource !== 'tape' ||
        pos.symbol !== symbol ||
        filled.has(pos.id) ||
        time < pos.entryAt
      )
        continue;
      const slBefore = pos.sl,
        offBefore = pos.trailOff;
      const atr = (this.configFor(pos).trailAtrMult ?? 0) > 0 ? this.atrFor?.(pos.symbol, pos.tf) : undefined;
      const fills = applyTrade(pos, { time, price, qty }, this.configFor(pos), mark, atr);
      const maxHold = pos.executionPlan?.maxHoldMinutes;
      if (pos.status === 'open' && maxHold && time - pos.entryAt >= maxHold * 60_000)
        fills.push(fillExit(pos, price, pos.qtyOpen, 'plan_time', time, this.configFor(pos), true));
      const committed = fills.length ? this.applyFills(pos, fills) : true;
      if (!fills.length && (pos.sl !== slBefore || pos.trailOff !== offBefore)) {
        this.persist(pos);
        this.emit('position', { type: 'updated', position: pos });
      }
      if (committed)
        for (const f of fills) this.recordPath(pos, f.price, time, f.reason, `${f.qty} at ${f.price} (tape)`);
      if (pos.status === 'open')
        this.recordPath(pos, price, time, pos.sl !== slBefore ? 'stop moved' : undefined);
    }
    this.recordEquity(false);
  }

  /** Exchange mark price update: liquidation reference (tape mode), otherwise informational. */
  onMarkPrice(symbol: string, price: number, at = this.now(), receivedAt = this.now()): void {
    if (!Number.isFinite(price) || !(price > 0) || !Number.isFinite(at) || at <= 0) return;
    if (this.causalExits && priceTimeRefusal(at, Math.max(receivedAt, this.now()))) return;
    const prev = this.markPrices.get(symbol);
    if (prev && at < prev.at) return;
    this.markPrices.set(symbol, { price, at });
    for (const pos of this.open.forSymbol(symbol)) {
      if (pos.symbol === symbol && this.causal(pos)) {
        const probe = structuredClone(pos),
          fills = applyMark(probe, price, at, this.configFor(pos));
        if (fills.length) {
          const request = () => this.requestExit(pos, 'liquidation', pos.qtyOpen, price, this.now());
          if (this.decisionActive) request();
          else this.commitDecision(request);
        }
        continue;
      }
      if (pos.symbol !== symbol || this.configFor(pos).fillSource !== 'tape') continue;
      const fills = applyMark(pos, price, at, this.configFor(pos));
      if (fills.length) this.applyFills(pos, fills);
    }
  }

  /** Charge funding (percent rate × notional at mark, sign by side) to every open position of the symbol. Returns the number charged. */
  chargeFunding(symbol: string, ratePct: number, at = this.now()): number {
    const mark = this.markPrices.get(symbol)?.price ?? this.marks.get(symbol);
    let n = 0;
    for (const pos of [...this.open.values()]) {
      if (pos.symbol !== symbol || !(this.configFor(pos).fundingCharges ?? true)) continue;
      const fill = applyFunding(pos, ratePct, mark ?? pos.entryPrice, at);
      if (!fill) continue;
      this.applyFills(pos, [fill]);
      n++;
    }
    if (n) {
      this.logInfo(`FUNDING ${symbol} ${ratePct}% charged to ${n} position(s)`);
      this.recordEquity(true);
    }
    return n;
  }

  /** Late funding is an accounting correction, never another trade-close/executor event. */
  reconcileFunding(symbol: string, rate: number, mark: number, at: number): number {
    let n = 0;
    const rows = this.db.all<any>(
      `SELECT * FROM positions WHERE bt=? AND symbol=? AND status IN ('open','closed') AND entry_at<=? AND (exit_at IS NULL OR exit_at>?)`,
      this.book,
      symbol,
      at,
      at,
    );
    for (const row of rows) {
      const pos = this.readPosition(row);
      if (!(this.configFor(pos).fundingCharges ?? true)) continue;
      const fill = applyFundingSettlement(pos, rate, mark, at);
      if (!fill) continue;
      this.db.transaction(() => {
        this.persistFill(pos, fill);
        this.persist(pos);
      });
      if (this.open.has(pos.id)) Object.assign(this.open.get(pos.id)!, pos);
      // Funding on held exposure does not change the closed journal. Re-reading
      // every closed position (and its frozen policy) for each market at a funding
      // boundary stalls the shared feed/exit loop. Late closed-trade accounting
      // updates only that cached row; a cold cache still loads normally.
      if (pos.status === 'closed') this.refreshClosedPosition(pos.id);
      n++;
    }
    if (n) {
      this.recordEquity(true);
      this.publishStats();
      this.emit('accounting', { at: this.now(), reason: 'funding', symbol, settledAt: at });
    }
    return n;
  }

  onScriptExit(
    scannerId: string,
    symbol: string,
    tf: string,
    exitType: ExitType,
    price: number | undefined,
    at: number,
    exitMode: ExitMode,
    side?: Side,
    targets?: { positionId: number | null; pendingIds: number[] },
    event?: SetupExitEvent,
  ): Position | undefined {
    const bound = this.scriptExitPosition(scannerId, symbol, tf, side, event);
    const pending = [...this.pending.values()].filter(
      (pe) => pe.scannerId === scannerId && pe.symbol === symbol && pe.tf === tf,
    );
    const lifecycle =
      (!!bound && this.setupLifecycle(bound)) || pending.some((pe) => this.setupLifecycle(pe));
    if (lifecycle) {
      if (!Number.isFinite(at) || (bound && at < bound.entryAt)) return undefined;
      if (
        !event ||
        !Number.isFinite(event.barTime) ||
        event.barTime <= 0 ||
        !(tf in TF_SECONDS) ||
        event.barTime + TF_SECONDS[tf] * 1000 > at
      )
        return undefined;
      // Cancellations, close intent and receipt either all commit or all roll back.
      if (!this.decisionActive)
        return this.commitDecision(() =>
          this.onScriptExit(scannerId, symbol, tf, exitType, price, at, exitMode, side, targets, event),
        );
    }
    exitMode = bound?.policy?.exitMode ?? exitMode;
    // Level-only scanners ignore script exits for both pending setups and held positions.
    if (exitMode === 'levels') return undefined;
    if (
      bound &&
      this.setupLifecycle(bound) &&
      !invalidatesSetup(exitType) &&
      (!event ||
        !Number.isFinite(bound.features?.setup_source_bar) ||
        event.barTime <= bound.features!.setup_source_bar)
    )
      return undefined;
    if (lifecycle && invalidatesSetup(exitType)) {
      const matching = pending.filter(
        (pe) =>
          this.setupLifecycle(pe) &&
          (!targets || targets.pendingIds.includes(pe.id)) &&
          (!side || pe.side === side) &&
          (pe.features?.setup_author_entry_at === undefined ||
            pe.features.setup_author_entry_at === event?.authorEntryAt) &&
          at >= pe.at &&
          !!event &&
          !!pe.observation &&
          event.barTime > pe.observation.event.barTime,
      );
      // Events from the entry bar were evaluated before this paper trade existed.
      // They close the previous author trade, never the later paper entry on that bar.
      const held =
        bound &&
        this.setupLifecycle(bound) &&
        (!targets || targets.positionId === bound.id) &&
        (!side || side === bound.side) &&
        (bound.features?.setup_author_entry_at === undefined ||
          bound.features.setup_author_entry_at === event?.authorEntryAt) &&
        !!event &&
        Number.isFinite(bound.features?.setup_source_bar) &&
        event.barTime > bound.features!.setup_source_bar
          ? bound
          : undefined;
      if (!held && !matching.length) return undefined;
      if (
        !claimSetupExit(this.db, {
          book: this.book,
          scannerId,
          symbol,
          tf,
          at,
          exitType,
          side,
          event,
          positionId: held?.id ?? null,
          pendingIds: matching.map((pe) => pe.id),
        })
      )
        return undefined;
      for (const pe of matching) this.cancelPending(pe.id, `confirmed script ${exitType}: setup invalidated`);
      // A stale old-position notification must not fall through and close the bound trade.
      if (!held) return undefined;
    }
    if (
      event &&
      Number.isFinite(event.barTime) &&
      event.barTime > 0 &&
      event.barTime + (TF_SECONDS[tf] ?? Infinity) * 1000 <= at
    ) {
      for (const pe of pending)
        if (
          pe.limit?.feeAware &&
          !pe.makerPartial &&
          pe.observation &&
          (!targets || targets.pendingIds.includes(pe.id)) &&
          (!side || pe.side === side) &&
          at >= pe.at &&
          event.barTime > pe.observation.event.barTime
        )
          this.cancelPending(pe.id, 'scanner setup changed before maker fill');
    }
    if (exitType === 'stop_update') {
      if (
        bound?.features?.setup_author_entry_at !== undefined &&
        bound.features.setup_author_entry_at !== event?.authorEntryAt
      )
        return undefined;
      if (
        !bound ||
        (targets && bound.id !== targets.positionId) ||
        (side && side !== bound.side) ||
        typeof price !== 'number' ||
        !(price > 0) ||
        !Number.isFinite(price) ||
        !Number.isFinite(at) ||
        at < bound.entryAt
      )
        return undefined;
      // A stop notification neither cancels an unfilled setup nor books a close.
      if (this.exitExecution.state(bound.id))
        this.exitExecution.amend(bound, price, at, this.configFor(bound).latencyMs);
      else applyScriptExit(bound, exitType, price, at, this.configFor(bound), exitMode, bound.entryPrice);
      this.persist(bound);
      this.emit('position', { type: 'updated', position: bound });
      return bound;
    }
    for (const pe of [...this.pending.values()])
      if (
        (!targets || targets.pendingIds.includes(pe.id)) &&
        pe.features?.reclaim_trial &&
        pe.scannerId === scannerId &&
        pe.symbol === symbol &&
        pe.tf === tf &&
        (!side || pe.side === side)
      )
        this.cancelPending(pe.id, 'script cancelled reclaim');
    const pos = bound;
    if (!pos) return undefined;
    if (targets && pos.id !== targets.positionId) return undefined;
    if (side && pos.side !== side) return undefined;
    // A script notification is a market instruction received now, including TP labels.
    // Resting targets are filled independently by the tape/candle path; a label cannot backdate one.
    const fallback = this.marks.get(symbol) ?? pos.lastPriceBar?.close ?? pos.entryPrice;
    const cfg = this.configFor(pos);
    if (this.partial(pos)) {
      if (!Number.isFinite(at) || at < pos.entryAt) return undefined;
      const run = () => {
        const m = exitType.match(/^tp([123])$/);
        if (
          exitType === 'tp3' &&
          pos.tp.length < 3 &&
          this.book === 0 &&
          this.cfgRef().runtimeProfile === 'eth-scalping' &&
          this.cfgRef().execution.mode === 'paper' &&
          isEthTerminalTp3(this.db, pos, at, targets?.positionId, event)
        ) {
          // A terminal notification is a market request for the remaining
          // quantity. Never synthesize a resting TP price or backdate a fill.
          this.partialExits.full(pos, 'script_tp3', at, fallback);
        } else if (m) this.partialExits.targets(pos, Number(m[1]) - 1, at, fallback);
        else
          this.partialExits.full(
            pos,
            exitType === 'sl'
              ? 'sl'
              : exitType === 'be'
                ? 'be'
                : exitType === 'flip'
                  ? 'script_flip'
                  : 'script_exit',
            at,
            fallback,
          );
        this.partialExits.drain(pos, cfg.latencyMs);
      };
      if (this.decisionActive) run();
      else this.commitDecision(run, pos);
      return pos;
    }
    const quote = this.marketPrice(symbol, pos.side === 'long' ? 'sell' : 'buy', fallback, cfg, at);
    const fills = applyScriptExit(pos, exitType, undefined, at, cfg, exitMode, fallback, {
      marketPrice: quote.price,
      quoted: quote.source === 'quote',
    });
    if (fills.length) this.applyFills(pos, fills, { ref: fallback, source: quote.source });
    return pos;
  }

  /**
   * Candle fallback for a minute that opened at or after the fill. Stop-first, including a gap
   * through the open. Take-profit wicks are not filled (a close is not a print through a limit).
   * The favourable extreme only ratchets the trail.
   */
  private causalCandle(p: Position, bar: PriceBar, at: number): void {
    const run = () => {
      if (this.exitExecution.active(p.id)) {
        this.causalPrice(p, bar.close, at);
        return;
      }
      const ack = this.exitExecution.acknowledge(p, at);
      const activeStop = p.sl;
      const offBefore = p.trailOff;
      const cfg = this.configFor(p);
      const atr = (cfg.trailAtrMult ?? 0) > 0 ? this.atrFor?.(p.symbol, p.tf) : undefined;
      const long = p.side === 'long';
      const anchor =
        bar.open !== undefined && Number.isFinite(bar.open) && bar.open > 0 ? bar.open : bar.close;
      // Adverse extreme plus the close, so a target beyond the close cannot fill from the wick.
      const stopBar: PriceBar = {
        time: at,
        open: bar.open,
        close: bar.close,
        high: long ? Math.max(anchor, bar.close) : bar.high,
        low: long ? bar.low : Math.min(anchor, bar.close),
      };
      // Ratchets can only tighten. The stop active at minute-open was protective
      // throughout its range; later amendments are judged against the close below.
      const stopLevel = this.exitExecution.stopAt(p.id, bar.time);
      const stopHit = stopLevel !== null && (long ? stopBar.low <= stopLevel : stopBar.high >= stopLevel);
      if (stopHit && stopLevel !== null) {
        // A candle is not a print through a resting limit, so a target wick is not a fill.
        this.requestExit(
          p,
          stopReason({ ...p, sl: stopLevel }),
          p.qtyOpen,
          stopMarketReference(p.side, stopLevel, stopBar.open),
          at,
        );
        if (ack) this.persist(p);
        return;
      }
      const trail = structuredClone(p);
      trailStop(trail, long ? bar.high : bar.low, cfg, atr, at);
      p.peakR = trail.peakR;
      p.peakAt = trail.peakAt;
      p.trailOff = trail.trailOff;
      p.trailArmedAt = trail.trailArmedAt;
      p.trailPeakR = trail.trailPeakR;
      p.trailPeakAt = trail.trailPeakAt;
      const desired = trail.sl;
      p.sl = activeStop;
      if (p.breakEven && activeStop !== p.entryPrice) p.breakEven = false;
      this.exitExecution.amend(p, desired, at, cfg.latencyMs);
      if (ack || desired !== activeStop || p.trailOff !== offBefore) this.persist(p);
      this.recordPath(
        p,
        bar.close,
        at,
        ack ? 'stop acknowledged' : desired !== activeStop ? 'stop requested' : undefined,
      );
      // Keep liquidation and all close/time-based protections on the same path as fresh ticks.
      // qty=0 cannot manufacture resting target fills or activate tick-only research rules.
      this.causalPrice(p, bar.close, at);
    };
    if (this.decisionActive) run();
    else
      try {
        this.commitDecision(run, p);
      } catch (e) {
        log.error(`paper candle #${p.id} rolled back: ${String(e)}`);
      }
  }

  /**
   * Feed a 1m candle for a symbol. In `candles` mode (legacy) it drives every fill; in `tape` mode it
   * only takes over while the tape has been silent for more than `tapeFallbackMs`, otherwise it just
   * refreshes each position's candle baseline so a later fallback sees only new movement.
   */
  onBar(symbol: string, bar: PriceBar, observedAt = this.now(), opts: { historical?: boolean } = {}): void {
    if (bar.time < (this.priceBars.get(symbol)?.time ?? -Infinity)) return;
    // a candle with a zero or missing price is a feed fault, never a print: it must not fill, stop or sample a trade
    if (!(bar.high > 0 && bar.low > 0 && bar.close > 0)) return;
    this.priceBars.set(symbol, { ...bar });
    // A bar a resync pulled from REST describes a period that has already ended. Its prices are
    // real, so open positions may still exit on them, but they are stamped at the bar's own close
    // instead of now, they never fill a new entry, and they never become the live mark.
    const barClosedAt = bar.time + 60_000;
    const historical = opts.historical === true || observedAt > barClosedAt + 60_000;
    const eventAt = historical ? Math.min(observedAt, barClosedAt) : observedAt;
    if (!historical && !this.tapeActive(symbol, observedAt)) this.marks.set(symbol, bar.close);
    if (!historical) {
      // tape mode: the candle is the fallback while the tape is silent; candles mode: the candle update is the price
      for (const pe of [...this.pending.values()]) {
        if (
          pe.reclaim ||
          pe.symbol !== symbol ||
          (this.configFor(pe).fillSource === 'tape' &&
            this.tapeActive(symbol, observedAt, this.configFor(pe)))
        )
          continue;
        // decision 185: a resting limit fills on a minute that traded through its price. Decision 189: only a minute that
        // began after the order was placed — the placing minute's low may have printed before the order existed, and the
        // tape audit showed limits filled that no trade after placement ever reached (thin coins, where this fallback runs)
        if (pe.limit) {
          if (this.makerTape(pe)) continue; // Tape policy cannot infer a fill from historical/partial candle extrema.
          // A partial candle observed before expiry is usable; an OHLC range spanning
          // the deadline cannot prove that the touch happened while the order rested.
          if (
            (pe.limit.quoteAnchor === undefined || tradedVolume(bar.volume)) &&
            bar.time >= Math.max(pe.dueAt, pe.makerObservedFrom ?? pe.at) &&
            (pe.depthObservedFrom === undefined || bar.time > pe.depthObservedFrom) &&
            bar.time < pe.limit.expiresAt &&
            Math.min(observedAt, barClosedAt) <= pe.limit.expiresAt &&
            this.limitTouched(pe, bar.low, bar.high)
          ) {
            const fill = () => {
              const pos = this.fillLimit(pe, observedAt, bar.time, { kind: 'candle', ...bar });
              if (pos) {
                const stop = restingEntryStop(pos, bar, this.configFor(pos), observedAt);
                if (stop && this.applyFills(pos, [stop], { source: 'candle-model' }))
                  this.recordPath(
                    pos,
                    stop.price,
                    observedAt,
                    stop.reason,
                    'resting entry minute crossed stop (candle)',
                  );
              }
            };
            // Entry and its already-observed stop must commit together. Otherwise a
            // failed stop write leaves an entry whose saved baseline erases that low.
            if (this.decisionActive) fill();
            else {
              try {
                this.commitWithCheckpoint(fill, undefined, pe);
              } catch (e) {
                log.error(`resting candle fill for #${pe.id} ${symbol} rolled back: ${String(e)}`);
              }
            }
          }
          continue;
        }
        if (observedAt >= pe.dueAt) this.fillPending(pe, bar.close, observedAt, 'candle', observedAt);
      }
    }
    this.housekeeping(observedAt);
    for (const pos of [...this.open.values()]) {
      if (pos.symbol !== symbol) continue;
      if (this.causal(pos)) {
        // Recovery candles cannot submit a past client order or retrospectively move a stop.
        if (!historical && observedAt >= pos.entryAt && !this.tapeActive(symbol, observedAt)) {
          // The entry minute's low may have printed before the fill. Later minutes are entirely
          // after entry: a wick through the stop must fill, and the favourable extreme must trail.
          const lastEntryAt = pos.fills.reduce(
            (at, f) => (f.reason === 'entry' ? Math.max(at, f.at) : at),
            pos.entryAt,
          );
          const entryMinute = Math.floor(lastEntryAt / 60_000) * 60_000;
          if (
            (pos.executionPlan?.executionVersion ?? pos.policy?.sim ?? 0) >= CAUSAL_CANDLE_VERSION &&
            bar.time > entryMinute
          )
            this.causalCandle(pos, bar, observedAt);
          else this.causalPrice(pos, bar.close, observedAt);
        }
        const st = this.configFor(pos).structureTrail;
        if (
          !historical &&
          pos.status === 'open' &&
          !this.exitExecution.active(pos.id) &&
          st?.enabled &&
          st.books.includes(this.book === 0 ? 'account' : 'shadow')
        ) {
          const level = this.structureFor?.(pos.symbol, pos.tf);
          if (level) {
            const probe = structuredClone(pos);
            modelTrail(probe, bar, { level });
            this.exitExecution.amend(pos, probe.sl, observedAt, this.configFor(pos).latencyMs);
          }
        }
        continue;
      }
      const previous = pos.lastPriceBar;
      const pcfg = this.configFor(pos);
      if (pcfg.fillSource === 'tape' && this.tapeActive(symbol, observedAt, pcfg)) {
        if (observedAt >= pos.entryAt) pos.lastPriceBar = { ...bar };
        continue;
      }
      const slBefore = pos.sl;
      const fills = applyLiveBar(
        pos,
        bar,
        pcfg,
        eventAt,
        (pcfg.trailAtrMult ?? 0) > 0 ? this.atrFor?.(pos.symbol, pos.tf) : undefined,
      );
      const maxHold = pos.executionPlan?.maxHoldMinutes;
      if (!historical && pos.status === 'open' && maxHold && eventAt - pos.entryAt >= maxHold * 60_000)
        fills.push(fillExit(pos, bar.close, pos.qtyOpen, 'plan_time', eventAt, pcfg, true));
      if (fills.length) this.applyFills(pos, fills, { source: 'candle-model' });
      // decision 178: the structure stop of the last closed bar of the position's timeframe, over the trail, from the next minute on
      const st = pcfg.structureTrail;
      if (
        pos.status === 'open' &&
        st?.enabled &&
        this.structureFor &&
        st.books.includes(this.book === 0 ? 'account' : 'shadow')
      ) {
        const level = this.structureFor(pos.symbol, pos.tf);
        if (level) modelTrail(pos, bar, { level });
      }
      for (const f of fills) this.recordPath(pos, f.price, eventAt, f.reason, `${f.qty} at ${f.price}`);
      if (pos.sl !== slBefore && pos.status === 'open') {
        this.recordPath(pos, bar.close, eventAt, 'stop moved', `${slBefore} → ${pos.sl}`);
        this.persist(pos);
        // The exchange mirror edits its resting stop from this event. Do not wait for the sweep.
        this.emit('position', { type: 'updated', position: pos });
      }
      if (pos.status === 'open') this.recordPath(pos, bar.close, eventAt);
      if (pos.status === 'open' && !historical) {
        const sf = earlyStallExit(pos, bar.close, eventAt, pcfg);
        if (sf) this.applyFills(pos, [sf]);
      }
      if (pos.status === 'open' && pcfg.trendExit?.enabled && !historical) {
        const f = trendExit(
          pos,
          this.trendFor?.(pos.symbol, pos.tf, pcfg.trendExit?.emaLen),
          bar.close,
          eventAt,
          pcfg,
        );
        if (f) this.applyFills(pos, [f]);
      } else if (pos.lastPriceBar !== previous) this.persist(pos);
    }
    this.recordEquity(false);
  }

  // ---- exchange-authoritative fills (execution, decision 46) ----
  // The paper book decides intent; when an executor mirrors it, what the exchange actually filled is
  // what the book records. These restate fills the simulator already booked, or book fills the
  // exchange made on its own (a resting stop that triggered on mark price).

  /** Restate the entry from the exchange fill. A fill of zero contracts voids the position: the exchange never held it. */
  adoptEntryFill(
    id: number,
    f: { price: number | null; qty: number; fee: number | null; at?: number },
  ): Position | undefined {
    const pos = this.open.get(id);
    if (!pos) return undefined;
    if (!(f.qty > 0)) {
      this.voidPosition(id, 'exchange-unfilled');
      return undefined;
    }
    const entry = pos.fills[0];
    if (pos.qtyOpen !== pos.qty) {
      log.error(`adoptEntryFill #${id}: position already partly exited; entry not restated`);
      return pos;
    }
    const before = structuredClone(pos);
    const price = f.price ?? entry.price;
    const cfg = this.configFor(pos);
    const fee = f.fee ?? (f.qty === pos.qty ? entry.fee : (entry.fee * f.qty) / pos.qty);
    pos.entryPrice = price;
    pos.qty = f.qty;
    pos.qtyOpen = f.qty;
    pos.legs = splitLegs(f.qty, cfg.tpSplit, pos.tp.length);
    pos.fees += fee - entry.fee;
    Object.assign(entry, { price, qty: f.qty, fee, ...(f.at ? { at: f.at } : {}) });
    if (pos.sl !== null) pos.riskAmount = Math.abs(price - pos.sl) * f.qty * pos.contractValue;
    pos.liqPrice = liquidationPrice(
      pos.side,
      price,
      pos.marginLeverage ?? pos.leverage ?? 0,
      cfg,
      pos.maintenanceMarginPct,
    );
    try {
      this.db.transaction(() => {
        this.db.run(
          "UPDATE orders SET price=?, qty=?, fee=?, price_source='exchange' WHERE id=(SELECT id FROM orders WHERE position_id=? AND reason='entry' AND bt=? ORDER BY id ASC LIMIT 1)",
          price,
          f.qty,
          fee,
          pos.id,
          this.book,
        );
        this.persist(pos);
      });
    } catch (e) {
      Object.assign(pos, before);
      throw e;
    }
    this.emit('position', { type: 'updated', position: pos });
    this.recordEquity(true);
    this.logInfo(
      `ENTRY RESTATED #${pos.id} ${pos.symbol}: ${f.qty} @ ${price} fee ${fee.toFixed(4)} (exchange)`,
    );
    return pos;
  }

  /** Remove a position the exchange never opened: nothing was risked, so nothing is recorded as a trade. */
  voidPosition(id: number, reason: string): boolean {
    const pos = this.open.get(id);
    if (!pos) return false;
    this.open.delete(id);
    this.db.transaction(() => {
      this.db.run('DELETE FROM position_path WHERE position_id=?', id);
      this.db.run('DELETE FROM orders WHERE position_id=?', id);
      this.db.run('DELETE FROM positions WHERE id=?', id);
      if (pos.signalId) this.db.updateSignalAction(pos.signalId, `rejected:${reason}`, null);
    });
    this.lastPathAt.delete(id);
    this.peakSeen.delete(id);
    this.emit('position', { type: 'voided', position: pos, reason });
    this.recordEquity(true);
    log.warn(`VOID #${id} ${pos.symbol} ${pos.side} x${pos.qty}: ${reason}`);
    return true;
  }

  /** Book an exit the exchange made that the simulator has not seen (its resting stop or target filled). */
  adoptExitFill(
    id: number,
    f: { price: number; qty: number; fee: number | null; reason: string; at: number },
  ): Position | undefined {
    const pos = this.open.get(id);
    if (!pos || !(f.qty > 0)) return undefined;
    const cfg = this.configFor(pos);
    const leg = Number(f.reason.match(/^tp(\d)$/)?.[1] ?? 0);
    if (leg > 0 && pos.tpHit[leg - 1] !== undefined) pos.tpHit[leg - 1] = true;
    const fill = fillExit(pos, f.price, f.qty, f.reason, f.at, cfg, false);
    if (f.fee !== null) {
      pos.fees += f.fee - fill.fee;
      fill.fee = f.fee;
    }
    this.applyFills(pos, [fill], { source: 'exchange' });
    this.recordPath(pos, f.price, f.at, f.reason, `${f.qty} at ${f.price} (exchange)`);
    this.logInfo(`EXIT ADOPTED #${pos.id} ${pos.symbol} ${f.reason} ${f.qty} @ ${f.price} (exchange)`);
    return pos;
  }

  /** Restate the price and fee of a fill the simulator already booked (its last fill with this reason) from the exchange's. */
  restateFill(
    id: number,
    reason: string,
    f: { price: number | null; fee: number | null },
  ): Position | undefined {
    const order = this.db.get<{ id: number }>(
      'SELECT id FROM orders WHERE position_id=? AND reason=? AND bt=? ORDER BY id DESC LIMIT 1',
      id,
      reason,
      this.book,
    );
    return order ? this.restateOrderFill(order.id, f) : this.position(id);
  }

  /** Exact journal identity prevents a retry from restating a different exit with the same reason. */
  restateOrderFill(
    orderId: number,
    f: { price: number | null; fee: number | null },
    commit?: () => unknown,
  ): Position | undefined {
    const order = this.db.get<any>('SELECT * FROM orders WHERE id=? AND bt=?', orderId, this.book);
    if (!order) return undefined;
    const pos = this.open.get(order.position_id) ?? this.position(order.position_id);
    if (!pos) return undefined;
    const ids = this.db.all<{ id: number }>(
      'SELECT id FROM orders WHERE position_id=? AND bt=? ORDER BY id',
      pos.id,
      this.book,
    );
    const fill =
      pos.fills.find((x) => x.orderId === orderId) ?? pos.fills[ids.findIndex((x) => x.id === orderId)];
    if (!fill || fill.reason !== order.reason || fill.qty !== order.qty || fill.reason === 'funding')
      throw new Error('journal fill identity mismatch');
    const reason = fill.reason;
    const price = f.price ?? fill.price,
      fee = f.fee ?? fill.fee;
    if (!(price > 0) || !Number.isFinite(price) || !Number.isFinite(fee))
      throw new Error('invalid exchange cash accounting');
    const before = structuredClone(pos);
    try {
      this.db.transaction(() => {
        if (reason === 'entry') {
          pos.entryPrice = price;
          if (pos.slOriginal !== null)
            pos.riskAmount = Math.abs(price - pos.slOriginal) * pos.qty * pos.contractValue;
          pos.liqPrice = liquidationPrice(
            pos.side,
            price,
            pos.marginLeverage ?? pos.leverage ?? 0,
            this.configFor(pos),
            pos.maintenanceMarginPct,
          );
          // Late entry prices affect every already booked exit; funding remains a separate cashflow.
          for (const x of pos.fills.filter((x) => x.reason !== 'entry' && x.reason !== 'funding')) {
            const pnl = pnlOf(pos, x.price, x.qty);
            pos.realizedPnl += pnl - x.pnl;
            x.pnl = pnl;
          }
        }
        const pnl = reason === 'entry' ? 0 : pnlOf(pos, price, fill.qty);
        pos.realizedPnl += pnl - fill.pnl;
        pos.fees += fee - fill.fee;
        Object.assign(fill, { orderId, price, fee, pnl });
        // Actual cash commission alone cannot prove a waiver or voucher use. Drop modeled attribution.
        delete fill.feeGross;
        delete fill.feeDiscount;
        delete fill.feeWaived;
        if (pos.status === 'closed' && pos.fills.at(-1) === fill) pos.exitPrice = price;
        this.db.run(
          "UPDATE orders SET price=?, fee=?, price_source='exchange' WHERE id=? AND bt=?",
          price,
          fee,
          orderId,
          this.book,
        );
        this.persist(pos);
        commit?.();
      });
    } catch (e) {
      Object.assign(pos, before);
      this.closedCache = null;
      throw e;
    }
    if (pos.status === 'closed') {
      this.refreshClosedPosition(pos.id);
      this.publishStats();
    } else this.emit('position', { type: 'updated', position: pos });
    this.recordEquity(true);
    this.logInfo(
      `FILL RESTATED #${pos.id} ${pos.symbol} ${reason}: ${fill.qty} @ ${price} fee ${fee.toFixed(4)} (exchange)`,
    );
    return pos;
  }

  closeForFunding(id: number, at: number): boolean {
    const pos = this.open.get(id);
    if (!pos) return false;
    const cfg = this.configFor(pos);
    if (this.causal(pos)) {
      const request = () =>
        this.requestExit(pos, 'funding-avoid', pos.qtyOpen, this.mark(pos.symbol) ?? pos.entryPrice, at);
      if (this.decisionActive) request();
      else this.commitDecision(request);
      return true; // accepted; margin stays reserved until the report, while the funding re-entry block starts now
    }
    const px = this.quotes?.executable(
      pos.symbol,
      pos.side === 'long' ? 'sell' : 'buy',
      cfg.quoteMaxAgeMs,
      at,
    );
    if (!(px && px > 0)) return false;
    return this.applyFills(pos, [fillExit(pos, px, pos.qtyOpen, 'funding-avoid', at, cfg, 'quoted')], {
      ref: px,
      source: 'quote',
    });
  }

  supportsVerifiedExit(position: Position): boolean {
    return this.causal(position);
  }

  closeManual(id: number, reason = 'manual', at = this.now()): Position | undefined {
    const pos = this.open.get(id);
    if (!pos) return undefined;
    const px = this.marks.get(pos.symbol) ?? pos.entryPrice;
    this.applyFills(pos, [fillExit(pos, px, pos.qtyOpen, reason, at, this.configFor(pos), true)]);
    return pos;
  }

  /** Close every open position that belongs to one scanner (used when a scanner is removed/disabled). */
  closeScanner(scannerId: string, reason = 'removed'): number {
    let n = 0;
    for (const p of [...this.open.values()])
      if (p.scannerId === scannerId && this.closeManual(p.id, reason)) n++;
    return n;
  }

  closeAll(reason = 'manual', at = this.now()): number {
    let n = 0;
    for (const id of [...this.pending.keys()]) this.cancelPending(id, reason);
    for (const id of [...this.open.keys()]) if (this.closeManual(id, reason, at)) n++;
    return n;
  }

  /**
   * Start the book again at its initial equity. The record is archived, not deleted: positions and
   * orders move to book `-(book + 1)` where every live query ignores them and the forensics keep
   * them (a reset used to erase the trades that prompted it).
   */
  reset(): void {
    const archive = -(this.book + 1);
    this.db.transaction(() => {
      this.db.run(`UPDATE positions SET bt=? WHERE bt=${this.book}`, archive);
      this.db.run(`UPDATE orders SET bt=? WHERE bt=${this.book}`, archive);
      this.db.run(
        'UPDATE paper_exit_intents SET status=?,last_error=?,updated_at=? WHERE book=? AND status IN (?,?)',
        'cancelled',
        'book reset',
        this.now(),
        this.book,
        'waiting',
        'partial',
      );
      this.db.run(
        "UPDATE paper_maker_orders SET status='cancelled',reason='book reset',updated_at=? WHERE book=? AND status='partial'",
        this.now(),
        this.book,
      );
      if (this.book === 0) {
        this.db.run('DELETE FROM equity');
        this.db.run("UPDATE signals SET action='reset', position_id=NULL WHERE position_id IS NOT NULL");
      }
    });
    this.open.clear();
    this.pending.clear();
    this.closedCache = null;
    this.db.kvSet(`${this.kvPrefix}.initialEquity`, this.paper.initialEquity);
    this.db.kvSet(`${this.kvPrefix}.resetAt`, this.now());
    this.peak = this.paper.initialEquity;
    this.maxDd = 0;
    this.db.kvSet('paper.peakEquity', this.peak);
    this.db.kvSet('paper.maxDrawdownPct', 0);
    this.recordEquity(true);
    this.publishStats();
    log.warn('paper account reset');
  }

  // ---- stats ----

  private publishStats() {
    if (this.listenerCount('stats')) this.emit('stats', this.stats());
  }

  /** Operational totals without rebuilding dashboard groupings on the price loop. */
  operationalStats(): any {
    const closed = this.closedPositions(),
      initial = this.initialEquity;
    const g = computeStats(closed, initial);
    const open = [...this.open.values()];
    const closedPnl = closed.reduce((n, p) => n + p.realizedPnl - p.fees, 0);
    return {
      ...g,
      profitFactor: fin(g.profitFactor),
      equity: this.equity(),
      ...(this.missingRecoveryMark() ? { equityPending: true } : {}),
      initialEquity: initial,
      closedPnl,
      closedFees: g.fees,
      openPnl: open.reduce(
        (n, p) => n + p.realizedPnl - p.fees + unrealized(p, this.marks.get(p.symbol) ?? p.entryPrice),
        0,
      ),
      openFees: open.reduce((n, p) => n + p.fees, 0),
      peakEquity: this.peakEquity(),
      drawdownPct: this.drawdownPct(),
      maxDrawdownPct: this.maxDrawdownPct(),
      openPositions: this.open.size,
      pendingEntries: this.pending.size,
    };
  }

  /** Exact committed row for coalesced reporting events; never recovers or adopts policy. */
  readModelPosition(id: number): Position | undefined {
    if (!this.db.readOnly) throw Error('read model requires a read-only journal');
    const row = this.db.get<any>(
      'SELECT * FROM positions WHERE id=? AND bt=? AND status IN (?,?)',
      id,
      this.book,
      'open',
      'closed',
    );
    return row ? this.readPosition(row) : undefined;
  }

  /** Passive projection only: no recovery, admission, fill, amendment or observer callback. */
  refreshReadModel(): void {
    if (!this.db.readOnly) throw Error('read model requires a read-only journal');
    this.open.clear();
    this.pending.clear();
    this.closedCache = null;
    this.loadPeak();
    for (const row of this.db.all<any>(
      'SELECT * FROM positions WHERE bt=? AND status IN (?,?)',
      this.book,
      'open',
      'pending',
    )) {
      if (row.status === 'open') this.open.set(row.id, this.readPosition(row));
      else {
        const j = safe(row.fills, {});
        const entry = j.limitEntry ?? j.reclaimSetup ?? j.pendingEntry;
        if (entry) this.pending.set(row.id, { ...entry, id: row.id });
      }
    }
  }

  stats(): any {
    const closed = this.closedPositions();
    const initial = this.initialEquity;
    const g = computeStats(closed, initial);
    const byScanner: Record<string, TradeStats & { open: number; unrealized: number }> = {};
    const bySymbol: Record<string, { trades: number; pnl: number }> = {};
    const grouped = new Map<string, { closed: Position[]; open: number; unrealized: number }>();
    const group = (id: string) => {
      let row = grouped.get(id);
      if (!row) {
        row = { closed: [], open: 0, unrealized: 0 };
        grouped.set(id, row);
      }
      return row;
    };
    for (const p of closed) group(p.scannerId).closed.push(p);
    for (const p of this.open.values()) {
      const row = group(p.scannerId);
      row.open++;
      row.unrealized += unrealized(p, this.marks.get(p.symbol) ?? p.entryPrice);
    }
    for (const [id, row] of grouped) {
      const s = computeStats(row.closed, initial) as any;
      s.open = row.open;
      s.unrealized = row.unrealized;
      byScanner[id] = s;
    }
    for (const p of closed) {
      const b = bySymbol[p.symbol] ?? (bySymbol[p.symbol] = { trades: 0, pnl: 0 });
      b.trades++;
      b.pnl += p.realizedPnl - p.fees;
    }
    // closed = the journal (what the Trades page sums); open = every open position's banked legs, fees and mark.
    // equity = initial + closedPnl + openPnl, so no figure on the Overview can disagree with another.
    const open = [...this.open.values()];
    const closedPnl = closed.reduce((a, p) => a + p.realizedPnl - p.fees, 0);
    const openPnl = open.reduce(
      (a, p) => a + p.realizedPnl - p.fees + unrealized(p, this.marks.get(p.symbol) ?? p.entryPrice),
      0,
    );
    return {
      equity: this.equity(),
      ...(this.missingRecoveryMark() ? { equityPending: true } : {}),
      initialEquity: initial,
      closedPnl,
      closedFees: g.fees,
      openPnl,
      openFees: open.reduce((a, p) => a + p.fees, 0),
      peakEquity: this.peakEquity(),
      drawdownPct: this.drawdownPct(),
      maxDrawdownPct: this.maxDrawdownPct(),
      openPositions: this.open.size,
      pendingEntries: this.pending.size,
      trades: g.trades,
      wins: g.wins,
      losses: g.losses,
      winRatePct: g.winRatePct,
      profitFactor: fin(g.profitFactor),
      avgR: g.avgR,
      expectancy: g.expectancy,
      byScanner: mapFin(byScanner),
      bySymbol,
    };
  }

  /** Closed positions grouped by scanner, so a full scanner list does not rescan the array per scanner. */
  closedByScanner(): Map<string, Position[]> {
    const m = new Map<string, Position[]>();
    for (const p of this.closedPositions()) {
      const l = m.get(p.scannerId);
      if (l) l.push(p);
      else m.set(p.scannerId, [p]);
    }
    return m;
  }

  /** Open-position counts per scanner, same reason. */
  openCountByScanner(): Map<string, number> {
    const m = new Map<string, number>();
    for (const p of this.open.values()) m.set(p.scannerId, (m.get(p.scannerId) ?? 0) + 1);
    return m;
  }

  scannerStats(id: string, pre?: { closed: Map<string, Position[]>; open: Map<string, number> }) {
    if (pre) {
      const s: any = computeStats(pre.closed.get(id) ?? [], this.initialEquity);
      s.profitFactor = fin(s.profitFactor);
      s.open = pre.open.get(id) ?? 0;
      s.pnlPct = this.initialEquity ? (s.pnl / this.initialEquity) * 100 : 0;
      return s;
    }
    const closed = this.closedPositions().filter((p) => p.scannerId === id);
    const s: any = computeStats(closed, this.initialEquity);
    s.profitFactor = fin(s.profitFactor);
    s.open = [...this.open.values()].filter((p) => p.scannerId === id).length;
    s.pnlPct = this.initialEquity ? (s.pnl / this.initialEquity) * 100 : 0;
    return s;
  }

  equityCurve(scannerId: string | null, limit = 2000) {
    if (!scannerId)
      return this.db
        .all<any>(
          'SELECT at, equity, realized, unrealized FROM equity WHERE scanner_id IS NULL ORDER BY at DESC LIMIT ?',
          limit,
        )
        .reverse();
    // per-scanner curve derived from closed trades
    const closed = this.closedPositions().filter((p) => p.scannerId === scannerId);
    let eq = 0;
    const out = [{ at: closed[0]?.entryAt ?? this.now(), equity: 0, realized: 0, unrealized: 0 }];
    for (const p of closed) {
      eq += p.realizedPnl - p.fees;
      out.push({ at: p.exitAt!, equity: eq, realized: eq, unrealized: 0 });
    }
    return out.slice(-limit);
  }

  // ---- persistence ----

  private nextId(): number {
    const r = this.db.run(
      "INSERT INTO positions(status, scanner_id, scanner_name, symbol, tf, side, qty, qty_open, contract_value, entry_price, entry_at, bt) VALUES ('pending','','','','','long',0,0,0,0,0,?)",
      this.book,
    );
    return Number(r.lastInsertRowid);
  }

  /**
   * The path a trade takes, from entry to exit.
   *
   * `worstR` is the worst result *observed while sampling*, so a trade that runs up immediately and
   * never returns has a positive worst — it is the drawdown seen, not an assumption about the ticks
   * between samples.
   *
   * A closed trade in the database says where it ended but nothing about how it got there: the row
   * cannot answer "was it in profit before the stop", which is the first question anyone asks of a
   * loss. One row per sample or level event fixes that, and the peak and worst excursion are kept on
   * the position itself so the common question needs no replay at all.
   */
  private lastPathAt = new Map<number, number>();
  private peakSeen = new Map<number, number>();
  private readonly pathEveryMs = 60_000;

  private recordPath(p: Position, price: number, at: number, event?: string, note?: string): void {
    if (!(p.riskAmount > 0) || !(Number.isFinite(price) && price > 0)) return;
    const r = openR(p, price);
    let moved = false;
    // the trail raises peakR itself from intra-bar highs, so the timestamp is taken from whenever the
    // magnitude last increased — the bar on which the peak was observed, not a separate estimate
    p.peakR = Math.max(p.peakR ?? -Infinity, r);
    if ((p.peakR ?? -Infinity) > (this.peakSeen.get(p.id) ?? -Infinity)) {
      this.peakSeen.set(p.id, p.peakR!);
      p.peakAt = at;
      moved = true;
    }
    if (r < (p.worstR ?? Infinity)) {
      p.worstR = r;
      p.worstAt = at;
      moved = true;
    }
    // written straight away: a fill persists the position before this runs, and a closed trade is
    // never persisted again, so waiting for the next persist would lose the peak of the last bar
    if (moved) {
      this.db.run(
        'UPDATE positions SET peak_r=?, peak_at=?, worst_r=?, worst_at=? WHERE id=?',
        p.peakR ?? null,
        p.peakAt ?? null,
        p.worstR ?? null,
        p.worstAt ?? null,
        p.id,
      );
      if (p.status === 'closed') this.refreshClosedPosition(p.id);
    }
    const last = this.lastPathAt.get(p.id) ?? 0;
    if (!event && at - last < this.pathEveryMs) return;
    this.lastPathAt.set(p.id, at);
    this.db.run(
      'INSERT INTO position_path(position_id, at, price, r, sl, event, note) VALUES (?,?,?,?,?,?,?)',
      p.id,
      at,
      price,
      r,
      p.sl ?? null,
      event ?? null,
      note ?? null,
    );
    if (p.status !== 'open') {
      this.lastPathAt.delete(p.id);
      this.peakSeen.delete(p.id);
    }
  }

  private persist(p: Position) {
    if (p.policy) {
      saveTradePolicy(this.db, p.policy);
      this.db.run(
        'UPDATE positions SET policy_id=?,policy_adopted_at=? WHERE id=?',
        p.policy.id,
        p.policy.adoptedAt ?? null,
        p.id,
      );
    }
    this.db.run(
      `UPDATE positions SET status=?, scanner_id=?, scanner_name=?, symbol=?, tf=?, side=?, qty=?, qty_open=?, contract_value=?, entry_price=?, entry_at=?, sl=?, sl_original=?, tp=?, tp_hit=?, break_even=?,
       realized_pnl=?, fees=?, risk_amount=?, levels_source=?, exit_at=?, exit_price=?, exit_reason=?, signal_id=?, fills=?, bt=? WHERE id=?`,
      p.status,
      p.scannerId,
      p.scannerName,
      p.symbol,
      p.tf,
      p.side,
      p.qty,
      p.qtyOpen,
      p.contractValue,
      p.entryPrice,
      p.entryAt,
      p.sl,
      p.slOriginal,
      JSON.stringify(p.tp),
      JSON.stringify(p.tpHit),
      p.breakEven ? 1 : 0,
      p.realizedPnl,
      p.fees,
      p.riskAmount,
      p.levelsSource,
      p.exitAt,
      p.exitPrice,
      p.exitReason,
      p.signalId,
      JSON.stringify({
        openedAt: p.openedAt,
        executionPlan: p.executionPlan,
        basket: p.basket,
        fills: p.fills,
        legs: p.legs,
        leverage: p.leverage,
        marginLeverage: p.marginLeverage,
        maintenanceMarginPct: p.maintenanceMarginPct,
        liqPrice: p.liqPrice,
        features: p.features,
        mlProb: p.mlProb,
        lastPriceBar: p.lastPriceBar,
        peakR: p.peakR,
        trailOff: p.trailOff,
        trailArmedAt: p.trailArmedAt,
        trailPeakR: p.trailPeakR,
        trailPeakAt: p.trailPeakAt,
      }),
      this.book,
      p.id,
    );
    this.db.run(
      'UPDATE positions SET peak_r=?, peak_at=?, worst_r=?, worst_at=?, config_fp=COALESCE(?, config_fp) WHERE id=?',
      p.peakR ?? null,
      p.peakAt ?? null,
      p.worstR ?? null,
      p.worstAt ?? null,
      p.configFp ?? null,
      p.id,
    );
  }

  private persistFill(p: Position, f: Fill, ctx: FillContext = {}) {
    const side = fillSide(p, f);
    // Funding is a cash adjustment, not a market execution with a quote/spread.
    const q = f.reason === 'funding' ? undefined : this.quotes?.markState?.(p.symbol);
    const saved = this.db.run(
      'INSERT INTO orders(at, position_id, scanner_id, symbol, side, qty, price, fee, reason, bt, ref_price, bid, ask, quote_at, price_source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      f.at,
      p.id,
      p.scannerId,
      p.symbol,
      side,
      f.qty,
      f.price,
      f.fee,
      f.reason,
      this.book,
      ctx.ref ?? null,
      q?.bestBid ?? null,
      q?.bestAsk ?? null,
      q?.quoteAt ?? null,
      ctx.source ?? null,
    );
    f.orderId = Number(saved.lastInsertRowid);
    this.executionIntent?.(Number(saved.lastInsertRowid), orderOf(p, f));
  }

  private applyFills(pos: Position, fills: Fill[], context: FillContext = {}): boolean {
    if (!this.settlingExit && this.causal(pos) && fills.some((f) => f.qty > 0 && f.liquidity !== 'maker')) {
      // Legacy decision helpers mutate before returning. Restore confirmed accounting,
      // then journal the intent; no fee, close event or free margin exists before a report.
      const f = fills.find((f) => f.qty > 0 && f.liquidity !== 'maker')!;
      const row = this.db.get<any>('SELECT * FROM positions WHERE id=? AND bt=?', pos.id, this.book);
      if (!row) throw Error('missing position for exit intent');
      const fresh = this.readPosition(row);
      for (const k of Object.keys(pos)) delete (pos as any)[k];
      Object.assign(pos, fresh);
      this.open.set(pos.id, pos);
      const run = () =>
        this.requestExit(
          pos,
          f.reason,
          Math.min(f.qty, pos.qtyOpen),
          context.ref ?? this.mark(pos.symbol) ?? f.price,
          this.now(),
        );
      if (this.decisionActive) run();
      else this.commitDecision(run);
      return false;
    }
    // Funding changes cash only; it must not cancel a still-resting entry remainder.
    const exitsExposure = fills.some((f) => f.qty > 0 && f.reason !== 'entry' && f.reason !== 'funding');
    // every fill and the position's new state commit together; the order events follow the commit
    try {
      this.db.transaction(() => {
        const pe = this.pending.get(pos.id);
        if (exitsExposure && pe?.makerPartial)
          this.partialMaker.save(pe.id, pe, 'cancelled', this.now(), 'exit filled: cancel maker remainder');
        for (const f of fills) this.persistFill(pos, f, context);
        this.persist(pos);
      });
    } catch (e: any) {
      // The write rolled back, so the database still holds the position as it was. The object the callers
      // mutated must agree with it (decision 85): restore every field from the row, keep the object identity,
      // and let the next price re-trigger the exit. Nothing is emitted for a fill that did not commit.
      const row = this.db.get<any>(`SELECT * FROM positions WHERE id=? AND bt=${this.book}`, pos.id);
      if (row) {
        const fresh = rowToPosition(row);
        for (const k of Object.keys(pos)) delete (pos as any)[k];
        Object.assign(pos, fresh);
        if (pos.status === 'open') this.open.set(pos.id, pos);
        else this.open.delete(pos.id);
      }
      log.error(
        `fills for #${pos.id} ${pos.symbol} were not persisted and were undone in memory: ${e?.message ?? e}`,
      );
      if (this.decisionActive) throw e;
      return false;
    }
    if (exitsExposure && this.pending.get(pos.id)?.makerPartial) {
      this.pending.delete(pos.id);
      this.emit('pending', { type: 'cancelled', id: pos.id, reason: 'exit filled: cancel maker remainder' });
    }
    for (const f of fills) this.emit('order', orderOf(pos, f));
    if (pos.status === 'closed') {
      this.open.delete(pos.id);
      this.refreshClosedPosition(pos.id);
      this.emit('position', { type: 'closed', position: pos });
      this.emit('trade', tradeOf(pos));
      this.logInfo(
        `${this.book ? 'INCUBATOR ' : ''}CLOSE ${pos.side.toUpperCase()} ${pos.symbol} x${pos.qty} ${pos.exitReason} pnl ${(pos.realizedPnl - pos.fees).toFixed(2)} [${pos.scannerId}]`,
      );
      this.recordEquity(true);
      this.publishStats();
    } else {
      this.emit('position', { type: 'updated', position: pos });
    }
    return true;
  }

  private recordEquity(force: boolean) {
    // the equity table and the drawdown alert belong to the live account only
    if (this.book !== 0 || this.missingRecoveryMark()) return;
    const now = this.now();
    const eq = this.equity();
    if (
      !force &&
      !this.recoveringEquity &&
      (now - this.lastEquityPoint < 60_000 || Math.abs(eq - this.lastEquityValue) < 1e-9)
    )
      return;
    this.db.run(
      'INSERT INTO equity(at, scanner_id, equity, realized, unrealized) VALUES (?,?,?,?,?)',
      now,
      null,
      eq,
      this.realizedPnl(),
      this.unrealizedPnl(),
    );
    this.lastEquityPoint = now;
    this.lastEquityValue = eq;
    this.recoveringEquity = false;
  }

  orders(limit = 200) {
    const rows = this.db.all<any>(
      `SELECT o.id, o.at, o.position_id positionId, o.scanner_id scannerId, o.symbol, o.side, o.qty, o.price, o.fee, o.reason, o.price_source priceSource, a.state accountingState,a.confirmed_qty confirmedQty,a.expected_qty expectedQty, p.fills positionFills FROM orders o LEFT JOIN positions p ON p.id=o.position_id LEFT JOIN execution_accounting a ON a.source_order_id=o.id WHERE o.bt=${this.book} ORDER BY o.at DESC, o.id DESC LIMIT ?`,
      limit,
    );
    return rows.map(({ positionFills, ...o }) => ({
      ...o,
      liquidity:
        (safe(positionFills, { fills: [] }).fills as Fill[]).find((f) => f.orderId === o.id)?.liquidity ??
        null,
      pnl:
        o.reason === 'funding'
          ? ((safe(positionFills, { fills: [] }).fills as Fill[]).find(
              (f) => f.reason === 'funding' && f.at === o.at,
            )?.pnl ?? null)
          : null,
    }));
  }

  trades(opts: TradeFilter & { limit?: number } = {}) {
    return this.journalTrades(this.filterClosed(opts).slice(0, opts.limit ?? 200));
  }

  /** Preserve the journal's newest-N boundary before excluding plan trades.
   * Fetch report rows in bounded batches without loading every closed policy. */
  *learningTrades(limit: number, since?: number) {
    const ids = this.db
      .all<{ id: number; scanner_id: string; exit_at: number }>(
        "SELECT id,scanner_id,exit_at FROM positions WHERE bt=? AND status='closed' ORDER BY exit_at DESC,id DESC LIMIT ?",
        this.book,
        limit,
      )
      .filter((r) => since === undefined || (r.exit_at >= since && !r.scanner_id.startsWith('plan:')));
    const trades: ReturnType<typeof tradeOf>[] = [];
    for (let i = 0; i < ids.length; i += 96) {
      const chunk = ids.slice(i, i + 96).map((r) => r.id);
      const rows = this.db.all<any>(
        `SELECT * FROM positions WHERE id IN (${chunk.map(() => '?').join(',')}) ORDER BY exit_at DESC,id DESC`,
        ...chunk,
      );
      for (const row of rows) trades.push(tradeOf(rowToPosition(row)));
      yield;
    }
    return trades;
  }

  private journalTrades(positions: Position[]) {
    const pending = new Set(
      this.db
        .all<{ id: number }>(
          "SELECT DISTINCT position_id id FROM execution_accounting WHERE state!='complete'",
        )
        .map((r) => r.id),
    );
    return positions.map((p) => ({ ...tradeOf(p), accountingPending: pending.has(p.id) }));
  }

  /** Decision 190: one page of the journal, every filter applied before paging, with the count and totals of all matches. */
  tradesPage(opts: TradeFilter & { limit?: number; offset?: number } = {}) {
    const all = this.filterClosed(opts);
    const limit = Math.max(1, Math.min(2000, opts.limit ?? 300)),
      offset = Math.max(0, opts.offset ?? 0);
    const trades = this.journalTrades(all.slice(offset, offset + limit));
    const pending = new Set(
      this.db
        .all<{ id: number }>(
          "SELECT DISTINCT position_id id FROM execution_accounting WHERE state!='complete'",
        )
        .map((r) => r.id),
    );
    let pnl = 0,
      fees = 0;
    for (const p of all) {
      const t = tradeOf(p);
      pnl += t.pnl;
      fees += t.fees ?? 0;
    }
    return {
      total: all.length,
      offset,
      limit,
      pnl,
      fees,
      accountingPending: all.filter((p) => pending.has(p.id)).length,
      from: all.length ? all[all.length - 1].exitAt : null,
      to: all.length ? all[0].exitAt : null,
      trades,
    };
  }

  /** Closed positions matching the filter, newest first. */
  private filterClosed(o: TradeFilter): Position[] {
    let list = this.closedPositions();
    if (o.scanner) list = list.filter((p) => p.scannerId === o.scanner);
    if (o.symbol) list = list.filter((p) => p.symbol === o.symbol);
    if (o.group || o.sector) list = list.filter((p) => matchesClass(classOf(p.symbol), o.group, o.sector));
    if (o.reason) list = list.filter((p) => p.exitReason === o.reason);
    if (o.tf) list = list.filter((p) => p.tf === o.tf);
    if (o.side) list = list.filter((p) => p.side === o.side);
    if (o.from) list = list.filter((p) => (p.exitAt ?? 0) >= o.from!);
    if (o.to) list = list.filter((p) => (p.exitAt ?? 0) < o.to!);
    return list.slice().reverse();
  }
}

function fin(v: number | null): number | null {
  return v === null || !Number.isFinite(v) ? (v === Infinity ? 999 : null) : v;
}
function mapFin<T extends Record<string, any>>(o: T): T {
  for (const k of Object.keys(o)) o[k].profitFactor = fin(o[k].profitFactor);
  return o;
}

export interface TradeFilter {
  scanner?: string;
  symbol?: string;
  reason?: string;
  tf?: string;
  side?: string;
  from?: number;
  to?: number;
  group?: string;
  sector?: string;
}

export function rowToPosition(r: any): Position {
  const extra = safe(r.fills, { fills: [], legs: [] });
  return {
    executionPlan: extra.executionPlan,
    basket: extra.basket,
    id: r.id,
    status: r.status,
    scannerId: r.scanner_id,
    scannerName: r.scanner_name,
    symbol: r.symbol,
    tf: r.tf,
    side: r.side,
    qty: r.qty,
    qtyOpen: r.qty_open,
    contractValue: r.contract_value,
    entryPrice: r.entry_price,
    entryAt: r.entry_at,
    openedAt: extra.openedAt ?? r.entry_at,
    sl: r.sl,
    slOriginal: r.sl_original,
    tp: safe(r.tp, []),
    tpHit: safe(r.tp_hit, []),
    legs: extra.legs ?? [],
    leverage: extra.leverage ?? 0,
    marginLeverage: extra.marginLeverage ?? extra.leverage ?? 0,
    maintenanceMarginPct: extra.maintenanceMarginPct ?? undefined,
    liqPrice: extra.liqPrice ?? null,
    features: extra.features,
    mlProb: extra.mlProb ?? null,
    lastPriceBar: extra.lastPriceBar,
    peakR: r.peak_r ?? extra.peakR ?? undefined,
    peakAt: r.peak_at ?? undefined,
    worstR: r.worst_r ?? undefined,
    worstAt: r.worst_at ?? undefined,
    trailOff: extra.trailOff,
    trailArmedAt: extra.trailArmedAt,
    trailPeakR: extra.trailPeakR,
    trailPeakAt: extra.trailPeakAt,
    breakEven: Boolean(r.break_even),
    realizedPnl: r.realized_pnl,
    fees: r.fees,
    riskAmount: r.risk_amount,
    levelsSource: r.levels_source ?? 'script',
    exitAt: r.exit_at,
    exitPrice: r.exit_price,
    exitReason: r.exit_reason,
    signalId: r.signal_id,
    fills: extra.fills ?? [],
    bt: Boolean(r.bt),
    configFp: r.config_fp ?? undefined,
  };
}
function safe(s: string, d: any) {
  try {
    return JSON.parse(s);
  } catch {
    return d;
  }
}

/**
 * `mark` is the last traded price the engine values the position at; `exchangeMark` is Delta's own
 * mark price, the reference an exchange liquidates against. They are different numbers and the UI
 * must not present one as the other.
 */
export function positionView(
  p: Position,
  mark?: number,
  exchangeMark?: number | null,
  cfg?: PaperConfig,
  now = Date.now(),
) {
  const m = mark ?? p.entryPrice;
  const offer = cfg?.scalperOffer;
  const openedAt = p.openedAt ?? p.entryAt;
  // Eligibility is advisory until each closing fill. Use the same frozen policy as fillExit.
  const scalperUntil =
    p.symbol === 'ETHUSD' && cfg?.ethScannerPaper && offer && closingFeeWaived(p, openedAt, 'manual', cfg)
      ? openedAt + (offer.majors.includes(p.symbol) ? offer.majorsMinutes : offer.othersMinutes) * 60_000
      : null;
  return {
    ...(scalperUntil !== null ? { scalperUntil } : {}),
    policyId: p.policy?.id ?? null,
    strategyId: p.policy?.strategyId ?? null,
    policyAdoptedAt: p.policy?.adoptedAt ?? null,
    basket: p.basket,
    id: p.id,
    scannerId: p.scannerId,
    scannerName: p.scannerName,
    symbol: p.symbol,
    tf: p.tf,
    side: p.side,
    qty: p.qty,
    qtyOpen: p.qtyOpen,
    contractValue: p.contractValue,
    entryPrice: p.entryPrice,
    entryAt: p.entryAt,
    sl: p.sl,
    slOriginal: p.slOriginal,
    tp: p.tp,
    tpHit: p.tpHit,
    breakEven: p.breakEven,
    markPrice: m,
    // contracts allocated to each target: a zero leg can never fill, so the UI must not imply it will
    legs: p.legs,
    peakR: p.peakR ?? null,
    unrealizedPnl: unrealized(p, m),
    realizedPnl: p.realizedPnl,
    fees: p.fees,
    riskAmount: p.riskAmount,
    rMultiple: p.riskAmount ? (p.realizedPnl - p.fees + unrealized(p, m)) / p.riskAmount : null,
    levelsSource: p.levelsSource,
    leverage: p.leverage,
    marginLeverage: p.marginLeverage,
    maintenanceMarginPct: p.maintenanceMarginPct ?? null,
    liqPrice: p.liqPrice,
    signalId: p.signalId,
    status: p.status,
    notional: p.qtyOpen * p.contractValue * m,
    notionalEntry: p.qty * p.contractValue * p.entryPrice,
    mlProb: p.mlProb ?? null,
    margin: (p.marginLeverage ?? p.leverage) > 0 ? notionalOf(p) / (p.marginLeverage ?? p.leverage) : null,
    exchangeMark: exchangeMark ?? null,
    protection: cfg
      ? {
          floorAtR: cfg.floorAtR ?? 0,
          floorKeepR: cfg.floorKeepR ?? 0,
          trailAfterR: cfg.trailAfterR ?? 0,
          trailAtrMult: cfg.trailAtrMult ?? 0,
          trailDistanceR: cfg.trailDistanceR || 1,
          keepPct:
            100 -
            giveBackPct(
              (p.trailArmedAt !== undefined ? p.trailPeakR : p.peakR) ?? 0,
              cfg,
              Math.max(0, now - ((p.trailArmedAt !== undefined ? p.trailPeakAt : p.peakAt) ?? now)) / 60_000,
            ),
          trailGiveBackPct: cfg.trailGiveBackPct ?? 0,
          trailSteps: cfg.trailSteps ?? [],
          trailStall: cfg.trailStall ?? null,
          peakR: (p.trailArmedAt !== undefined ? p.trailPeakR : p.peakR) ?? 0,
        }
      : null,
    funding: p.fills.filter((f) => f.reason === 'funding').reduce((n, f) => n + f.pnl, 0),
    grossTradingPnl:
      p.realizedPnl - p.fills.filter((f) => f.reason === 'funding').reduce((n, f) => n + f.pnl, 0),
  };
}

export function tradeOf(p: Position) {
  const net = p.realizedPnl - p.fees;
  return {
    funding: p.fills.filter((f) => f.reason === 'funding').reduce((n, f) => n + f.pnl, 0),
    grossTradingPnl:
      p.realizedPnl - p.fills.filter((f) => f.reason === 'funding').reduce((n, f) => n + f.pnl, 0),
    basket: p.basket,
    id: p.id,
    positionId: p.id,
    scannerId: p.scannerId,
    scannerName: p.scannerName,
    symbol: p.symbol,
    tf: p.tf,
    side: p.side,
    qty: p.qty,
    entryPrice: p.entryPrice,
    exitPrice: p.exitPrice,
    entryAt: p.entryAt,
    exitAt: p.exitAt,
    pnl: net,
    pnlPct: p.entryPrice ? (net / (p.entryPrice * p.qty * p.contractValue)) * 100 : 0,
    fees: p.fees,
    rMultiple: rMultiple(p),
    exitReason: p.exitReason,
    levelsSource: p.levelsSource,
    leverage: p.leverage,
    mlProb: p.mlProb ?? null,
    features: p.features,
    sl: p.slOriginal,
    tp: p.tp,
    tpHit: p.tpHit,
    fills: p.fills,
    signalId: p.signalId,
    peakR: p.peakR ?? null,
    worstR: p.worstR ?? null,
    peakAt: p.peakAt ?? null,
    riskAmount: p.riskAmount,
    configFp: p.configFp ?? null,
  };
}

/** Order side of a fill: entries trade with the position, exits against it; a funding charge is `pay` or `receive`. */
export function fillSide(p: Position, f: Fill): 'buy' | 'sell' | 'pay' | 'receive' {
  if (f.reason === 'funding') return f.pnl < 0 ? 'pay' : 'receive';
  return f.reason === 'entry' ? (p.side === 'long' ? 'buy' : 'sell') : p.side === 'long' ? 'sell' : 'buy';
}

export function orderOf(p: Position, f: Fill) {
  return {
    ...(f.planEventId ? { planEventId: f.planEventId } : {}),
    at: f.at,
    positionId: p.id,
    scannerId: p.scannerId,
    symbol: p.symbol,
    side: fillSide(p, f),
    qty: f.qty,
    price: f.price,
    fee: f.fee,
    reason: f.reason,
    pnl: f.pnl,
  };
}
