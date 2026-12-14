import type { ResearchProvenance } from '../validation/provenance.ts';
import { candleReplayBlock } from './basket.ts';
import { nativeGeometryError } from '../scanners/plotLifecycle.ts';
import {
  quoteMakerCell,
  passiveMakerPrice,
  tradedVolume,
  makerTapeCell,
  feeAwareMakerCell,
} from './makerPricing.ts';
import { offerStatus } from './costs.ts';
import { withProductFees, type ProductFees } from './productFees.ts';
import type { ExecutionPlanSnapshot } from './executionPlans.ts';
import { selectiveReclaimRule, trialRiskConfig, expansionRatio } from './selectiveEntry.ts';
import { crossingSlippageBps } from './costs.ts';
import { createReclaim, advanceReclaim, type ReclaimOptions, type ReclaimState } from './reclaim.ts';
import { alignmentRule, alignmentRefusal, aggregateContext } from './entryAlignment.ts';
/**
 * In-memory backtest of one scanner over a candle history using the exact same fill logic
 * as the live paper engine (bar-level fills: SL before TP on the same bar).
 *
 * With `subBars` (1-minute candles) the exits are resolved on the 1m path inside each signal bar,
 * the way the live engine sees them, instead of on the signal bar's OHLC. A 15m bar whose range
 * covers both the stop and a target is otherwise ambiguous and scored stop-first, and a trail can
 * only move once per signal bar; on the 1m path both happen in the order they actually did.
 * Entries and script events still act on the signal bar, exactly as before.
 */
import type { TrendGateMode, PaperConfig, ExitMode, ExitOverride } from '../config.ts';
import type { Bar } from '../data/candleStore.ts';
import { atrSeries } from '../data/indicators.ts';
import type { ScanEvent } from '../scanners/extractor.ts';
import {
  scriptModeExit,
  applyFunding,
  applyBar,
  applyScriptExit,
  earlyStallExit,
  earlyCutExit,
  checkRiskVsFees,
  computeStats,
  fillExit,
  restingEntryStop,
  openPosition,
  resolveLevels,
  reversalAllowed,
  sizeContracts,
  roundTick,
  trendExit,
  type Position,
  trendGateReason,
  higherTrend,
  trendPerBar,
  exitConfigFor,
  modelTrail,
  type TrailModel,
} from './logic.ts';
import { tradeOf } from './engine.ts';
import { TF_SECONDS } from '../config.ts';
import { SIMULATION_VERSION } from './version.ts';
import { protectEntry, type EntryProtection } from './entryProtection.ts';
import { computeFeatures } from '../ml/features.ts';

export interface BacktestInput {
  ethScannerPaper?: true;
  /** Current-product cost scenario, not a historical fee backfill. Frozen plans keep their own rates. */
  productFees?: ProductFees;
  /** Recorded historical quotes only; quote-relative maker cells fail closed without a fresh as-of quote. */
  entryQuotes?: Array<{ at: number; bid: number; ask: number }>;
  executionPlan?: ExecutionPlanSnapshot;
  scannerId: string;
  scannerName: string;
  symbol: string;
  tf: string;
  bars: Bar[]; // closed bars, ascending — the same bars the script ran on
  events: ScanEvent[]; // extracted from the script run (all bars)
  cfg: PaperConfig;
  exitMode: ExitMode;
  contractValue: number;
  tickSize: number;
  /** Account-only plan restriction. Shadow may measure native plans without making them account eligible. */
  requireAtrStop?: boolean;
  entryProtection?: EntryProtection;
  /** Versioned native-reader research only. Amend at the close, after that bar's path;
   * candle replay cannot reproduce the live engine's sub-bar acknowledgement latency. */
  scriptStopAmendments?: 'after-close-v1';
  /** The market's maintenance margin and leverage ceiling (Delta's product record); the config's figures when absent. */
  maintenanceMarginPct?: number;
  maxLeverage?: number;
  /** This scanner's trend-gate mode; defaults to `cfg.trendGate.mode` when the gate is on. */
  trendGate?: TrendGateMode;
  /** Whipsaw gate under measurement (decision 66): refuse an entry when the entry timeframe's Kaufman efficiency ratio over `len` bars is under `minEr`, or its choppiness index over 14 bars is over `maxChop`. */
  chopGate?: { minEr?: number; maxChop?: number; len?: number };
  /** This scanner's own exit rules, applied over the market's and the fleet's. */
  scannerExit?: ExitOverride;
  /** Decision 191: `scannerExit` is already the books' effective override (from `backtestPolicy`), script-mode layers included. */
  scannerExitResolved?: boolean;
  /** Optional 1-minute candles, ascending, covering `bars`: exits are then resolved on this path. */
  subBars?: Bar[];
  /** @deprecated Resting maker fill-minute stops are always charged; retained for older research callers. */
  conservativeEntryMinute?: boolean;
  /** Optional actual context-frame candles; complete entry-frame aggregation is the fallback. */
  alignmentBars?: Record<string, Bar[]>;
  /**
   * Entry model under test (decision 95). `maxSignalBarAtr`: refuse a signal whose bar already ran
   * that many ATRs (the impulse is spent). `pullbackAtr`: do not enter at the signal bar's close;
   * rest a limit that many ATRs back from the signal price for `pullbackBars` bars and enter there as
   * a maker, or not at all. The stop is then measured from the fill, not from the impulse top.
   */
  entry?: {
    maxSignalBarAtr?: number;
    pullbackAtr?: number;
    pullbackBars?: number;
    /** Decision 191: as the books do, a reversal enters at market; only an entry from flat rests as a limit. */
    limitWhenFlatOnly?: boolean;
    /**
     * The hybrid entry (decision 133): the signal comes from this timeframe, the execution from the one below. A stop
     * order rests `breakAtr` ATR beyond the signal bar's extreme in the trade's direction and fills on the first lower
     * bar that crosses it (a taker fill at the trigger), or lapses after `breakBars` signal bars. A signal whose move
     * never continues on the lower timeframe is never taken.
     */
    breakAtr?: number;
    breakBars?: number;
    /** Research only: confirmed setup -> minute pullback/reclaim -> short-lived maker order. */
    reclaim?: ReclaimOptions;
  };
  /**
   * The market's round-trip book crossing in percent, excluding commissions (`crossingPct(bookCostPct)`): every market-style
   * leg pays half of it instead of fallback slippage (plus explicit quotedSlippageBps), as the account does when it crosses a real
   * quote. A resting limit (`entry.pullbackAtr`) pays none of it on the entry.
   */
  spreadPct?: number;
  /** Under test: the stop must be at least this many times the round trip's cost (fees plus the book), overriding `minRiskFeeRatio`. */
  costRatio?: number;
  /** Exact historical settlements, not OHLC or predicted funding rates. Explicit mark prices avoid repricing old funding at today's mark. */
  funding?: Array<{ at: number; ratePct: number; markPrice: number }>;
  /** Decision 178: an exit model under measurement, asked once per signal bar (index into `bars`); applied on that bar's close after the bar's fills, as the trail is. */
  trailModel?: (i: number) => TrailModel | null;
  /**
   * The context gate under test (decision 102): asked at every entry with the signal bar's time and
   * the side; `allow`, `block`, or `unknown` when the context has no reading for that time (the
   * Binance history stops 30 days back). `unknownIs` decides what an unknown does; blocking on
   * unknown confines a variant to the window the context covers, which is how it is compared fairly.
   */
  contextGate?: (time: number, side: 'long' | 'short') => 'allow' | 'block' | 'unknown';
  unknownIs?: 'allow' | 'block';
}

export interface BacktestResult {
  provenance?: ResearchProvenance;
  version: number;
  scriptStopAmendments?: 'after-close-v1';
  at: number;
  bars: number;
  from: number;
  to: number;
  signals: number;
  entries: number;
  stats: ReturnType<typeof computeStats> & { pnlPct: number; open: number };
  trades: Array<ReturnType<typeof tradeOf> & { setupAt: number }>;
  equity: Array<{ at: number; equity: number }>;
  rejected: Record<string, number>;
  entryFlow?: Record<string, number>;
  costCoverage: {
    feeSchedule?: ProductFees & { basis: 'current-product-scenario' };
    crossing: 'observed' | 'fallback';
    funding: 'provided' | 'not-modelled' | 'disabled';
    depthImpact: 'modelled' | 'not-modelled';
    feeWaiver: 'disabled' | 'enrollment-dated' | 'verified-from' | 'unverified-full-fees';
  };
}

export function runBacktest(inp: BacktestInput): BacktestResult {
  const blocked = candleReplayBlock(inp.executionPlan?.sourceScannerId ?? inp.scannerId);
  if (blocked || inp.executionPlan?.basket)
    throw Error(blocked ?? 'Basket execution requires stateful shadow replay');
  if (inp.cfg.ethScannerPaper || (inp.ethScannerPaper && inp.symbol === 'ETHUSD'))
    throw Error('ETH scanner Paper entries require executable depth; candle backtests cannot qualify them');
  const { bars } = inp;
  if (makerTapeCell(inp.cfg, inp) || feeAwareMakerCell(inp.cfg, inp))
    throw Error(
      'tape-timed maker policy requires recorded trades and depth; candle backtests cannot qualify it',
    );
  const trial = selectiveReclaimRule(inp.cfg, inp);
  if (trial && !inp.subBars?.length) throw Error('selective reclaim requires minute history');
  if (inp.executionPlan?.maxHoldMinutes && !inp.subBars?.length)
    throw Error('timed execution plans require minute subBars');
  if (inp.entry?.reclaim && (!inp.subBars?.length || (TF_SECONDS[inp.tf] ?? 0) <= 60))
    throw Error('reclaim research requires minute subBars and a higher signal timeframe');
  if (inp.entry?.reclaim && (inp.entry.pullbackAtr !== undefined || inp.entry.breakAtr !== undefined))
    throw Error('reclaim cannot be combined with another entry model');
  // a backtest is one market, so its exit rules are resolved once (decision 34)
  // decision 113: under exit mode `script` the script's exits are the exits
  const feeCfg = inp.executionPlan
    ? {
        ...inp.cfg,
        feeRatePct: inp.executionPlan.paper.feeRatePct,
        makerFeeRatePct: inp.executionPlan.paper.makerFeeRatePct,
        feeTaxPct: inp.executionPlan.paper.feeTaxPct,
      }
    : withProductFees(inp.cfg, inp.productFees, inp.symbol);
  const cfg0 = exitConfigFor(
    trialRiskConfig(feeCfg, trial),
    inp.symbol,
    inp.scannerExitResolved
      ? inp.scannerExit
      : inp.exitMode === 'script'
        ? { ...(inp.scannerExit ?? {}), ...scriptModeExit(inp.cfg) }
        : inp.scannerExit,
    inp.tf,
  );
  const cfg =
    inp.spreadPct && inp.spreadPct > 0
      ? { ...cfg0, slippageBps: crossingSlippageBps(cfg0, inp.spreadPct) }
      : cfg0;
  const quoteMaker = quoteMakerCell(cfg, inp);
  const quotes = [...(inp.entryQuotes ?? [])].sort((a, b) => a.at - b.at);
  let qi = -1;
  const quoteAt = (at: number) => {
    while (qi + 1 < quotes.length && quotes[qi + 1].at <= at) qi++;
    const q = quotes[qi];
    return q &&
      Number.isFinite(q.at) &&
      cfg.quoteMaxAgeMs > 0 &&
      at - q.at <= cfg.quoteMaxAgeMs &&
      Number.isFinite(q.bid) &&
      Number.isFinite(q.ask) &&
      q.bid > 0 &&
      q.ask >= q.bid
      ? q
      : undefined;
  };
  const feeOffer = offerStatus(cfg);
  const funding = [...(inp.funding ?? [])].sort((a, b) => a.at - b.at);
  if (
    funding.some(
      (f) =>
        !Number.isFinite(f.at) ||
        !Number.isFinite(f.ratePct) ||
        !Number.isFinite(f.markPrice) ||
        f.markPrice <= 0,
    )
  )
    throw new Error('invalid historical funding settlement');
  let fi = 0;
  const applyPriceBar: typeof applyBar = (pos, bar, config, ...args) => {
    while (fi < funding.length && funding[fi].at <= bar.time) {
      const f = funding[fi++];
      if ((config.fundingCharges ?? true) && f.at >= (pos.openedAt ?? pos.entryAt))
        applyFunding(pos, f.ratePct, f.markPrice, f.at);
    }
    const fills = applyBar(pos, bar, config, ...args);
    const maxHold = inp.executionPlan?.maxHoldMinutes ?? inp.entry?.reclaim?.maxHoldMinutes;
    if (
      maxHold &&
      pos.status === 'open' &&
      bar.time + 60_000 >= (pos.openedAt ?? pos.entryAt) + maxHold * 60_000
    ) {
      fills.push(
        fillExit(
          pos,
          bar.close,
          pos.qtyOpen,
          inp.executionPlan ? 'plan_time' : 'scalp_time',
          bar.time + 60_000,
          config,
          true,
        ),
      );
    }
    return fills;
  };
  const atr = atrSeries(bars, 14);
  const align = alignmentRule(cfg, inp.executionPlan?.sourceScannerId ?? inp.scannerId, inp.symbol, inp.tf);
  const alignBars = align
    ? (inp.alignmentBars?.[align.contextTf] ?? aggregateContext(bars, inp.tf, align.contextTf))
    : [];
  const alignmentBlock = (side: 'long' | 'short', at: number) =>
    align ? alignmentRefusal(align, side, alignBars, at) : null;
  const idxByTime = new Map<number, number>();
  bars.forEach((b, i) => idxByTime.set(b.time, i));
  const byBar = new Map<number, ScanEvent[]>();
  for (const raw of inp.events) {
    const e = protectEntry(raw, inp.entryProtection);
    const l = byBar.get(e.barTime) ?? [];
    l.push(e);
    byBar.set(e.barTime, l);
  }

  // the trend every bar sees, on its own timeframe or a higher one, never reading an unclosed bar
  const gate = cfg.trendGate;
  const gateMode: TrendGateMode = gate?.enabled ? (inp.trendGate ?? gate.mode) : 'off';
  const gateTrend: Array<1 | -1 | undefined> =
    gateMode === 'off'
      ? []
      : gate!.tf && gate!.tf !== inp.tf
        ? higherTrend(bars, TF_SECONDS[inp.tf] * 1000, TF_SECONDS[gate!.tf] * 1000, gate!.emaLen)
        : trendPerBar(bars, gate!.emaLen);

  let equity = cfg.initialEquity;
  let open = null as Position | null; // assigned inside closures below, so the declared type must survive the initialiser
  const closed: Position[] = [];
  const setupTimes = new Map<number, number>();
  const curve: Array<{ at: number; equity: number }> = [{ at: bars[0]?.time ?? 0, equity }];
  const rejected: Record<string, number> = {};
  const entryFlow: Record<string, number> = {};
  const trialOrders = new Map<number, number>();
  const flow = (key: string) => {
    entryFlow[key] = (entryFlow[key] ?? 0) + 1;
  };
  let nextId = 1,
    entries = 0;

  const finish = (p: Position) => {
    closed.push(p);
    equity += p.realizedPnl - p.fees;
    curve.push({ at: p.exitAt!, equity });
    open = null;
  };

  // the trade's own timeframe trend, one value per bar, for the trend exit
  const te = cfg.trendExit;
  const trend: Array<1 | -1> = [];
  if (te?.enabled) {
    const k = 2 / (te.emaLen + 1);
    let ema = bars[0]?.close ?? 0;
    bars.forEach((b, i) => {
      ema = i ? b.close * k + ema * (1 - k) : b.close;
      trend.push(b.close >= ema ? 1 : -1);
    });
  }
  const tfMs = (TF_SECONDS[inp.tf] ?? 0) * 1000;
  const sub = inp.subBars !== undefined && tfMs > 60_000 ? inp.subBars : null;
  let si = 0; // cursor into `sub`, only ever moves forward

  const refuse = (why: string) => {
    rejected[why] = (rejected[why] ?? 0) + 1;
  };
  // decision 191: the books' limit fill rule — `through` needs a price beyond the limit, `touch` the limit itself
  const through = (cfg.limitFill ?? 'through') === 'through';
  const limitHit = (side: string, limit: number, b: { high: number; low: number; volume?: number }) =>
    (!quoteMaker || tradedVolume(b.volume)) &&
    (side === 'long'
      ? through
        ? b.low < limit
        : b.low <= limit
      : through
        ? b.high > limit
        : b.high >= limit);
  /** Whether a market entry at `price` would be admitted (levels, fees, size), without opening it: a reversal asks before it closes the held trade. */
  const admissible = (price: number, ev: ScanEvent, sigI: number): boolean => {
    if (alignmentBlock(ev.side!, bars[sigI].time + tfMs)) return false;
    const nativeError = nativeGeometryError(
      inp.executionPlan?.sourceScannerId ?? inp.scannerId,
      ev.side!,
      price,
      ev.sl,
      ev.tp,
    );
    if (nativeError) {
      refuse(nativeError);
      return false;
    }
    const lv = resolveLevels(
      { side: ev.side!, price, sl: ev.sl, tp: ev.tp, atr: atr[sigI] },
      cfg,
      inp.tickSize,
    );
    if ('error' in lv) return false;
    if (
      nativeGeometryError(inp.executionPlan?.sourceScannerId ?? inp.scannerId, ev.side!, price, lv.sl, lv.tp)
    )
      return false;
    if (inp.requireAtrStop && lv.source !== 'atr-fallback') return false;
    if (
      checkRiskVsFees(
        price,
        lv.sl,
        inp.costRatio ? { ...cfg, minRiskFeeRatio: inp.costRatio, minRiskFeeRatioBySymbol: undefined } : cfg,
        inp.symbol,
        inp.spreadPct ?? 0,
      )
    )
      return false;
    return (
      sizeContracts(
        price,
        lv.sl,
        {
          equity: inp.executionPlan?.referenceEquity ?? equity,
          contractValue: inp.contractValue,
          tickSize: inp.tickSize,
          maintenanceMarginPct: inp.maintenanceMarginPct,
          maxLeverage: inp.maxLeverage,
          cfg,
        },
        0,
        ev.score,
      ).qty >= 1
    );
  };
  /** Open a position at `price` for signal `ev` raised on bar `sigI`; false when sizing or fees refuse it. */
  const openAt = (
    price: number,
    at: number,
    ev: ScanEvent,
    sigI: number,
    maker: boolean,
    fillAt = at + (maker ? 0 : tfMs),
  ): boolean => {
    const aligned = alignmentBlock(ev.side!, Math.max(at, bars[sigI].time + tfMs));
    if (aligned) {
      refuse(aligned);
      return false;
    }
    const nativeError = nativeGeometryError(
      inp.executionPlan?.sourceScannerId ?? inp.scannerId,
      ev.side!,
      price,
      ev.sl,
      ev.tp,
    );
    if (nativeError) {
      refuse(nativeError);
      return false;
    }
    const lv = resolveLevels(
      { side: ev.side!, price, sl: ev.sl, tp: ev.tp, atr: atr[sigI] },
      cfg,
      inp.tickSize,
    );
    if ('error' in lv) {
      refuse(lv.error);
      return false;
    }
    const roundedNativeError = nativeGeometryError(
      inp.executionPlan?.sourceScannerId ?? inp.scannerId,
      ev.side!,
      price,
      lv.sl,
      lv.tp,
    );
    if (roundedNativeError) {
      refuse(roundedNativeError);
      return false;
    }
    if (inp.requireAtrStop && lv.source !== 'atr-fallback') {
      refuse('account requires ATR stop');
      return false;
    }
    const feeErr = checkRiskVsFees(
      price,
      lv.sl,
      inp.costRatio ? { ...cfg, minRiskFeeRatio: inp.costRatio, minRiskFeeRatioBySymbol: undefined } : cfg,
      inp.symbol,
      inp.spreadPct ?? 0,
      { maker },
    );
    if (feeErr) {
      refuse('stop too tight for fees');
      return false;
    }
    const sz = sizeContracts(
      price,
      lv.sl,
      {
        entryExecution: { maker },
        equity: inp.executionPlan?.referenceEquity ?? equity,
        contractValue: inp.contractValue,
        tickSize: inp.tickSize,
        maintenanceMarginPct: inp.maintenanceMarginPct,
        maxLeverage: inp.maxLeverage,
        cfg,
      },
      0,
      ev.score,
    );
    if (sz.qty < 1) {
      refuse(sz.reason ?? 'size');
      return false;
    }
    const features = computeFeatures({
      bars,
      i: sigI,
      ev,
      entry: price,
      sl: lv.sl,
      tp1: lv.tp[0],
      atr: atr[sigI],
      levelsSource: lv.source,
    });
    open = openPosition({
      id: nextId++,
      scannerId: inp.scannerId,
      scannerName: inp.scannerName,
      symbol: inp.symbol,
      tf: inp.tf,
      side: ev.side!,
      qty: sz.qty,
      contractValue: inp.contractValue,
      maintenanceMarginPct: inp.maintenanceMarginPct,
      entryPrice: price,
      at: fillAt,
      sl: lv.sl,
      tp: lv.tp,
      riskAmount: sz.riskAmount,
      levelsSource: lv.source,
      signalId: null,
      cfg,
      bt: true,
      openedAt: fillAt,
      leverage: sz.leverage,
      marginLeverage: sz.marginLeverage,
      features,
      maker,
    });
    open.executionPlan = inp.executionPlan;
    setupTimes.set(open.id, bars[sigI].time + tfMs);
    entries++;
    return true;
  };
  // a limit resting back from a signal price (the pullback entry model); the latest signal replaces an earlier one
  let pending: {
    ev: ScanEvent;
    limit: number;
    sigI: number;
    expiresAt: number;
    kind?: 'limit' | 'stop';
  } | null = null;
  let reclaim: { ev: ScanEvent; sigI: number; state: ReclaimState } | null = null;

  let busted = false;
  for (let i = 0; i < bars.length && !busted; i++) {
    const model = inp.trailModel?.(i) ?? null;
    const bar = bars[i];
    let processedEntryPath = false;
    if (equity <= Math.max(0, cfg.initialEquity * 0.02)) {
      busted = true;
      rejected['purse_wiped'] = (rejected['purse_wiped'] ?? 0) + 1;
      break;
    }
    if (reclaim && !open && sub) {
      while (si < sub.length && sub[si].time < bar.time) si++;
      if (si >= sub.length || sub[si].time >= bar.time + tfMs) {
        flow('minute data gap');
        reclaim = null;
      }
      for (let j = si; reclaim && j < sub.length && sub[j].time < bar.time + tfMs; j++) {
        const step = advanceReclaim(reclaim.state, sub[j], sub[j].time + 60_000, through);
        if (step.kind === 'placed') {
          if (trial) {
            const day = Math.floor((sub[j].time + 60_000) / 86_400_000),
              n = trialOrders.get(day) ?? 0;
            if (n >= trial.maxDailyEntries) {
              flow('daily order limit');
              reclaim = null;
              break;
            }
            trialOrders.set(day, n + 1);
          }
          flow('orders');
        }
        if (step.kind === 'cancelled') {
          flow(step.reason);
          reclaim = null;
          break;
        }
        if (step.kind !== 'filled') continue;
        const r = reclaim;
        reclaim = null;
        // The ATR control keeps the normal scanner levels and stop distance, so
        // entry timing is tested independently of the optional structural stop.
        const entryEvent = r.state.options.structuralStop ? { ...r.ev, sl: step.stop, tp: [] } : r.ev;
        if (!openAt(step.price, step.at, entryEvent, r.sigI, true)) {
          flow('fill refused');
          break;
        }
        flow('fills');
        const o = open as unknown as Position;
        processedEntryPath = true;
        const minute = sub[j],
          hitStop = o.side === 'long' ? minute.low <= o.sl! : minute.high >= o.sl!;
        if (hitStop) {
          // No OHLC ordering assumption in our favor: charge a gap at the worse
          // opening price, otherwise the stop. Never award fill-minute targets.
          const stopPrice = o.side === 'long' ? Math.min(o.sl!, minute.open) : Math.max(o.sl!, minute.open);
          fillExit(o, stopPrice, o.qtyOpen, 'sl', minute.time, cfg, true);
          flow('fill minute stop');
        }
        for (let k = j + 1; o.status === 'open' && k < sub.length && sub[k].time < bar.time + tfMs; k++) {
          applyPriceBar(o, sub[k], cfg, atr[i - 1] ?? atr[i]);
          if (o.status === 'open' && te?.enabled) trendExit(o, trend[i - 1], sub[k].close, sub[k].time, cfg);
          if (o.status === 'open') earlyStallExit(o, sub[k].close, sub[k].time, cfg);
          if (o.status === 'open') earlyCutExit(o, sub[k].close, sub[k].time, cfg);
        }
        if (o.status === 'closed') finish(o);
        break;
      }
    }
    // 0. A resting entry needs a confirmed fill before its absolute expiry. When minute
    // data was requested, a parent candle alone cannot manufacture a missing minute fill.
    if (pending && !open) {
      if (bar.time >= pending.expiresAt) {
        refuse('no pullback');
        pending = null;
      } else if (
        pending.kind === 'stop'
          ? pending.ev.side === 'long'
            ? bar.high >= pending.limit
            : bar.low <= pending.limit
          : limitHit(pending.ev.side!, pending.limit, bar)
      ) {
        const { ev, limit, sigI, expiresAt } = pending;
        const isStop = pending.kind === 'stop';
        const touched = (b: { high: number; low: number; volume?: number }) =>
          isStop ? (ev.side === 'long' ? b.high >= limit : b.low <= limit) : limitHit(ev.side!, limit, b);
        if (sub) {
          while (si < sub.length && sub[si].time < bar.time) si++;
          let j = si;
          // A minute straddling expiry cannot establish which side of the deadline touched.
          const end = Math.min(bar.time + tfMs, expiresAt);
          for (; j < sub.length && sub[j].time + 60_000 <= end; j++) if (touched(sub[j])) break;
          if (j >= sub.length || sub[j].time + 60_000 > end) {
            refuse('resting fill unconfirmed by minute data');
          } else {
            pending = null;
            if (openAt(limit, sub[j].time, ev, sigI, !isStop, sub[j].time)) {
              // `openAt` assigned the closure's `open`; the narrowing above does not see that.
              const o = open as unknown as Position;
              processedEntryPath = true;
              if (!isStop) restingEntryStop(o, sub[j], cfg, sub[j].time);
              const atrKnown = atr[i - 1] ?? atr[i];
              for (
                let k = j + 1;
                o.status === 'open' && k < sub.length && sub[k].time < bar.time + tfMs;
                k++
              ) {
                applyPriceBar(o, sub[k], cfg, atrKnown);
                if (o.status === 'open' && te?.enabled)
                  trendExit(o, trend[i - 1], sub[k].close, sub[k].time, cfg);
                if (o.status === 'open') earlyStallExit(o, sub[k].close, sub[k].time, cfg);
                if (o.status === 'open') earlyCutExit(o, sub[k].close, sub[k].time, cfg);
              }
              if (o.status === 'closed') finish(o);
            }
          }
        } else if (bar.time + tfMs > expiresAt) {
          refuse('resting fill unconfirmed before expiry');
        } else {
          pending = null;
          if (openAt(limit, bar.time, ev, sigI, !isStop, bar.time)) {
            const o = open as unknown as Position;
            processedEntryPath = true;
            if (!isStop) restingEntryStop(o, bar, cfg, bar.time);
            if (o.status === 'open') applyPriceBar(o, bar, cfg, atr[i], model);
            if (o.status === 'closed') finish(o);
          }
        }
      }
    }
    // 1. level fills on this bar for a position opened on an earlier bar
    if (open && !processedEntryPath && open.entryAt <= bar.time) {
      if (sub) {
        while (si < sub.length && sub[si].time < bar.time) si++;
        const start = si;
        // no 1m data for this bar (gap in the feed): fall back to the bar itself
        // live only knows the ATR of the last closed signal bar, so the 1m path uses that too
        const atrKnown = atr[i - 1] ?? atr[i];
        if (si >= sub.length || sub[si].time >= bar.time + tfMs) applyPriceBar(open, bar, cfg, atrKnown);
        for (
          let j = start;
          open && open.status === 'open' && j < sub.length && sub[j].time < bar.time + tfMs;
          j++
        ) {
          applyPriceBar(open, sub[j], cfg, atrKnown);
          // live checks the trend on every 1m bar, so the 1m path must too, not once per signal bar
          if (open.status === 'open' && te?.enabled)
            trendExit(open, trend[i - 1], sub[j].close, sub[j].time, cfg);
          if (open.status === 'open') earlyStallExit(open, sub[j].close, sub[j].time, cfg);
          if (open.status === 'open') earlyCutExit(open, sub[j].close, sub[j].time, cfg);
        }
        // the model reads the signal timeframe, once per bar, however many 1m bars resolved the exits
        if (model && open && (open as Position).status === 'open') modelTrail(open, bar, model);
      } else applyPriceBar(open, bar, cfg, atr[i], model);
      if (open.status === 'closed') finish(open);
      // a profitable trade whose timeframe turned against it is closed at this bar's close
      if (open && (open as Position).status === 'open' && te?.enabled && !sub) {
        const f = trendExit(open, trend[i], bar.close, bar.time, cfg);
        if (f && (open as Position).status === 'closed') finish(open);
      }
      if (open && (open as Position).status === 'open' && !sub)
        earlyStallExit(open, bar.close, bar.time, cfg);
      if (open && (open as Position).status === 'open' && !sub) earlyCutExit(open, bar.close, bar.time, cfg);
      if (open && (open as Position).status === 'closed') finish(open);
    }
    // 2. script events on this bar (exits first, then entries)
    const evs = byBar.get(bar.time);
    if (!evs) continue;
    for (const ev of evs) {
      const amendment = ev.exitType === 'stop_update' && inp.scriptStopAmendments === 'after-close-v1';
      if (
        ev.kind === 'exit' &&
        !amendment &&
        inp.exitMode !== 'levels' &&
        reclaim &&
        (!ev.side || ev.side === reclaim.ev.side)
      ) {
        flow('script cancelled setup');
        reclaim = null;
      }
      if (ev.kind === 'exit' && open && (!ev.side || ev.side === open.side)) {
        // Script messages are market instructions after the close; resting targets already had their chance in the price path.
        const type = ev.exitType ?? 'close';
        // An amendment supplies a new resting level, not an execution price. Other script
        // messages still execute at the current close, never at a retrospective target.
        applyScriptExit(
          open,
          type,
          amendment ? ev.price : undefined,
          bar.time + tfMs,
          cfg,
          inp.exitMode,
          bar.close,
          { marketPrice: bar.close, quoted: false },
        );
        if (open.status === 'closed') finish(open);
      }
    }
    for (const ev of evs) {
      if (ev.kind !== 'entry' || !ev.side) continue;
      const aligned = alignmentBlock(ev.side, bar.time + tfMs);
      if (aligned) {
        refuse(aligned);
        continue;
      }
      const blocked = gateMode === 'off' ? null : trendGateReason(ev.side, gateTrend[i], gateMode);
      if (blocked) {
        rejected['against the trend'] = (rejected['against the trend'] ?? 0) + 1;
        continue;
      }
      if (inp.chopGate && chopBlocked(bars, i, inp.chopGate)) {
        rejected['choppy'] = (rejected['choppy'] ?? 0) + 1;
        continue;
      }
      if (inp.contextGate) {
        const v = inp.contextGate(bar.time, ev.side);
        if (v === 'block' || (v === 'unknown' && (inp.unknownIs ?? 'allow') === 'block')) {
          refuse(v === 'block' ? 'context' : 'no context');
          continue;
        }
      }
      if (open) {
        if (open.side === ev.side) {
          rejected['already_open'] = (rejected['already_open'] ?? 0) + 1;
          continue;
        }
        if (!cfg.allowReversal) {
          rejected['reversal_disabled'] = (rejected['reversal_disabled'] ?? 0) + 1;
          continue;
        }
        // hold a losing position through an opposite signal when reversalMinR asks us to
        // decision 135: the reversal is acted on after the close and fills there, as the live engine fills it at the quote
        if (!reversalAllowed(open, bar.close, cfg)) {
          rejected['reversal_below_min'] = (rejected['reversal_below_min'] ?? 0) + 1;
          continue;
        }
        // decision 191: as the books do (decision 77), the replacement must be admissible before the held trade is closed;
        // one that is not leaves the held trade as it was
        if (!admissible(bar.close, ev, i)) {
          refuse('reversal refused: replacement not admissible');
          continue;
        }
        fillExit(open, bar.close, open.qtyOpen, 'reversal', bar.time + tfMs, cfg, true);
        finish(open);
        // a reversal enters at market in the books, whatever the entry model; a research variant without
        // `limitWhenFlatOnly` keeps applying its entry model to reversals, as the earlier studies measured
        if (!inp.entry || inp.entry.limitWhenFlatOnly) {
          openAt(bar.close, bar.time, ev, i, false);
          continue;
        }
      }
      // decision 134: a market entry fills at the signal bar's close, as the live engine fills at the market when it acts
      // after the close. The event's own price is a reference: a strategy's stop-order fill at the breakout level, read
      // after the bar closed beyond it, handed the screen a head start the account never gets (Inside Day Breakout: a
      // median 60% of the bar's range).
      const price = bar.close;
      const expanded = trial && (expansionRatio(bar, ev.barTime, atr[i]) ?? 0) > trial.minSignalBarAtr!;
      const em: BacktestInput['entry'] = expanded ? { reclaim: trial } : inp.entry;
      if (trial && !expanded && reclaim) {
        flow('setup replaced by ordinary entry');
        reclaim = null;
      }
      if (em?.maxSignalBarAtr && atr[i] > 0 && (bar.high - bar.low) / atr[i] > em.maxSignalBarAtr) {
        refuse('chased');
        continue;
      }
      if (em?.reclaim) {
        const lv = resolveLevels(
          { side: ev.side, price, sl: ev.sl, tp: ev.tp, atr: atr[i] },
          cfg,
          inp.tickSize,
        );
        if ('error' in lv) {
          refuse(lv.error);
          continue;
        }
        if (reclaim) flow('setup replaced');
        reclaim = {
          ev,
          sigI: i,
          state: createReclaim(
            {
              side: ev.side,
              at: bar.time + tfMs,
              reference: price,
              atr: atr[i],
              stop: lv.sl,
              tick: inp.tickSize,
            },
            em.reclaim,
          ),
        };
        flow('setups');
        continue;
      }
      if (em?.pullbackAtr != null && em.pullbackAtr >= 0 && atr[i] > 0) {
        const q = quoteMaker ? quoteAt(bar.time + tfMs) : undefined;
        if (quoteMaker && !q) {
          refuse('quote-anchored maker requires historical executable quote');
          continue;
        }
        const executable = q ? (ev.side === 'long' ? q.ask : q.bid) : undefined;
        const limit = passiveMakerPrice(
          ev.side,
          executable ?? price,
          em.pullbackAtr,
          atr[i],
          inp.tickSize,
          executable,
        );
        pending = {
          ev,
          limit,
          sigI: i,
          expiresAt: bar.time + tfMs * (1 + Math.max(0, em.pullbackBars ?? 3)),
        };
        continue;
      }
      if (em?.breakAtr != null && em.breakAtr >= 0 && atr[i] > 0) {
        const trigger = roundTick(
          ev.side === 'long' ? bar.high + em.breakAtr * atr[i] : bar.low - em.breakAtr * atr[i],
          inp.tickSize,
        );
        pending = {
          ev,
          limit: trigger,
          sigI: i,
          expiresAt: bar.time + tfMs * (1 + Math.max(0, em.breakBars ?? 4)),
          kind: 'stop',
        };
        continue;
      }
      openAt(price, bar.time, ev, i, false);
    }
  }
  const stats = computeStats(closed, cfg.initialEquity) as BacktestResult['stats'];
  stats.pnlPct = cfg.initialEquity ? (stats.pnl / cfg.initialEquity) * 100 : 0;
  stats.open = open ? 1 : 0;
  if (stats.profitFactor === Infinity) stats.profitFactor = 999;
  return {
    ...(inp.scriptStopAmendments ? { scriptStopAmendments: inp.scriptStopAmendments } : {}),
    version: SIMULATION_VERSION,
    costCoverage: {
      ...(inp.productFees && !inp.executionPlan
        ? { feeSchedule: { ...inp.productFees, basis: 'current-product-scenario' as const } }
        : {}),
      crossing: inp.spreadPct && inp.spreadPct > 0 ? 'observed' : 'fallback',
      funding: cfg.fundingCharges === false ? 'disabled' : inp.funding ? 'provided' : 'not-modelled',
      depthImpact: (cfg.depthUsdPerBp ?? 0) > 0 ? 'modelled' : 'not-modelled',
      feeWaiver:
        feeOffer === 'exchange-verified'
          ? 'verified-from'
          : feeOffer === 'enrollment-recorded'
            ? 'enrollment-dated'
            : feeOffer,
    },
    at: Date.now(),
    bars: bars.length,
    from: bars[0]?.time ?? 0,
    to: bars.at(-1)?.time ?? 0,
    signals: inp.events.length,
    entries,
    stats,
    trades: closed.map((p) => ({ ...tradeOf(p), setupAt: setupTimes.get(p.id)! })).reverse(),
    equity: curve,
    rejected,
    ...(inp.entry?.reclaim || trial ? { entryFlow: { ...entryFlow, pendingAtEnd: reclaim ? 1 : 0 } } : {}),
  };
}

/** Kaufman efficiency ratio over `len` closed bars ending at `i`: net change over the sum of bar-to-bar changes (1 = a straight line, 0 = pure noise). */
export function efficiencyRatio(bars: Bar[], i: number, len = 20): number | null {
  if (i < len) return null;
  let vol = 0;
  for (let j = i - len + 1; j <= i; j++) vol += Math.abs(bars[j].close - bars[j - 1].close);
  return vol > 0 ? Math.abs(bars[i].close - bars[i - len].close) / vol : 0;
}
/** Choppiness index over 14 bars ending at `i` (100 × log10(ΣTR / range) / log10(14)); above ~61.8 is consolidation, below ~38.2 is a trend. */
export function choppiness(bars: Bar[], i: number, len = 14): number | null {
  if (i < len) return null;
  let tr = 0,
    hh = -Infinity,
    ll = Infinity;
  for (let j = i - len + 1; j <= i; j++) {
    const pc = bars[j - 1].close;
    tr += Math.max(bars[j].high - bars[j].low, Math.abs(bars[j].high - pc), Math.abs(bars[j].low - pc));
    hh = Math.max(hh, bars[j].high);
    ll = Math.min(ll, bars[j].low);
  }
  return hh > ll && tr > 0 ? (100 * Math.log10(tr / (hh - ll))) / Math.log10(len) : null;
}
function chopBlocked(bars: Bar[], i: number, g: { minEr?: number; maxChop?: number; len?: number }): boolean {
  if (g.minEr !== undefined) {
    const er = efficiencyRatio(bars, i, g.len ?? 20);
    if (er !== null && er < g.minEr) return true;
  }
  if (g.maxChop !== undefined) {
    const c = choppiness(bars, i, 14);
    if (c !== null && c > g.maxChop) return true;
  }
  return false;
}
