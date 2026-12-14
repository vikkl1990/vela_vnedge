import type { MirroredReceipt } from '../scanners/inbox.ts';
import { ShadowInbox, type ShadowDelivery, type ShadowReceipt } from './inbox.ts';
import { configFingerprint } from '../paper/fingerprint.ts';
import { stablePolicy } from '../paper/tradePolicy.ts';
import {
  SOL_MAKER_REFERENCE_ID,
  SOL_MAKER_TICK_REFERENCE_ID,
  SOL_MAKER_SCANNER,
} from '../research/solMakerStudy.ts';
import { solFilterPlan, solMakerRiskSource } from '../scanners/solMakerExperiment.ts';
import { sourceHash } from '../paper/fingerprint.ts';
import { sameExitSource } from '../scanners/boundExits.ts';
import { policyReading } from '../paper/tradePolicy.ts';
import type { PlanComparisons } from '../paper/planComparisons.ts';
import { evidencePriority } from './evidencePriority.ts';
import { ShadowDispatch } from './dispatch.ts';
/**
 * Runs the incubator's shadow pairs on live data and trades them in the shadow book.
 *
 * A shadow pair is a scanner on a market that is not in the live fleet. On each bar close it runs
 * exactly like a live pair (same script run, same extraction, same paper engine logic) but its
 * orders go to a separate book (`bt = 2`) that never touches the live account, its risk limits, the
 * executor or the alerts. Those trades are the incubator's evidence: they happened after the pair
 * was picked, so they are free of the selection bias that makes a backtest screen unreliable.
 *
 * Account scans go first; shadow work waits in a bounded queue and expires at the unchanged entry deadline.
 */
import { paperOnlyCell, TF_SECONDS, type AppConfig, type RiskConfig } from '../config.ts';
import { BarWatermark } from '../scanners/watermark.ts';
import { regimeRefusal } from '../risk/manager.ts';
import type { CandleStore, Bar } from '../data/candleStore.ts';
import type { PinePool } from '../pine/pool.ts';
import type { LoadedScanner, ScannerRegistry } from '../scanners/registry.ts';
import type { ScanEvent } from '../scanners/extractor.ts';
import type { ExitMode } from '../config.ts';
import type { MarketInfo, PaperEngine } from '../paper/engine.ts';
import { extractEvents } from '../scanners/extractor.ts';
import { applyRules, labelKey } from '../scanners/rules.ts';
import { lastAtr } from '../data/indicators.ts';
import { resolveLevels, trendGateReason, trendNow } from '../paper/logic.ts';
import { protectEntry } from '../paper/entryProtection.ts';
import type { Features } from '../ml/features.ts';
import type { MlService } from '../ml/service.ts';
import { logger } from '../log.ts';
import { IncubatorStore, funnelClass, type PairRow, type SignalFunnel } from './store.ts';
import { ACTIVE_STAGES } from './cycle.ts';
import { readingOf } from '../scanners/reading.ts';

const log = logger.scoped('incubator');
const SYNC_MS = 5 * 60_000;
/** Decision 112: how long a shadow pair's signal record is kept, and how many entries per pair. */
const FUNNEL_MS = 14 * 86_400_000;
const FUNNEL_CAP = 120;
const FUNNEL_SAVE_MS = 10_000;

export type FunnelKind = 'opened' | 'pending' | 'regime' | 'cost' | 'market' | 'quote' | 'other';

/**
 * The cell-intrinsic gates the account applies, asked of a shadow entry (decision 112): the market gate and the
 * regime gate, by the same rules. Account-state gates (loss limits, caps, burst, cooldowns) stay live-only, because
 * they depend on what else the book holds and would make shadow evidence depend on the fleet's luck.
 */
export function shadowRefusal(inp: {
  regime: RiskConfig['regime'] | undefined;
  scannerId: string;
  symbol: string;
  at: number;
  price: number;
  atr?: number;
  bars: Bar[];
  market: { allowed: boolean; reasons: string[] } | null | undefined;
}): { kind: 'market' | 'regime'; reason: string } | null {
  if (inp.market && !inp.market.allowed)
    return { kind: 'market', reason: `market: ${inp.market.reasons.join('; ') || 'not allowed'}` };
  const regime = regimeRefusal(
    inp.regime,
    solMakerRiskSource(inp.scannerId),
    { at: inp.at, price: inp.price, atr: inp.atr },
    inp.bars,
  );
  return regime ? { kind: 'regime', reason: regime } : null;
}
/** Decision 201: background shadow scans stop above this share of the pool's memory guard. */
const SHADOW_MEMORY_SHARE = 0.85;
/** Time a scan is assumed to need once it starts, kept aside from the staleness budget. */
const RUN_ALLOWANCE_MS = 5_000;

export class ShadowRunner {
  private pairs: PairRow[] = [];
  private stopped = false;
  private timelyCells: ReadonlySet<string> = new Set();
  private forwardCells: ReadonlySet<string> = new Set();
  private replayCells: ReadonlySet<string> = new Set();
  private collectingReplay = new Set<string>();
  private readingCells: ReadonlySet<string> = new Set();
  private scheduledBars = new Map<string, number>();
  private syncing: Promise<void> | null = null;
  private syncRequested = false;
  // Market-info promises often resolve together. Bound synchronous hashing and
  // cloning across all markets, after taking the candle snapshot and before
  // calculating the remaining age budget. Account exits bypass this queue.
  private prepWaiters: Array<() => void> = [];
  private prepTimer?: ReturnType<typeof setImmediate>;
  private prepSlots = 4;
  private prepareScan(): Promise<void> | undefined {
    if (!this.prepTimer) this.prepTimer = setImmediate(() => this.resumePreparation());
    if (this.prepSlots > 0) {
      this.prepSlots--;
      return;
    }
    return new Promise<void>((resolve) => this.prepWaiters.push(resolve));
  }
  private resumePreparation() {
    this.prepTimer = undefined;
    const batch = this.prepWaiters.splice(0, 4);
    this.prepSlots = 4 - batch.length;
    if (batch.length) this.prepTimer = setImmediate(() => this.resumePreparation());
    for (const resume of batch) resume();
  }
  private qualificationTimer: ReturnType<typeof setImmediate> | null = null;
  private qualificationQueue: Array<{
    read: () => boolean;
    resolve: (value: boolean) => void;
    reject: (error: unknown) => void;
  }> = [];
  /** One shared budget across all simultaneous market closes. Per-market yields
   * still execute dozens of expensive first checks/continuations in one turn. */
  private qualifyCopy(read: () => boolean): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false);
    return new Promise((resolve, reject) => {
      this.qualificationQueue.push({ read, resolve, reject });
      if (!this.qualificationTimer) this.qualificationTimer = setImmediate(() => this.drainQualifications());
    });
  }
  private drainQualifications() {
    const deadline = performance.now() + 10;
    try {
      while (!this.stopped && this.qualificationQueue.length) {
        const job = this.qualificationQueue.shift()!;
        try {
          job.resolve(job.read());
        } catch (error) {
          job.reject(error);
        }
        if (performance.now() >= deadline) break;
      }
    } finally {
      this.qualificationTimer = null;
      if (!this.stopped && this.qualificationQueue.length)
        this.qualificationTimer = setImmediate(() => this.drainQualifications());
    }
  }
  private releaseScheduled(r: PairRow, barAt: number) {
    const key = `${r.scannerId}:${r.symbol}:${r.tf}`;
    if (this.scheduledBars.get(key) === barAt) this.scheduledBars.delete(key);
  }
  private scheduledCount = 0;
  private async runScheduled(
    r: PairRow,
    barAt: number,
    live: boolean,
    seenAt: number,
    rank?: number,
    releaseCompute?: () => void,
  ) {
    this.scheduledCount++;
    try {
      await this.run(r, barAt, live, seenAt, rank, releaseCompute);
    } catch (e) {
      this.deps.store.noteShadowScan?.(
        r,
        barAt - TF_SECONDS[r.tf] * 1000,
        'failed',
        String((e as Error)?.message ?? e),
      );
      throw e;
    } finally {
      this.scheduledCount--;
      this.releaseScheduled(r, barAt);
    }
  }
  private dispatch: ShadowDispatch<{ r: PairRow; barAt: number; seenAt: number }>;
  private dispatchTimer: NodeJS.Timeout | null = null;
  private nextDispatchSave = 0;
  get dispatchStats() {
    return this.dispatch.stats;
  }
  get receiptStatus() {
    return this.inbox?.status() ?? null;
  }
  private nextReceiptPrune = 0;
  private seen = new Set<string>();
  private inbox: ShadowInbox | undefined;
  private recovering = false;
  private processing = new Set<string>();
  private labels = new Map<string, Set<string>>();
  private timer: NodeJS.Timeout | null = null;
  private closedHandler = (e: { symbol: string; tf: string; bar: Bar; historical?: boolean }) => {
    if (!this.pairs.some((r) => r.tf === e.tf)) return;
    if (e.historical) this.recoverFreshClose(e.symbol, e.tf);
    else this.onBarClosed(e.symbol, e.tf, e.bar.time + TF_SECONDS[e.tf] * 1000);
  };
  private orderHandler = (o: { positionId: number; reason: string }) => {
    if (o.reason === 'entry') this.resolvePending(o.positionId, 'opened');
  };
  private pendingHandler = (ev: { type: string; id?: number }) => {
    if (ev.type === 'cancelled' && ev.id !== undefined) this.resolvePending(ev.id, 'other');
  };
  private deps: {
    accountTargets?: (
      id: string,
      symbol: string,
      tf: string,
      side?: 'long' | 'short',
    ) => { targetPositionId: number | null; targetPendingIds: number[] };
    timelyResearch?: () => ReadonlySet<string>;
    compare?: PlanComparisons['observe'];
    compareScan?: PlanComparisons['observeScan'];
    compareSourceScan?: PlanComparisons['observeSourceScan'];
    store: IncubatorStore;
    cfgRef: () => AppConfig;
    candles: CandleStore;
    pool: PinePool;
    registry: ScannerRegistry;
    paper: PaperEngine;
    marketInfo: (symbol: string) => Promise<MarketInfo>;
    /** Decision 116: the account takes the shadow pair's events too, under its own gates, when `incubator.mirror.enabled`. */ mirror?: (
      s: LoadedScanner,
      symbol: string,
      tf: string,
      ev: ScanEvent,
      bars: Bar[],
      market: MarketInfo,
      exitMode: ExitMode,
      lastBar: Bar,
      target?: MirroredReceipt,
    ) => void | Promise<void>;
    /** Decision 112: the market gate's verdict on a symbol today, as the account reads it. */ marketVerdict?: (
      symbol: string,
    ) => { allowed: boolean; reasons: string[] } | null;
    /** Decision 108: every shadow entry carries the model's features and probability, as a live entry does. */ ml?: Pick<
      MlService,
      'features' | 'scoreEntry' | 'bindPrediction'
    >;
    subscribe?: (symbols: string[]) => void;
    /** Decision 166: what the account can act on now, to order a wave's scans by it. */ accountFocus?: () => {
      held: Set<string>;
      full: boolean;
    };
    /** Decision 201: whether the account holds an open position on this scanner, market and timeframe — its exits must reach the account whatever the copy setting. */ accountHolds?: (
      scannerId: string,
      symbol: string,
      tf: string,
    ) => boolean;
  };
  private marketsCache: { at: number; map: Map<string, { turnoverUsd: number | null }> } | null = null;
  /** The market gate's 24h turnover for a symbol (null when unjudged), read at most once a minute. */
  private turnoverOf(symbol: string): number | null {
    if (!this.marketsCache || Date.now() - this.marketsCache.at > 60_000)
      this.marketsCache = { at: Date.now(), map: this.deps.store.marketsToday() };
    return this.marketsCache.map.get(symbol)?.turnoverUsd ?? null;
  }
  readonly stats = {
    runs: 0,
    skipped: 0,
    expired: 0,
    errors: 0,
    entries: 0,
    refused: 0,
    mirrored: 0,
    /** Decision 201: exits forwarded for positions the account holds, with copying off. */ exitsForHeld: 0,
    /** Decision 201: background scans skipped near the memory guard. */ memorySkipped: 0,
    /** Decision 193: runs dropped because the pair, its stage or its scanner changed while they queued. */ superseded: 0,
    /** Decision 177: entries the account was not offered because the pair had no record yet or the market is thin. */ mirrorHeld: 0,
    lastBarAt: 0,
    /** The last error per scanner, so a script failing on every bar is visible rather than a bare count. */
    lastErrors: {} as Record<
      string,
      { error: string; at: number; count: number; symbol: string; tf: string }
    >,
  };
  /** Decision 112: per shadow pair, what became of its signals — [at, class], newest last. */
  private funnel: Map<string, Array<[number, string, string?]>>;
  private funnelDirty = false;
  private funnelTimer: NodeJS.Timeout | null = null;

  /** Decision 125: the last bar each pair acted on, so a skipped bar's exits are still read. */
  private marks: BarWatermark;
  constructor(deps: ShadowRunner['deps']) {
    this.marks = new BarWatermark({
      load: () => deps.store.liveMarks(),
      save: (rec) => deps.store.setLiveMarks(rec),
    });
    this.deps = deps;
    const db = deps.paper.store ?? deps.store.decisionDb;
    if (db && typeof deps.paper.commitDecision === 'function') this.inbox = new ShadowInbox(db);
    this.dispatch = new ShadowDispatch({
      limit: () => Math.max(1, (deps.pool.size ?? 1) - (deps.pool.reserved ?? 0)),
      // Pricing and admission can wait on I/O after Pine releases its worker.
      // Bound retained results separately; never borrow reserved paper workers.
      maxInFlight: () => 4 * Math.max(1, (deps.pool.size ?? 1) - (deps.pool.reserved ?? 0)),
      ready: () =>
        !deps.pool.stats.queuedLive &&
        !deps.pool.stats.queuedMirror &&
        deps.pool.rssReader() < deps.pool.memoryGuardBytes * SHADOW_MEMORY_SHARE,
      priority: ({ r }) => evidencePriority(r, this.deps.cfgRef().incubator),
      timely: ({ r }) =>
        this.readingCells.has(`${r.scannerId}:${r.symbol}:${r.tf}`) ||
        (r.stage === 'tracked' && this.timelyCells.has(`${r.scannerId}:${r.symbol}:${r.tf}`)) ||
        (['shadow', 'proposed'].includes(r.stage) &&
          (this.forwardCells.has(`${r.scannerId}:${r.symbol}:${r.tf}`) ||
            this.collectingReplay.has(`${r.scannerId}:${r.symbol}:${r.tf}`))),
      run: ({ r, barAt, seenAt }, releaseCompute) =>
        this.runScheduled(r, barAt, false, seenAt, undefined, releaseCompute),
      dropped: ({ r, barAt }, reason) => {
        this.releaseScheduled(r, barAt);
        this.deps.store.noteShadowScan?.(
          r,
          barAt - TF_SECONDS[r.tf] * 1000,
          reason,
          reason === 'expired'
            ? 'scan could not start within the unchanged signal-age window'
            : 'cell no longer scheduled',
        );
      },
      error: (e, { r }) => {
        this.noteError(r, String((e as any)?.message ?? e));
        log.warn(`shadow ${r.scannerId} ${r.symbol}: ${String(e)}`);
      },
    });
    this.funnel = new Map(Object.entries(deps.store.shadowFunnel()));
    const now = Date.now(),
      pending = [...this.funnel].flatMap(([key, rows]) =>
        rows
          .filter(([at, kind]) => kind === 'pending' && at >= now - FUNNEL_MS && at <= now)
          .map(([at]) => ({ key, at })),
      );
    for (const p of deps.store.pendingFunnelRecovery?.(pending, now) ?? []) {
      this.pendingFunnel.set(p.id, { key: p.key, at: p.at });
      if (p.kind !== 'pending') this.resolvePending(p.id, p.kind, false);
    }
    this.saveFunnel();
    // decision 190: a resting order is `pending` until the book fills or cancels it; then its funnel entry is rewritten
    deps.paper.on?.('order', this.orderHandler);
    deps.paper.on?.('pending', this.pendingHandler);
  }

  private pendingFunnel = new Map<number, { key: string; at: number }>();
  private resolvePending(id: number, kind: FunnelKind, countSinceRestart = true): void {
    const p = this.pendingFunnel.get(id);
    if (!p) return;
    this.pendingFunnel.delete(id);
    if (kind === 'opened' && countSinceRestart) this.stats.entries++;
    const list = this.funnel.get(p.key);
    const i = list?.findIndex((x) => x[0] === p.at && x[1] === 'pending') ?? -1;
    if (list && i >= 0) {
      list[i] = list[i][2]
        ? [p.at, kind, kind === 'opened' ? 'opened:deferred fill' : 'cancelled:pending order did not fill']
        : [p.at, kind];
      this.funnelDirty = true;
      this.saveFunnelSoon();
    }
  }

  /** Record what became of one signal on a pair. */
  private note(key: string, kind: FunnelKind, at: number, reason?: string): void {
    const list = this.funnel.get(key) ?? [];
    list.push(reason ? [at, kind, reason] : [at, kind]);
    const cut = at - FUNNEL_MS;
    const kept = list.filter((x) => x[0] >= cut).slice(-FUNNEL_CAP);
    this.funnel.set(key, kept);
    this.funnelDirty = true;
    this.saveFunnelSoon();
  }

  private saveFunnelSoon(): void {
    if (!this.funnelTimer) {
      this.funnelTimer = setTimeout(() => {
        this.funnelTimer = null;
        this.saveFunnel();
      }, FUNNEL_SAVE_MS);
      this.funnelTimer.unref();
    }
  }

  saveFunnel(): void {
    if (!this.funnelDirty) return;
    try {
      this.deps.store.setShadowFunnel(Object.fromEntries(this.funnel));
      this.funnelDirty = false;
    } catch (e: any) {
      log.warn(`shadow funnel not saved: ${e?.message ?? e}`);
    }
  }

  /** What became of a pair's signals since `since`, in the shape the live cells' record has. */
  funnelOf(key: string, since: number): SignalFunnel {
    const f: SignalFunnel = {
      entries: 0,
      opened: 0,
      pending: 0,
      regime: 0,
      cost: 0,
      market: 0,
      quote: 0,
      other: 0,
      lastOpenAt: null,
    };
    f.reasons = {};
    const samples = this.funnel.get(key) ?? [];
    f.retainedSince = samples.length ? Math.min(...samples.map(([at]) => at)) : null;
    f.historyCapped = samples.length >= FUNNEL_CAP && f.retainedSince !== null && f.retainedSince >= since;
    for (const [at, k, reason] of samples) {
      if (at < since) continue;
      const detail = reason ?? `legacy:${k}`;
      f.reasons[detail] = (f.reasons[detail] ?? 0) + 1;
      f.entries++;
      const kk = (
        ['opened', 'pending', 'regime', 'cost', 'market', 'quote', 'other'].includes(k) ? k : 'other'
      ) as FunnelKind;
      f[kk]++;
      if (kk === 'opened') f.lastOpenAt = Math.max(f.lastOpenAt ?? 0, at);
    }
    return f;
  }

  /** Collection diagnostics are deliberately separate from qualified forward evidence. */
  collectionOf(r: PairRow, since: number, now = Date.now()) {
    const key = `${r.scannerId}:${r.symbol}:${r.tf}`,
      tfMs = TF_SECONDS[r.tf] * 1000;
    const scan = this.deps.store.shadowScanActivity(r);
    const latestDueBar = Math.floor(now / tfMs) * tfMs - tfMs;
    const lastSuccessBar = scan?.last_success_bar ?? this.marks.get(key) ?? null;
    const active = this.pairs.some(
      (p) => p.scannerId === r.scannerId && p.symbol === r.symbol && p.tf === r.tf,
    );
    const readiness = this.deps.candles.scanReadiness(r.symbol, r.tf);
    const deadline = latestDueBar + tfMs + (this.deps.cfgRef().paper.maxSignalAgeSec ?? 300) * 1000;
    const status = !active
      ? 'not scheduled'
      : (readiness ??
        (lastSuccessBar !== null && lastSuccessBar >= latestDueBar
          ? 'up to date'
          : now > deadline
            ? 'scan overdue'
            : (scan?.status ?? 'awaiting scan')));
    return {
      status,
      active,
      lastSuccessBar,
      nextCloseAt: latestDueBar + 2 * tfMs,
      scan,
      entries: this.deps.store.shadowEntriesSince(r, since),
      funnel: this.funnelOf(`${r.scannerId}|${r.symbol}|${r.tf}`, since),
    };
  }

  /** Read model only. Active membership comes from execution; no admission is performed here. */
  refreshReadModel(activeIds: number[]): void {
    if (!this.deps.store.decisionDb.readOnly) throw Error('read model requires a read-only journal');
    const active = new Set(activeIds);
    this.pairs = this.deps.store.list().filter((p) => active.has(p.id));
    this.funnel = new Map(Object.entries(this.deps.store.shadowFunnel()));
    this.marks = new BarWatermark({
      load: () => this.deps.store.liveMarks(),
      save: () => {
        throw Error('read-only watermark');
      },
    });
  }

  get active(): PairRow[] {
    return this.pairs;
  }

  /** Markets the shadow book needs live data for: its pairs, plus any with an open shadow position. */
  symbols(): string[] {
    return [
      ...new Set([
        ...this.pairs.map((r) => r.symbol),
        ...this.deps.paper.openPositions().map((p) => p.symbol),
      ]),
    ];
  }

  start() {
    this.stopped = false;
    // each pair runs on its own timeframe: the daily screen is 15m, but a survey can admit 1h or 4h pairs
    this.deps.candles.off?.('closed', this.closedHandler);
    this.deps.candles.on('closed', this.closedHandler);
    this.dispatchTimer = setInterval(() => {
      this.dispatch.drain();
      if (this.inbox && Date.now() >= this.nextReceiptPrune) {
        this.inbox.prune();
        this.nextReceiptPrune = Date.now() + 60000;
      }
      if (this.inbox && !this.recovering) void this.recoverReceipts();
      if (Date.now() >= this.nextDispatchSave) {
        try {
          this.deps.store.setDispatchStats?.({ ...this.dispatchStats, at: Date.now() });
        } catch (e) {
          log.warn(`shadow dispatch metrics save failed: ${String(e)}`);
        }
        this.nextDispatchSave = Date.now() + 5000;
      }
    }, 100);
    this.dispatchTimer.unref();
    void this.sync();
    this.timer = setInterval(() => void this.sync(), SYNC_MS);
    this.timer.unref();
  }

  stop() {
    this.stopped = true;
    this.deps.candles?.off?.('closed', this.closedHandler);
    this.deps.paper.off?.('order', this.orderHandler);
    this.deps.paper.off?.('pending', this.pendingHandler);
    if (this.funnelTimer) clearTimeout(this.funnelTimer);
    this.funnelTimer = null;
    for (const wave of this.waves.values()) if (wave.timer) clearTimeout(wave.timer);
    this.waves.clear();
    this.dispatch.stop();
    if (this.prepTimer) clearImmediate(this.prepTimer);
    this.prepTimer = undefined;
    this.prepSlots = 4;
    for (const resume of this.prepWaiters.splice(0)) resume();
    if (this.qualificationTimer) clearImmediate(this.qualificationTimer);
    this.qualificationTimer = null;
    for (const job of this.qualificationQueue.splice(0)) job.resolve(false);
    if (this.dispatchTimer) clearInterval(this.dispatchTimer);
    this.dispatchTimer = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.saveFunnel();
  }

  async drain() {
    await this.syncing;
    while (this.scheduledCount || this.processing.size || this.recovering)
      await new Promise((r) => setTimeout(r, 5));
  }

  private planSources(): PairRow[] {
    const cfg = this.deps.cfgRef(),
      cells = new Map<string, { scannerId: string; symbol: string; tf: string }>();
    for (const p of cfg.executionPlans ?? [])
      if (p.enabled) cells.set(`${p.scannerId}|${p.symbol}|${p.tf}`, p);
    for (const held of [...this.deps.paper.openPositions(), ...this.deps.paper.pendingEntries()]) {
      const p = held.executionPlan;
      if (p || cfg.runtimeProfile === 'eth-scalping') {
        const scannerId = p?.sourceScannerId ?? held.scannerId;
        cells.set(`${scannerId}|${held.symbol}|${held.tf}`, { scannerId, symbol: held.symbol, tf: held.tf });
      }
    }
    return [...cells.values()].map((p, i) => ({
      id: -i - 1,
      scannerId: p.scannerId,
      symbol: p.symbol,
      tf: p.tf,
      stage: 'tracked',
      since: 0,
      updated: 0,
      screen: null,
      gate: null,
      note: 'execution plan source',
    }));
  }

  /** Pick up stage changes made by the daily job or the API, and make sure their candles are live. */
  sync(): Promise<void> {
    this.syncRequested = true;
    // A config/stage change during asynchronous candle loading needs a fresh
    // pass. Sharing only the in-flight promise loses that change until the next
    // five-minute tick, by which time its first close may already be stale.
    if (!this.syncing)
      this.syncing = Promise.resolve().then(async () => {
        try {
          while (this.syncRequested) {
            this.syncRequested = false;
            await this.syncInside();
          }
        } finally {
          // Clear in the same continuation as the loop's final check. A chained
          // finally leaves a microtask gap where another request can be lost.
          this.syncing = null;
        }
      });
    return this.syncing;
  }
  private async syncInside(): Promise<void> {
    const cfg = this.deps.cfgRef();
    const exitOnly = cfg.runtimeProfile === 'eth-scalping';
    this.timelyCells = exitOnly ? new Set() : (this.deps.timelyResearch?.() ?? new Set());
    this.forwardCells = exitOnly ? new Set() : (this.deps.store.forwardCollectionKeys?.() ?? new Set());
    this.replayCells = cfg.incubator.mirror?.enabled
      ? ((await this.deps.store.replayCollectionKeys?.()) ?? new Set())
      : new Set();
    for (const key of this.collectingReplay)
      if (!this.replayCells.has(key)) this.collectingReplay.delete(key);
    this.readingCells = new Set([
      ...(cfg.executionPlans ?? [])
        .filter(
          (p) =>
            p.enabled &&
            (p.comparison?.kind === 'maker-fill' ||
              p.readingOverride ||
              solFilterPlan(p) ||
              ([SOL_MAKER_REFERENCE_ID, SOL_MAKER_TICK_REFERENCE_ID].includes(p.id) &&
                p.revision === 1 &&
                p.scannerId === SOL_MAKER_SCANNER &&
                p.symbol === 'SOLUSD' &&
                p.tf === '15m')),
        )
        .map((p) => `${p.scannerId}:${p.symbol}:${p.tf}`),
      ...[...this.deps.paper.openPositions(), ...this.deps.paper.pendingEntries()]
        .filter((p) => p.executionPlan?.readingOverride)
        .map((p) => `${p.executionPlan!.sourceScannerId}:${p.symbol}:${p.tf}`),
    ]);
    if (!cfg.incubator?.enabled && !exitOnly) {
      this.pairs = [];
      this.dispatch.prune(new Set());
      return;
    }
    this.pairs = exitOnly
      ? []
      : this.deps.store
          .list([...ACTIVE_STAGES, 'tracked'])
          .filter(
            (r) =>
              r.tf in TF_SECONDS &&
              this.deps.registry.get(r.scannerId)?.status === 'ok' &&
              (!paperOnlyCell(cfg, r) || !this.shadowScanRefusal(r)),
          );
    for (const p of this.planSources())
      if (
        this.deps.registry.get(p.scannerId)?.status === 'ok' &&
        (!paperOnlyCell(cfg, p) || !this.shadowScanRefusal(p)) &&
        !this.pairs.some((x) => x.scannerId === p.scannerId && x.symbol === p.symbol && x.tf === p.tf)
      )
        this.pairs.push(p);
    this.dispatch.prune(new Set(this.pairs.map((r) => `${r.scannerId}:${r.symbol}:${r.tf}`)));
    // symbols of open shadow positions keep their 1m feed until those positions close
    const symbols = new Set(this.symbols());
    this.deps.subscribe?.([...symbols]);
    for (const symbol of symbols) {
      try {
        for (const tf of new Set(this.pairs.filter((r) => r.symbol === symbol).map((r) => r.tf))) {
          if (!this.deps.candles.has(symbol, tf)) await this.deps.candles.track(symbol, tf, cfg.historyBars);
          this.recoverFreshClose(symbol, tf);
        }
        if (!this.deps.candles.has(symbol, '1m')) await this.deps.candles.track(symbol, '1m', 300);
      } catch (e: any) {
        log.warn(`shadow: cannot track ${symbol}: ${e?.message ?? e}`);
      }
    }
  }

  /** Recover only a still-fresh, integrity-checked close missed during startup/sync.
   * Neither stale entries nor forming/recovering candles are replayed. */
  private recoverFreshClose(symbol: string, tf: string) {
    if (this.deps.candles.scanReadiness?.(symbol, tf) !== null) return;
    const bar = this.deps.candles.get(symbol, tf, { closedOnly: true, limit: 1 }).at(-1);
    if (!bar) return;
    const closedAt = bar.time + TF_SECONDS[tf] * 1000;
    if (closedAt > Date.now() || this.budgetMs(this.deps.cfgRef(), closedAt) <= 0) return;
    this.onBarClosed(symbol, tf, closedAt);
  }

  private onBarClosed(symbol: string, tf: string, closedAt = Date.now()) {
    if (this.stopped) return;
    const due = this.pairs.filter(
      (r) =>
        r.symbol === symbol &&
        r.tf === tf &&
        (this.marks.get(`${r.scannerId}:${symbol}:${tf}`) ?? -Infinity) < closedAt - TF_SECONDS[tf] * 1000 &&
        (this.scheduledBars.get(`${r.scannerId}:${symbol}:${tf}`) ?? -Infinity) < closedAt,
    );
    if (!due.length) return;
    // measured from when the bar actually closed, not from now: tracking a new market announces its
    // newest closed bar mid-cycle, and a scan of a bar that old could never be traded
    const barAt = closedAt,
      seenAt = Date.now();
    for (const r of due) {
      this.scheduledBars.set(`${r.scannerId}:${symbol}:${tf}`, barAt);
    }
    if (this.deps.store.noteScheduledShadowScans)
      this.deps.store.noteScheduledShadowScans(due, barAt - TF_SECONDS[tf] * 1000);
    else for (const r of due) this.deps.store.noteShadowScan?.(r, barAt - TF_SECONDS[tf] * 1000, 'scheduled');
    void this.launchClose(due, barAt, seenAt, symbol, tf).catch((e) => {
      for (const r of due) this.releaseScheduled(r, barAt);
      if (!this.stopped) log.warn(`shadow close dispatch failed: ${String(e)}`);
    });
  }

  private async launchClose(due: PairRow[], barAt: number, seenAt: number, symbol: string, tf: string) {
    // decision 165: a pair the account may copy is scanned at once, in the pool's `mirror` tier (after the account's own
    // scans, before background work); the 20 s wait and the background queue had put the account's mirrored entries a
    // median 54 s after the bar's close
    const mirror = this.deps.cfgRef().incubator?.mirror?.enabled === true && Boolean(this.deps.mirror);
    // decision 201: a pair holding a position — in the account (copied before copying was switched off) or in the shadow
    // book itself — is scanned in the mirror tier and never dropped under backpressure: an exit there is a position's
    const shadowHeld = new Set(
      this.deps.paper
        .openPositions()
        .filter((p) => p.symbol === symbol && p.tf === tf)
        .map((p) => p.executionPlan?.sourceScannerId ?? p.scannerId),
    );
    const holds = (r: PairRow) =>
      shadowHeld.has(r.scannerId) || this.deps.accountHolds?.(r.scannerId, r.symbol, r.tf) === true;
    // decision 166: what can change the account first — its live pairs and any pair on a symbol it holds (an exit there
    // is money), then pairs it could enter now (not full, symbol free, market allowed), then the rest of the book
    const focus = this.deps.accountFocus?.();
    const canEnter = (r: PairRow) =>
      !!focus &&
      !focus.full &&
      !focus.held.has(r.symbol) &&
      this.deps.marketVerdict?.(r.symbol)?.allowed !== false;
    const rank = (r: PairRow) => (r.stage === 'live' || focus?.held.has(r.symbol) ? 0 : canEnter(r) ? 1 : 2);
    // In copy mode, unqualified research cells must not consume the urgent lane.
    const copyable = (r: PairRow) => {
      if (r.stage === 'tracked') return false;
      if (r.stage === 'live') return true;
      const reason = this.deps.store.copyRefusal(
        r,
        this.deps.cfgRef().incubator.mirror,
        this.turnoverOf(r.symbol),
      );
      const key = `${r.scannerId}:${r.symbol}:${r.tf}`;
      // Reuse the actual close-time verdict, not last night's gate statistics.
      // The existing one-in-four research lane can finish replay-restored samples,
      // positive or negative; it never grants copying or bypasses a forward hold.
      if (this.replayCells.has(key) && /^mirror held: \d+\/\d+ shadow closes$/.test(reason ?? ''))
        this.collectingReplay.add(key);
      else this.collectingReplay.delete(key);
      return reason === null;
    };
    // Rank across symbols in the shared mirror queue, not just within this
    // symbol's callback. Research positions still precede ordinary research.
    const mirrorRanks = new Map<PairRow, number>();
    const urgent: PairRow[] = [],
      runnable: PairRow[] = [];
    let deadline = performance.now() + 10;
    for (const r of due) {
      if (this.stopped) {
        for (const cell of due) this.releaseScheduled(cell, barAt);
        return;
      }
      const refusal = this.shadowScanRefusal(r);
      if (refusal) {
        this.deps.store.noteShadowScan?.(r, barAt - TF_SECONDS[r.tf] * 1000, 'unavailable', refusal);
        this.releaseScheduled(r, barAt);
      } else {
        runnable.push(r);
        const held = holds(r),
          canCopy = mirror && (await this.qualifyCopy(() => copyable(r)));
        if (held || canCopy) {
          mirrorRanks.set(r, this.deps.accountHolds?.(r.scannerId, r.symbol, r.tf) ? 3 : canCopy ? 2 : 1);
          urgent.push(r);
        }
      }
      // Qualification still happens on the same rules, then again at entry.
      // Only ranking is cooperative: never block quote/exit timers for the universe.
      if (r !== due.at(-1) && performance.now() >= deadline) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        deadline = performance.now() + 10;
      }
    }
    if (this.stopped) {
      for (const cell of due) this.releaseScheduled(cell, barAt);
      return;
    }
    urgent.sort((a, b) => rank(a) - rank(b));
    const later = runnable.filter((r) => !urgent.includes(r));
    const launch = (rows: PairRow[], live: boolean) => {
      if (!rows.length) return;
      if (!live) {
        const cfg = this.deps.cfgRef();
        const deadline =
          barAt +
          (cfg.paper.maxSignalAgeSec > 0 ? cfg.paper.maxSignalAgeSec * 1000 : 300000) -
          RUN_ALLOWANCE_MS;
        for (const r of rows)
          this.dispatch.enqueue(`${r.scannerId}:${r.symbol}:${r.tf}`, { r, barAt, seenAt }, deadline);
        this.dispatch.drain();
        return;
      }
      for (const r of rows)
        this.runScheduled(r, barAt, live, seenAt, mirrorRanks.get(r)).catch((e) => {
          this.noteError(r, String(e?.message ?? e));
          log.warn(`shadow ${r.scannerId} ${symbol}: ${e?.message ?? e}`);
        });
    };
    launch(urgent, true);
    // Closed, integrity-checked bars are ready now. Pool priorities and reservations
    // protect account work; a fixed sleep only adds latency to every research signal.
    launch(later, false);
  }

  /**
   * How long this run is still worth doing. A signal older than `maxSignalAgeSec` is rejected at the
   * engine, so a scan that cannot finish inside what is left of that window should never occupy a
   * worker — it would cost the CPU and still produce a rejected signal.
   */
  private budgetMs(cfg: AppConfig, barAt: number): number {
    const age = cfg.paper.maxSignalAgeSec > 0 ? cfg.paper.maxSignalAgeSec * 1000 : 300_000;
    return Math.max(0, age - (Date.now() - barAt) - RUN_ALLOWANCE_MS);
  }

  /**
   * Decision 166: how a bar close's wave of mirror-tier scans spent its time, so latency is measured, not guessed. Per
   * wave (timeframe and bar): from the close to its announcement (seen), from there to each run's dispatch (prep), in the pool before and around the script
   * (queue), the script itself (exec), and the close to the last result. Logged once the wave is quiet for 5 s.
   */
  private waves = new Map<
    string,
    {
      tf: string;
      barAt: number;
      seen: number[];
      prep: number[];
      queue: number[];
      exec: number[];
      last: number;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  readonly lastWaves: Array<{
    tf: string;
    barAt: number;
    runs: number;
    doneSec: number;
    seenP50: number;
    seenP90: number;
    prepP50: number;
    queueP50: number;
    queueP90: number;
    execP50: number;
    execP90: number;
  }> = [];
  private noteWave(tf: string, barAt: number, seenAt: number, tPool: number, tDone: number, execMs: number) {
    const key = `${tf}:${barAt}`;
    const w = this.waves.get(key) ?? { tf, barAt, seen: [], prep: [], queue: [], exec: [], last: 0 };
    w.seen.push(seenAt - barAt);
    w.prep.push(tPool - seenAt);
    w.exec.push(execMs);
    w.queue.push(Math.max(0, tDone - tPool - execMs));
    w.last = Math.max(w.last, tDone);
    this.waves.set(key, w);
    if (w.timer) clearTimeout(w.timer);
    w.timer = setTimeout(() => {
      this.waves.delete(key);
      const q = (a: number[], p: number) => {
        const x = [...a].sort((m, n) => m - n);
        return x[Math.min(x.length - 1, Math.floor(p * x.length))] ?? 0;
      };
      const sum = {
        tf,
        barAt,
        runs: w.exec.length,
        doneSec: Math.round((w.last - barAt) / 100) / 10,
        seenP50: q(w.seen, 0.5),
        seenP90: q(w.seen, 0.9),
        prepP50: q(w.prep, 0.5),
        queueP50: q(w.queue, 0.5),
        queueP90: q(w.queue, 0.9),
        execP50: q(w.exec, 0.5),
        execP90: q(w.exec, 0.9),
      };
      this.lastWaves.unshift(sum);
      if (this.lastWaves.length > 24) this.lastWaves.pop();
      log.info(
        `shadow wave ${tf} ${new Date(barAt).toISOString().slice(11, 16)}: ${sum.runs} runs done ${sum.doneSec}s after close · close seen p50 ${sum.seenP50} p90 ${sum.seenP90}ms · prep p50 ${sum.prepP50}ms · queue p50 ${sum.queueP50} p90 ${sum.queueP90}ms · exec p50 ${sum.execP50} p90 ${sum.execP90}ms`,
      );
    }, 5_000);
    w.timer.unref?.();
  }

  private noteError(r: PairRow, error: string) {
    this.stats.errors++;
    const prev = this.stats.lastErrors[r.scannerId];
    this.stats.lastErrors[r.scannerId] = {
      error: error.slice(0, 200),
      at: Date.now(),
      count: (prev?.count ?? 0) + 1,
      symbol: r.symbol,
      tf: r.tf,
    };
    const keys = Object.keys(this.stats.lastErrors);
    if (keys.length > 60)
      delete this.stats.lastErrors[
        keys.sort((a, b) => this.stats.lastErrors[a].at - this.stats.lastErrors[b].at)[0]
      ];
  }

  private shadowEntryRefusal(r: Pick<PairRow, 'scannerId' | 'symbol' | 'tf'>): string | null {
    const cfg = this.deps.cfgRef();
    if (cfg.runtimeProfile === 'eth-scalping') return 'ETH scalping profile retired shadow entries';
    if (paperOnlyCell(cfg, r)) return 'cell reserved for paper execution';
    const quarantine = this.deps.store.quarantineReason?.(r.scannerId);
    return quarantine ? `scanner quarantined: ${quarantine}` : null;
  }

  /** A blocked cell may still need Pine to manage existing positions and orders. */
  private shadowScanRefusal(r: PairRow): string | null {
    const reason = this.shadowEntryRefusal(r);
    if (!reason) return null;
    const held =
      this.deps.store.rotationHolds?.(r) ||
      this.deps.accountHolds?.(r.scannerId, r.symbol, r.tf) ||
      [...(this.deps.paper.openPositions?.() ?? []), ...(this.deps.paper.pendingEntries?.() ?? [])].some(
        (p) =>
          (p.executionPlan?.sourceScannerId ?? p.scannerId) === r.scannerId &&
          p.symbol === r.symbol &&
          p.tf === r.tf,
      );
    return held ? null : reason;
  }

  private async run(
    rAtStart: PairRow,
    barAt = Date.now(),
    live = false,
    seenAt = Date.now(),
    rank?: number,
    releaseCompute?: () => void,
  ): Promise<void> {
    let r = rAtStart;
    const s = this.deps.registry.get(r.scannerId);
    if (!s || s.status !== 'ok') {
      this.deps.store.noteShadowScan?.(
        r,
        barAt - TF_SECONDS[r.tf] * 1000,
        'unavailable',
        'scanner unavailable',
      );
      return;
    }
    const entryRefusal = () => this.shadowEntryRefusal(r);
    const refusal = this.shadowScanRefusal(r);
    if (refusal) {
      this.deps.store.noteShadowScan?.(r, barAt - TF_SECONDS[r.tf] * 1000, 'unavailable', refusal);
      return;
    }
    const cfg = this.deps.cfgRef();
    const scannerCfgAtStart = JSON.stringify(cfg.scanners[s.id] ?? null);
    const bars = this.deps.candles.get(r.symbol, r.tf, { closedOnly: true, limit: cfg.historyBars });
    const readiness = this.deps.candles.scanReadiness?.(r.symbol, r.tf);
    if (readiness || bars.length < 50) {
      this.deps.store.noteShadowScan?.(
        r,
        barAt - TF_SECONDS[r.tf] * 1000,
        'waiting',
        readiness ?? 'fewer than 50 candles',
      );
      return;
    }
    this.deps.store.noteShadowScan?.(r, barAt - TF_SECONDS[r.tf] * 1000, 'running');
    const market = await this.deps.marketInfo(r.symbol);
    // Already accepted scans still persist their receipts during shutdown.
    // stop() releases waiters and the inbox defers application until recovery.
    if (!this.stopped && rank !== 3) {
      const wait = this.prepareScan();
      if (wait) await wait;
    }
    // the scanner's configured input overrides, exactly as a live run of it would use
    const inputs = cfg.scanners[s.id]?.inputs;
    const budget = this.budgetMs(cfg, barAt);
    if (budget <= 0) {
      this.stats.expired++;
      this.deps.store.noteShadowScan?.(
        r,
        barAt - TF_SECONDS[r.tf] * 1000,
        'expired',
        'scan reached the unchanged signal-age deadline',
      );
      return;
    }
    const tPool = Date.now();
    // decision 193: output back to the watermark (capped), so a stall's exits are still there to read
    const win = this.marks.window(`${r.scannerId}:${r.symbol}:${r.tf}`, bars.at(-1)!.time, r.tf);
    const res = await this.deps.pool.run(
      {
        scannerId: s.id,
        source: s.patched,
        symbol: r.symbol,
        tf: r.tf,
        tickSize: market.tickSize,
        bars,
        tailBars: win.tailBars,
        plotTail: 400,
        inputs: inputs && Object.keys(inputs).length ? inputs : undefined,
        timezone: cfg.scanners[s.id]?.timezone,
      },
      {
        deadlineMs: budget,
        priority: live ? 'mirror' : 'shadow',
        ...(live && rank !== undefined ? { rank } : {}),
      },
    );
    releaseCompute?.();
    this.stats.runs++;
    this.stats.lastBarAt = bars.at(-1)!.time;
    if (live) this.noteWave(r.tf, barAt, seenAt, tPool, Date.now(), res.ms ?? 0);
    if (!res.ok) {
      this.deps.store.noteShadowScan?.(
        r,
        barAt - TF_SECONDS[r.tf] * 1000,
        'failed',
        res.error ?? 'unknown scanner error',
      );
      if (/too late to be useful/.test(res.error ?? '')) this.stats.expired++;
      else this.noteError(r, res.error ?? 'unknown');
      return;
    }
    // decision 193: the run waited in the queue; the pair may have been retired or re-staged, the scanner re-configured
    // or its source replaced meanwhile. As the account's engine does, act only if all of that still holds — and on the
    // pair's current stage, which decides whether the account is offered the event
    const cur =
      r.id < 0
        ? this.planSources().find(
            (p) => p.scannerId === r.scannerId && p.symbol === r.symbol && p.tf === r.tf,
          )
        : this.deps.store.get(r.id);
    const cfgNow = this.deps.cfgRef();
    if (
      !cur ||
      !([...ACTIVE_STAGES, 'tracked'] as string[]).includes(cur.stage) ||
      !cfgNow.incubator?.enabled ||
      JSON.stringify(cfgNow.scanners[s.id] ?? null) !== scannerCfgAtStart ||
      this.deps.registry.get(s.id)?.patched !== s.patched
    ) {
      this.stats.superseded++;
      this.deps.store.noteShadowScan?.(
        r,
        barAt - TF_SECONDS[r.tf] * 1000,
        'superseded',
        'allocation, source or configuration changed during scan',
      );
      return;
    }
    r = cur;
    const key = `${r.scannerId}:${r.symbol}:${r.tf}`;
    const prev = this.labels.get(key);
    const current = new Set(res.labels.map(labelKey));
    const newLabelKeys = prev ? new Set([...current].filter((k) => !prev.has(k))) : new Set<string>();

    const lastBar = bars.at(-1)!;
    const READ = readingOf(cfg.scanners[s.id], s.id, (TF_SECONDS[r.tf] ?? 0) * 1000, s.patched, s.variantOf); // decision 195
    const derived = applyRules({
      scannerId: s.id,
      alerts: res.alerts,
      shapes: res.shapes,
      labels: res.labels,
      plots: res.plots,
      rule: cfg.scanners[s.id]?.rule ?? null,
      bars,
      mode: 'live',
      newLabelKeys,
      ...READ.rule,
    });
    // decision 125: read from the bar after the last one this pair acted on; entries on a superseded bar are stale and dropped
    const drops: Record<string, number> = {};
    const events = extractEvents(res.alerts, res.shapes, {
      drops,
      barMs: (TF_SECONDS[r.tf] ?? 0) * 1000,
      drawn: res.labels,
      scannerId: s.id,
      sinceBarTime: win.since,
      derived,
      ...READ.extract,
    }).filter((ev) => !(ev.kind === 'entry' && ev.barTime < lastBar.time));
    this.deps.store.noteChartReceipt?.(
      s.id,
      r.symbol,
      r.tf,
      s.patched,
      cfg.scanners[s.id],
      bars,
      res,
      events,
    );
    const needsRawScan = Boolean(
      (this.deps.compareSourceScan &&
        (cfg.executionPlans ?? []).some(
          (p) =>
            p.enabled &&
            p.comparison?.kind === 'maker-fill' &&
            p.scannerId === s.id &&
            p.symbol === r.symbol &&
            p.tf === r.tf,
        )) ||
      (this.deps.compareScan &&
        ((cfg.executionPlans ?? []).some(
          (p) =>
            p.enabled &&
            (p.readingOverride || solFilterPlan(p)) &&
            p.scannerId === s.id &&
            p.symbol === r.symbol &&
            p.tf === r.tf,
        ) ||
          [...this.deps.paper.openPositions(), ...this.deps.paper.pendingEntries()].some(
            (p) =>
              p.executionPlan?.readingOverride &&
              p.executionPlan.sourceScannerId === s.id &&
              p.symbol === r.symbol &&
              p.tf === r.tf,
          ))),
    );
    const exitMode = cfg.scanners[s.id]?.exitMode ?? 'both';
    const deliveries: ShadowDelivery[] = events
      .filter((ev) => ev.kind === 'entry' || ev.kind === 'exit')
      .map((event) => ({
        version: 1 as const,
        plansFingerprint: this.plansFingerprint(r),
        cell: r,
        scannerName: s.name,
        patched: s.patched,
        sourceHash: sourceHash(s.patched),
        fingerprint: this.receiptFingerprint(s, r.tf),
        reading: policyReading(cfg.scanners[s.id]),
        accountTarget: this.deps.accountTargets?.(s.id, r.symbol, r.tf, event.side),
        event,
        bars,
        market,
        lastBar,
        exitMode,
        receivedAt: Date.now(),
        target: {
          positionId:
            this.deps.paper
              .openPositions()
              .find(
                (p) =>
                  p.scannerId === s.id &&
                  p.symbol === r.symbol &&
                  p.tf === r.tf &&
                  (!event.side || p.side === event.side),
              )?.id ?? null,
          pendingIds: (this.deps.paper.pendingEntries?.() ?? [])
            .filter(
              (p) =>
                p.scannerId === s.id &&
                p.symbol === r.symbol &&
                p.tf === r.tf &&
                (!event.side || p.side === event.side),
            )
            .map((p) => p.id),
        },
      }));
    if (needsRawScan)
      deliveries.unshift({
        version: 1,
        cell: r,
        scannerName: s.name,
        patched: s.patched,
        sourceHash: sourceHash(s.patched),
        fingerprint: this.receiptFingerprint(s, r.tf),
        reading: policyReading(cfg.scanners[s.id]),
        plansFingerprint: this.plansFingerprint(r),
        scan: {
          prepareDepth: Boolean(
            this.deps.compareScan &&
            ((cfg.executionPlans ?? []).some(
              (p) =>
                p.enabled &&
                (p.readingOverride || solFilterPlan(p)) &&
                p.scannerId === s.id &&
                p.symbol === r.symbol &&
                p.tf === r.tf,
            ) ||
              [...this.deps.paper.openPositions(), ...this.deps.paper.pendingEntries()].some(
                (p) =>
                  p.executionPlan?.readingOverride &&
                  p.executionPlan.sourceScannerId === s.id &&
                  p.symbol === r.symbol &&
                  p.tf === r.tf,
              )),
          ),
          result: res,
          events,
          drops,
          since: win.since,
          newLabelKeys: [...newLabelKeys],
          variantOf: s.variantOf,
        },
        event: {
          kind: 'info',
          label: 'scan-output',
          source: 'alert',
          message: '',
          tp: [],
          barTime: lastBar.time,
          barIndex: bars.length - 1,
        },
        bars,
        market,
        lastBar,
        exitMode,
        receivedAt: Date.now(),
        target: { positionId: null, pendingIds: [] },
      });
    if (this.inbox) {
      const rows = this.inbox.accept(deliveries, () => {
        const marks = this.deps.store.liveMarks() ?? {};
        marks[key] = Math.max(marks[key] ?? 0, lastBar.time);
        this.deps.store.setLiveMarks(marks);
      });
      this.marks.reload?.();
      this.labels.set(key, current);
      for (const row of rows) await this.processReceipt(row, false);
    } else {
      // Isolated diagnostics can provide a non-persistent paper stub; the runtime always owns a Db.
      this.marks.advance(key, lastBar.time);
      this.labels.set(key, current);
      for (const delivery of deliveries) {
        if (delivery.scan) {
          if (delivery.scan.prepareDepth) await this.deps.paper.prepareEntryDepth?.(r.symbol);
          this.compareRawScan(delivery);
          continue;
        }
        if (delivery.event.kind === 'entry' && entryRefusal()) continue;
        await this.mirrorReceipt(delivery);
        if (delivery.event.kind === 'entry') await this.deps.paper.prepareEntryDepth?.(r.symbol);
        this.compareReceipt(delivery);
        if (!delivery.scan) this.applyReceipt(delivery);
      }
    }
    this.deps.store.noteShadowScan?.(
      r,
      lastBar.time,
      'scanned',
      entryRefusal() ? `exit-only: ${entryRefusal()}` : null,
      entryRefusal() ? 0 : events.filter((e) => e.kind === 'entry').length,
    );
  }
  private plansFingerprint(r: { scannerId: string; symbol: string; tf: string }) {
    return sourceHash(
      stablePolicy(
        (this.deps.cfgRef().executionPlans ?? []).filter(
          (p) => p.scannerId === r.scannerId && p.symbol === r.symbol && p.tf === r.tf,
        ),
      ),
    )!;
  }
  private compareRawScan(d: ShadowDelivery, recovery = false) {
    const data = d.scan;
    if (!data) return;
    const r = d.cell,
      s = {
        id: r.scannerId,
        name: d.scannerName,
        patched: d.patched,
        variantOf: data.variantOf,
      } as LoadedScanner;
    const cfg = this.deps.cfgRef(),
      events = data.events,
      drops = data.drops,
      res = data.result,
      bars = d.bars,
      market = d.market,
      lastBar = d.lastBar;
    const newLabelKeys = new Set(data.newLabelKeys),
      win = { since: data.since };
    const entryRefusal = () => this.shadowEntryRefusal(r);
    if (
      this.deps.compareSourceScan &&
      (cfg.executionPlans ?? []).some(
        (p) =>
          p.enabled &&
          p.comparison?.kind === 'maker-fill' &&
          p.scannerId === s.id &&
          p.symbol === r.symbol &&
          p.tf === r.tf,
      )
    ) {
      try {
        this.deps.compareSourceScan({
          scannerId: s.id,
          scannerName: s.name,
          symbol: r.symbol,
          tf: r.tf,
          events,
          drops,
          bars,
          market,
          at: Date.now(),
          refPrice: this.deps.paper.mark(r.symbol) ?? lastBar.close,
        });
      } catch (error) {
        throw error;
      }
    }
    // Interpretation experiments see the raw output even when today's reader found no entry.
    if (
      this.deps.compareScan &&
      ((cfg.executionPlans ?? []).some(
        (p) =>
          p.enabled &&
          (p.readingOverride || solFilterPlan(p)) &&
          p.scannerId === s.id &&
          p.symbol === r.symbol &&
          p.tf === r.tf,
      ) ||
        [...this.deps.paper.openPositions(), ...this.deps.paper.pendingEntries()].some(
          (p) =>
            p.executionPlan?.readingOverride &&
            p.executionPlan.sourceScannerId === s.id &&
            p.symbol === r.symbol &&
            p.tf === r.tf,
        ))
    ) {
      const at = Date.now(),
        refPrice = this.deps.paper.mark(r.symbol) ?? lastBar.close,
        atr = lastAtr(bars, 14);
      try {
        this.deps.compareScan({
          scannerId: s.id,
          scannerName: s.name,
          symbol: r.symbol,
          tf: r.tf,
          result: res,
          patched: s.patched,
          variantOf: s.variantOf,
          since: win.since,
          newLabelKeys,
          bars,
          market,
          at,
          refPrice,
          recovery,
          refusal: (ev) => {
            if (ev.kind === 'entry') {
              const invalid = this.invalidReceipt({ ...d, event: ev });
              if (invalid) return invalid;
              if (d.plansFingerprint !== this.plansFingerprint(r))
                return 'comparison plans changed before decision';
            }
            if (ev.kind === 'entry' && entryRefusal()) return entryRefusal();
            const g = cfg.paper.trendGate;
            if (g?.enabled && ev.side) {
              const tf = g.tf && g.tf !== r.tf ? g.tf : r.tf;
              const reason = trendGateReason(
                ev.side,
                trendNow(
                  this.deps.candles
                    .get(r.symbol, tf, { closedOnly: true, limit: g.emaLen * 4 })
                    .map((b) => b.close),
                  g.emaLen,
                ),
                cfg.scanners[s.id]?.trendGate ?? g.mode,
              );
              if (reason) return reason;
            }
            return shadowRefusal({
              regime: cfg.risk?.regime,
              scannerId: s.id,
              symbol: r.symbol,
              at,
              price: ev.price && ev.price > 0 ? ev.price : refPrice,
              atr,
              bars,
              market: this.deps.marketVerdict?.(r.symbol),
            })?.reason;
          },
        });
      } catch (error) {
        throw error;
      }
    }
  }
  private receiptFingerprint(s: LoadedScanner, tf: string) {
    const { sha, ...parts } = configFingerprint(this.deps.cfgRef(), s.id, tf, {
      source: sourceHash(s.patched),
      book: 2,
    }).parts;
    return sourceHash(stablePolicy(parts))!;
  }
  private invalidReceipt(d: ShadowDelivery): string | null {
    if (d.event.kind !== 'entry') return null;
    const cfg = this.deps.cfgRef(),
      r = d.cell,
      s = this.deps.registry.get(r.scannerId);
    if (!cfg.incubator.enabled) return 'shadow disabled before decision';
    if (paperOnlyCell(cfg, r)) return 'cell reserved for paper execution';
    if (!s || s.status !== 'ok' || this.receiptFingerprint(s, r.tf) !== d.fingerprint)
      return 'source or policy changed before decision';
    const cur =
      r.id < 0
        ? this.planSources().find(
            (p) => p.scannerId === r.scannerId && p.symbol === r.symbol && p.tf === r.tf,
          )
        : this.deps.store.get(r.id);
    if (!cur || cur.stage !== r.stage || cur.since !== r.since) return 'allocation changed before decision';
    const age = cfg.paper.maxSignalAgeSec ?? 0;
    if (age > 0 && Date.now() - d.event.barTime - TF_SECONDS[r.tf] * 1000 > age * 1000)
      return 'interrupted shadow signal expired';
    return this.deps.store.quarantineReason?.(r.scannerId) ?? null;
  }
  async recoverReceipts() {
    if (this.stopped || this.recovering || !this.inbox) return;
    this.recovering = true;
    try {
      for (const row of this.inbox.pending()) {
        if (this.stopped) break;
        await this.processReceipt(row, true);
      }
    } finally {
      this.recovering = false;
    }
  }
  private deliveryFailed(row: ShadowReceipt, error: unknown) {
    this.inbox!.fail(row.id);
    if (row.attempts === 0 || row.attempts % 60 === 0)
      log.warn(
        `shadow receipt ${row.id.slice(0, 12)} pending: ${String((error as Error)?.message ?? error)}`,
      );
  }
  private async processReceipt(row: ShadowReceipt, recovery: boolean) {
    if (!this.inbox || this.stopped || this.processing.has(row.id)) return;
    this.processing.add(row.id);
    try {
      let current = this.inbox.current(row.id);
      if (!current.payload) return;
      const d = JSON.parse(current.payload) as ShadowDelivery;
      if (d.version !== 1) throw Error('unsupported shadow receipt');
      if (!current.account_done) {
        try {
          if (!d.scan && !this.invalidReceipt(d)) await this.mirrorReceipt(d, recovery);
          this.inbox.finish(row.id, 'account', 'account handoff acknowledged');
        } catch (error) {
          this.deliveryFailed(row, error);
        }
      }
      current = this.inbox.current(row.id);
      if ((d.scan?.prepareDepth || d.event.kind === 'entry') && !this.invalidReceipt(d))
        await this.deps.paper.prepareEntryDepth?.(d.cell.symbol);
      if (this.stopped) return;
      if (
        recovery &&
        d.scan?.prepareDepth &&
        !this.invalidReceipt({ ...d, event: { ...d.event, kind: 'entry' } }) &&
        (!this.deps.paper.hasFreshPrice(d.cell.symbol, 'buy') ||
          !this.deps.paper.hasFreshPrice(d.cell.symbol, 'sell'))
      )
        throw Error('waiting for fresh comparison recovery price');
      if (!current.compare_done) {
        try {
          if (d.scan) this.compareRawScan(d, recovery);
          else if (!this.invalidReceipt(d)) this.compareReceipt(d, recovery);
          this.inbox.finish(row.id, 'compare', 'comparison handoff acknowledged');
        } catch (error) {
          this.deliveryFailed(row, error);
        }
      }
      current = this.inbox.current(row.id);
      if (current.shadow_done || this.stopped) return;
      if (d.scan) {
        this.inbox.finish(row.id, 'shadow', 'raw comparison scan received');
        return;
      }
      if (this.stopped) return;
      if (
        recovery &&
        d.event.kind === 'entry' &&
        !this.invalidReceipt(d) &&
        !this.deps.paper.hasFreshPrice(d.cell.symbol, d.event.side === 'long' ? 'buy' : 'sell')
      )
        throw Error('waiting for fresh recovery price');
      const fkey = `${d.cell.scannerId}|${d.cell.symbol}|${d.cell.tf}`,
        funnel = structuredClone(this.funnel.get(fkey)),
        pending = new Map([...this.pendingFunnel].filter(([, p]) => p.key === fkey)),
        stats = structuredClone(this.stats);
      try {
        this.deps.paper.commitDecision(() => {
          const invalid = this.invalidReceipt(d);
          if (!invalid) this.applyReceipt(d, recovery);
          else if (d.event.kind === 'entry')
            this.deps.paper.recordGatedEntry(
              d.event,
              {
                scannerId: d.cell.scannerId,
                scannerName: d.scannerName,
                symbol: d.cell.symbol,
                tf: d.cell.tf,
                market: d.market,
                atr: lastAtr(d.bars, 14),
                refPrice: this.deps.paper.mark(d.cell.symbol) ?? d.lastBar.close,
                at: Date.now(),
                signalId: null,
                exitMode: d.exitMode,
                signalBar: d.lastBar,
              },
              invalid,
              'recovery',
            );
          this.inbox!.finish(row.id, 'shadow', invalid ?? 'shadow decision committed');
        });
      } catch (e) {
        if (funnel) this.funnel.set(fkey, funnel);
        else this.funnel.delete(fkey);
        for (const [id, p] of this.pendingFunnel) if (p.key === fkey) this.pendingFunnel.delete(id);
        for (const [id, p] of pending) this.pendingFunnel.set(id, p);
        Object.assign(this.stats, stats);
        throw e;
      }
    } catch (error) {
      this.deliveryFailed(row, error);
    } finally {
      this.processing.delete(row.id);
    }
  }
  private async mirrorReceipt(delivery: ShadowDelivery, recovery = false) {
    const r = delivery.cell,
      s = {
        ...this.deps.registry?.get?.(r.scannerId),
        id: r.scannerId,
        name: delivery.scannerName,
        patched: delivery.patched,
      } as LoadedScanner;
    const ev = delivery.event,
      bars = delivery.bars,
      market = delivery.market,
      lastBar = delivery.lastBar,
      exitMode = delivery.exitMode,
      cfg = this.deps.cfgRef();
    let now = Date.now();
    // decision 116: the account is offered the same event, and judges it by its own gates and caps
    // decision 139: a tracked cell is the operator's to watch, never the account's to copy
    // decision 201: an exit reaches the account whenever the account holds the position, copying on or off — switching
    // copying off used to switch off the script exits of the positions it had already opened
    const exitForHeld =
      ev.kind === 'exit' &&
      Boolean(this.deps.mirror) &&
      this.deps.accountHolds?.(s.id, r.symbol, r.tf) === true;
    if (exitForHeld && !(cfg.incubator.mirror?.enabled && r.stage !== 'tracked')) {
      this.stats.exitsForHeld++;
      await this.deps.mirror!(
        s,
        r.symbol,
        r.tf,
        ev,
        bars,
        market,
        exitMode,
        lastBar,
        delivery.accountTarget
          ? {
              ...delivery.accountTarget,
              receivedAt: delivery.receivedAt,
              readerAt: delivery.receivedAt,
              recovered: recovery,
            }
          : undefined,
      );
    } else if (
      cfg.incubator.mirror?.enabled &&
      this.deps.mirror &&
      r.stage !== 'tracked' &&
      (ev.kind === 'entry' || ev.kind === 'exit')
    ) {
      // decision 177: an entry is copied only once the pair has a record of its own and its market is deep enough; an
      // exit always goes through, since the account may hold the position
      const held =
        ev.kind === 'entry' && r.stage !== 'live'
          ? this.deps.store.copyRefusal(r, cfg.incubator.mirror, this.turnoverOf(r.symbol), now)
          : null;
      if (held) {
        this.stats.mirrorHeld++;
        this.deps.paper.recordGatedEntry(
          ev,
          {
            scannerId: s.id,
            scannerName: s.name,
            symbol: r.symbol,
            tf: r.tf,
            market,
            atr: lastAtr(bars, 14),
            refPrice: this.deps.paper.mark(r.symbol) ?? lastBar.close,
            at: now,
            signalId: null,
            exitMode,
            signalBar: lastBar,
            policy: this.deps.store.policyFor?.(r),
          },
          held,
          'copy',
          0,
        );
        log.debug(`${held}: ${s.id} ${r.symbol} ${r.tf} ${ev.side ?? ''}`);
      } else {
        this.stats.mirrored++;
        await this.deps.mirror(
          s,
          r.symbol,
          r.tf,
          ev,
          bars,
          market,
          exitMode,
          lastBar,
          delivery.accountTarget
            ? {
                ...delivery.accountTarget,
                receivedAt: delivery.receivedAt,
                readerAt: delivery.receivedAt,
                recovered: recovery,
              }
            : undefined,
        );
      }
    }
  }
  private compareReceipt(d: ShadowDelivery, recovery = false) {
    if (!this.deps.compare) return;
    if (d.event.kind === 'entry' && d.plansFingerprint !== this.plansFingerprint(d.cell)) return;
    const r = d.cell,
      ev = d.event,
      cfg = this.deps.cfgRef(),
      g = cfg.paper.trendGate,
      at = Date.now();
    const refPrice = this.deps.paper.mark(r.symbol) ?? d.lastBar.close,
      atr = lastAtr(d.bars, 14);
    let trendReason: string | null = null;
    if (g?.enabled && ev.side) {
      const tf = g.tf && g.tf !== r.tf ? g.tf : r.tf;
      trendReason = trendGateReason(
        ev.side,
        trendNow(
          this.deps.candles.get(r.symbol, tf, { closedOnly: true, limit: g.emaLen * 4 }).map((b) => b.close),
          g.emaLen,
        ),
        cfg.scanners[r.scannerId]?.trendGate ?? g.mode,
      );
    }
    const refusal =
      ev.kind === 'entry'
        ? (trendReason ??
          shadowRefusal({
            regime: cfg.risk?.regime,
            scannerId: r.scannerId,
            symbol: r.symbol,
            at,
            price: ev.price && ev.price > 0 ? ev.price : refPrice,
            atr,
            bars: d.bars,
            market: this.deps.marketVerdict?.(r.symbol),
          })?.reason)
        : undefined;
    this.deps.compare({
      scannerId: r.scannerId,
      scannerName: d.scannerName,
      symbol: r.symbol,
      tf: r.tf,
      event: ev,
      bars: d.bars,
      market: d.market,
      at,
      refPrice,
      refusal,
      recovery,
    });
  }
  private applyReceipt(delivery: ShadowDelivery, recovery = false) {
    const r = delivery.cell,
      s = {
        ...this.deps.registry?.get?.(r.scannerId),
        id: r.scannerId,
        name: delivery.scannerName,
        patched: delivery.patched,
      } as LoadedScanner;
    const ev =
        recovery && delivery.event.kind === 'entry'
          ? { ...delivery.event, price: this.deps.paper.mark(r.symbol) ?? delivery.event.price }
          : delivery.event,
      bars = delivery.bars,
      market = delivery.market,
      lastBar = delivery.lastBar,
      exitMode = delivery.exitMode,
      cfg = this.deps.cfgRef();
    const entryRefusal = () => this.shadowEntryRefusal(r);
    let now = Date.now();
    if (ev.kind === 'entry' && ev.side) {
      if (entryRefusal()) return;
      // the shadow book is evidence for the live fleet, so it is gated exactly as the fleet is
      const g = cfg.paper.trendGate;
      let trendReason: string | null = null;
      if (g?.enabled) {
        const mode = cfg.scanners[s.id]?.trendGate ?? g.mode;
        const trendTf = g.tf && g.tf !== r.tf ? g.tf : r.tf;
        const closes = this.deps.candles
          .get(r.symbol, trendTf, { closedOnly: true, limit: g.emaLen * 4 })
          .map((b) => b.close);
        trendReason = trendGateReason(ev.side, trendNow(closes, g.emaLen), mode);
      }
      const atr = lastAtr(bars, 14);
      const refPrice = this.deps.paper.mark(r.symbol) ?? lastBar.close;
      // decision 112: the market and regime gates refuse a shadow entry exactly as they refuse a live one
      const fkey = `${s.id}|${r.symbol}|${r.tf}`;
      const refusal = shadowRefusal({
        regime: cfg.risk?.regime,
        scannerId: s.id,
        symbol: r.symbol,
        at: now,
        price: ev.price && ev.price > 0 ? ev.price : refPrice,
        atr,
        bars,
        market: this.deps.marketVerdict?.(r.symbol),
      });

      if (r.id < 0) return;
      if (trendReason || refusal)
        this.deps.paper.recordGatedEntry(
          ev,
          {
            scannerId: s.id,
            scannerName: s.name,
            symbol: r.symbol,
            tf: r.tf,
            market,
            atr,
            refPrice,
            at: now,
            signalId: null,
            exitMode,
            signalBar: lastBar,
          },
          trendReason ?? refusal!.reason,
          'admission',
        );
      if (trendReason) {
        this.stats.refused++;
        this.note(fkey, 'regime', now, trendReason);
        return;
      }
      if (refusal) {
        this.stats.refused++;
        this.note(fkey, refusal.kind, now, refusal.reason);
        return;
      }
      // decision 108: the same entry-time features and probability a live entry gets, so the shadow book can
      // compare saved predictions; chronological receipts are still required for prospective evidence.
      let features: Features | undefined;
      let mlProb: number | null = null;
      let predictionId: string | undefined;
      if (this.deps.ml && atr) {
        const price = ev.price && ev.price > 0 ? ev.price : refPrice;
        const plan = protectEntry(ev, cfg.scanners[s.id]?.entryProtection);
        const levels = resolveLevels(
          { side: ev.side, price, sl: plan.sl, tp: plan.tp, atr },
          cfg.paper,
          market.tickSize,
        );
        if (!('error' in levels)) {
          features = this.deps.ml.features({
            bars,
            i: bars.length - 1,
            ev,
            entry: price,
            sl: levels.sl,
            tp1: levels.tp[0],
            atr,
            levelsSource: levels.source,
          });
          const score = this.deps.ml.scoreEntry(
            s.id,
            features,
            { tf: r.tf, symbol: r.symbol, book: this.deps.paper.book, startedAt: now },
            false,
          );
          mlProb = score?.prob ?? null;
          predictionId = score?.receiptId;
        }
      }
      const d = this.deps.paper.onEntry(ev, {
        scannerId: s.id,
        scannerName: s.name,
        symbol: r.symbol,
        tf: r.tf,
        market,
        signalBar: lastBar,
        atr,
        refPrice,
        at: now,
        signalId: null,
        exitMode,
        features,
        mlProb,
      });
      if (['opened', 'reversed', 'pending'].includes(d.action))
        this.deps.ml?.bindPrediction(
          predictionId,
          this.deps.paper.book,
          d.position?.id ?? d.pendingId,
          d.position?.policy?.id ??
            this.deps.paper.pendingEntries().find((p) => p.id === d.pendingId)?.policy?.id,
        );
      if (d.action === 'opened' || d.action === 'reversed') this.stats.entries++;
      const kind: FunnelKind =
        d.action === 'opened' || d.action === 'reversed'
          ? 'opened'
          : funnelClass(`${d.action}:${d.reason ?? ''}`);
      this.note(fkey, kind, now, `${d.action}${d.reason ? ':' + d.reason : ''}`);
      if (kind === 'pending' && d.pendingId !== undefined)
        this.pendingFunnel.set(d.pendingId, { key: fkey, at: now });
    } else if (ev.kind === 'exit') {
      const held = this.deps.paper.findOpen(s.id, r.symbol, r.tf);
      if (r.id < 0 && !(cfg.runtimeProfile === 'eth-scalping' && held && !held.executionPlan)) return;
      if (
        held &&
        !sameExitSource(
          held.policy,
          delivery.sourceHash,
          delivery.reading as ReturnType<typeof policyReading>,
        )
      )
        return;
      this.deps.paper.onScriptExit(
        s.id,
        r.symbol,
        r.tf,
        ev.exitType ?? 'close',
        ev.price,
        now,
        exitMode,
        ev.side,
        delivery.target,
        {
          barTime: ev.barTime,
          label: ev.label,
          source: ev.source,
          ...(ev.authorEntryAt !== undefined ? { authorEntryAt: ev.authorEntryAt } : {}),
        },
      );
    }
  }
}
