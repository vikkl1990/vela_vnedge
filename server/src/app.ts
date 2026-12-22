import { adoptRelayHistory } from './ops/ethAlertHandover.ts';
import { priceTimeRefusal } from './execution/observationTime.ts';
import { peakCaptures } from './analytics/peakCapture.ts';
import { SubscriptionScope } from './subscriptions.ts';
import { CandleArchive } from './research/archive/runtime.ts';
import type { GoLiveVerdict } from './analytics/golive.ts';
import { ProductionReadiness } from './execution/readiness.ts';
import { startResearchTasks, stopResearchTasks, runResearchTask } from './research/tasks.ts';
import { mapForView } from './api/cooperativeView.ts';
import { RuntimeState } from './runtime.ts';
import { candleReplayBlock } from './paper/basket.ts';
import { scannerAttentionReadiness } from './scanners/attention.ts';
import { classMap, classOf } from './markets/classes.ts';
import { MoverStore, MOVER_WINDOWS_MIN } from './markets/movers.ts';
import { ASSET_GROUPS, ASSET_SECTORS } from '../../shared/assetClass.ts';
import { copyRecoveryRefusal } from './incubator/copyRecovery.ts';
import { bindScalperConnection } from './connections/scalperOffer.ts';
import { productFees, withProductFees } from './paper/productFees.ts';
import { currentPolicyEvidence, policyHealth } from './analytics/policyHealth.ts';
import { BoundExits } from './scanners/boundExits.ts';
import { createValidation, type ValidationModule } from './validation/runtime.ts';
import { PlanComparisons } from './paper/planComparisons.ts';
import { scannerWeekFunnel } from './scanners/activity.ts';
import { shadowCapacity } from './incubator/capacity.ts';
import { admissionEvidence } from './incubator/evidencePriority.ts';
import { EntryDepthGate, wireEntryDepth } from './risk/entryDepth.ts';
import { TradingStatus } from './delta/tradingStatus.ts';
import path from 'node:path';
import { lastAtr } from './data/indicators.ts';
import { trendSide } from './paper/logic.ts';
import { EvidenceReview } from './incubator/reviewLoop.ts';
import { IncubatorStore } from './incubator/store.ts';
import { restoreCooperatively } from './incubator/restorationStartup.ts';
import { ScreenQueue } from './incubator/screenQueue.ts';
import { PairAgents } from './incubator/pairAgents.ts';
import { aliasMap, duplicateGroups } from './scanners/identity.ts';
import { ShadowRunner } from './incubator/shadow.ts';
import { dailyReport } from './analytics/daily.ts';
import {
  listTrackers,
  removeTracker,
  saveTracker,
  trackerView,
  timelyTrackerKeys,
} from './incubator/tracker.ts';
import {
  approve as incubatorApprove,
  demote as incubatorDemote,
  reject as incubatorReject,
  evaluate as incubatorEvaluate,
  evaluateCooperative,
  admitOnly as incubatorAdmitOnly,
  candidateBlockers,
  syncLive as incubatorSyncLive,
  autoPromote as incubatorAutoPromote,
  livePairs,
} from './incubator/cycle.ts';
import { pairStats } from './incubator/gate.ts';
import {
  ConfigStore,
  isEthScalpCell,
  type ScannerConfig,
  DATA_DIR,
  ROOT_DIR,
  type AppConfig,
} from './config.ts';
import { band, learnBook } from './analytics/learning.ts';
import { goLive } from './analytics/golive.ts';
import { ContextCollector } from './context/collector.ts';
import { CandleStore } from './data/candleStore.ts';
import { Db } from './db.ts';
import { DeltaRest } from './delta/rest.ts';
import { DeltaFeed, type WsTicker } from './delta/ws.ts';
import { logger } from './log.ts';
import { MarketStructureTrail, type StructureLevel } from './paper/luxExits.ts';
import { configFingerprint, sourceHash } from './paper/fingerprint.ts';
import { filledEntries, proposalTimes, sizingDescription } from './api/uiMetrics.ts';
import { bookPaperConfig, scannerExitPolicy } from './paper/policy.ts';
import { readingOf } from './scanners/reading.ts';
import { PaperEngine } from './paper/engine.ts';
import { installEthPaperSources } from './scanners/ethPaperSources.ts';
import { pilotLimitReached } from './paper/pilotCapacity.ts';
import { startPrefixWarmup } from './execution/prefixWarmup.ts';
import { tryPrefix } from './pine/ethPrefixClient.ts';
import { PinePool, ethBurstBudget } from './pine/pool.ts';
import { ScannerEngine } from './scanners/engine.ts';
import { ScannerRegistry } from './scanners/registry.ts';
import { createExecutor, type ExchangeExecutor } from './execution/testnet.ts';
import { subscribeRealtime, wireRealtime } from './execution/wiring.ts';
import type { FundingJournal } from './execution/fundingJournal.ts';
import type { AccountAudit } from './execution/accountAudit.ts';
import { DeltaConnection } from './connections/delta.ts';
import type { AccountObserver } from './connections/observer.ts';
import type { DepthRecorder } from './execution/depthRecorder.ts';
import type { OrderFlowStore } from './orderflow/store.ts';
import type { MonitorRuntime } from './research/monitorRuntime.ts';
import type { FocusedReplay } from './research/focusedReplay.ts';
import { startEthRetreat } from './research/ethRetreat.ts';
import { startAgentReview } from './research/ethAgentRuntime.ts';
import { startEthSetupWatch } from './execution/ethSetupWiring.ts';
import type { EthWatchSnapshot } from '../../shared/ethSetupWatch.ts';
import type { ExecutionTiming } from './execution/executionTiming.ts';
import { eligibleEvidence } from './evidence/trades.ts';
import { TapeAudit } from './execution/tapeAudit.ts';
import { TF_SECONDS } from './config.ts';
import { MarketGate } from './risk/marketGate.ts';
import {
  ProfileStore,
  brokenRun,
  observeHistoricalRun,
  summarizeKind,
  type ProfileRow,
} from './scanners/profile.ts';
import { extractEvents } from './scanners/extractor.ts';
import { applyRules } from './scanners/rules.ts';
import { MarkStore } from './data/marks.ts';
import { RiskManager } from './risk/manager.ts';
import { MlService } from './ml/service.ts';
import { FeatureEnricher } from './ml/enrich.ts';
import { attachEntryState, EntryStateRecorder } from './ml/entryState.ts';
import { theCall, yardstick, type YardTrade } from './ml/yardstick.ts';
import { OpsService } from './ops/service.ts';
import { WorkerTracker } from './ops/workers.ts';
import { telegramFromEnv } from './ops/alerts.ts';
import { TelegramControl } from './telegram/control.ts';
import { telegramActions } from './telegram/commands.ts';

const log = logger.scoped('app');

/** Optional replacements for the network/file-backed collaborators (integration tests inject recorded feeds). */
export interface AppDeps {
  /** Isolated report bootstrap uses a disposable in-memory journal, never the live writer. */
  db?: Db;
  advisoryFeedFactory?: () => DeltaFeed;
  rest?: DeltaRest;
  feed?: DeltaFeed;
  registry?: ScannerRegistry;
  /** Replaces the Telegram transport for alerts. */
  alertTransport?: (text: string) => Promise<void>;
}

/** Composition root: wires feed → candles → scanners → paper engine, plus the optional testnet mirror. */
export class App {
  private subscriptions = new SubscriptionScope();
  private productionReadiness = new ProductionReadiness();
  private productionReadinessTimer: ReturnType<typeof setInterval> | null = null;
  private readinessGeneration = 0;
  private refreshingReadiness: Promise<void> | null = null;
  private refreshProductionReadiness(): Promise<void> {
    if (this.quiesced || this.executor?.transport.host !== 'production' || this.executor.transport.dryRun)
      return Promise.resolve();
    if (this.refreshingReadiness) return this.refreshingReadiness;
    const generation = this.readinessGeneration,
      cfg = structuredClone(this.config.get()),
      sources = this.readinessSources();
    const identity = this.productionReadiness.identity(cfg, sources),
      since = Date.now() - 30 * 86400000;
    const ids = currentPolicyEvidence(this.db, this.paper).ids;
    const trades = this.paper
      .trades({ limit: 5000 })
      .filter((t) => ids.has(t.id) && Number.isFinite(t.exitAt) && t.exitAt! >= since);
    const rs = [...trades]
      .sort((a, b) => a.exitAt! - b.exitAt!)
      .map((t) => (Number.isFinite(t.rMultiple) ? t.rMultiple! : 0));
    const returns =
      cfg.paper.sizingMode === 'margin' ? this.equityReturnsPct(new Set(trades.map((t) => t.id))) : null;
    const span =
      trades.length > 1
        ? (Math.max(...trades.map((t) => t.exitAt!)) - Math.min(...trades.map((t) => t.entryAt))) / 86400000
        : 1;
    const input = {
      rs,
      equityPcts: returns,
      lbPct90: returns && returns.length >= 10 ? band(returns).lb : null,
      tradesPerDay: trades.length / Math.max(1, span),
      riskPct: this.realisedRiskPct(new Set(trades.map((t) => t.id))) ?? cfg.paper.riskPerTradePct,
      dailyLossPct: cfg.risk.maxDailyLossPct,
      maxLossPct: cfg.risk.maxWeeklyLossPct || 30,
      drawdownAlertPct: cfg.alerts.drawdownPct,
      lb90: rs.length >= 10 ? band(rs).lb : null,
      haltsInWindow:
        this.db.get<{ n: number }>('SELECT count(*) n FROM risk_halts WHERE at>=?', since)?.n ?? 0,
      alertsConfigured: this.ops.alerts.configured,
    };
    this.refreshingReadiness = runResearchTask<GoLiveVerdict>('readiness', input)
      .then((v) => {
        if (
          !this.quiesced &&
          generation === this.readinessGeneration &&
          identity === this.productionReadiness.identity(this.config.get(), this.readinessSources())
        )
          this.productionReadiness.observe(v.ok, cfg, sources);
      })
      .catch(() => {
        this.productionReadiness.invalidate();
      })
      .finally(() => {
        this.refreshingReadiness = null;
      });
    return this.refreshingReadiness;
  }
  private readinessSources() {
    return Object.fromEntries(
      this.registry
        .all()
        .filter((s) => this.config.get().scanners[s.id]?.enabled)
        .map((s) => [s.id, this.sourceHashFor(s.id)]),
    );
  }
  private stopPrefixWarmup?: () => void;
  private quiesced = false;
  private restoringEvidence: Promise<boolean> | undefined;
  quiesce() {
    if (this.quiesced) return;
    this.quiesced = true;
    if (this.productionReadinessTimer) clearInterval(this.productionReadinessTimer);
    this.productionReadinessTimer = null;
    this.stopPrefixWarmup?.();
    this.stopSetupWatch?.();
    this.stopRetreat?.();
    this.stopAgentReview?.();
    this.scanners.stop();
    this.boundExits.stop();
    this.incubator.stop();
    this.pairAgents.stop();
    this.validation.stop();
    this.screenQueue.stop();
  }
  readonly startedAt = Date.now();
  readonly config = new ConfigStore();
  readonly ethScalpingOnly = this.config.get().runtimeProfile === 'eth-scalping';
  readonly db: Db;
  /** Optional isolated control-plane identities; financial rows remain in db. */
  controlAuthDb?: Db;
  readonly rest: DeltaRest;
  readonly feed: DeltaFeed;
  readonly candles: CandleStore;
  readonly candleArchive = new CandleArchive();
  readonly pool: PinePool;
  readonly registry: ScannerRegistry;
  readonly paper: PaperEngine;
  /** The incubator's shadow book: same engine, separate rows (`bt = 2`), never the live account. */
  readonly shadow: PaperEngine;
  readonly incubatorStore: IncubatorStore;
  readonly incubator: ShadowRunner;
  readonly ml: MlService;
  /** Decision 108: entry-time features for trades opened without them, costed once from the candle store. */
  readonly enricher: FeatureEnricher;
  /** Decision 321: the market as it was when each position opened, kept for both books. Observation only. */
  readonly entryState: EntryStateRecorder;
  private entryStateTimer: ReturnType<typeof setTimeout> | null = null;
  readonly scanners: ScannerEngine;
  readonly boundExits: BoundExits;
  readonly profiles: ProfileStore;
  readonly marketGate: MarketGate;
  private marketTimer: ReturnType<typeof setInterval> | null = null;
  /** Periodic execution work registered during construction and armed only from {@link start}. */
  readonly executionLoops: Array<() => ReturnType<typeof setInterval>> = [];
  private executionLoopsStarted = false;
  readonly evidenceReview: EvidenceReview<{
    synced: ReturnType<typeof incubatorSyncLive>;
    report: ReturnType<typeof incubatorEvaluate>;
    promoted: string[];
    blocked: string[];
  }>;
  private lastAdmissionAt = 0;
  private huntTimer: ReturnType<typeof setInterval> | null = null;
  readonly marks = new MarkStore();
  /** Short price history per market for the movers strip (display only). */
  readonly movers = new MoverStore();
  private moverTimer: ReturnType<typeof setInterval> | null = null;
  readonly exchangeStatus = new TradingStatus();
  /** Decision 187: every paper fill set beside the real prints on the tape. */
  tapeAudit!: TapeAudit;
  fundingJournal!: FundingJournal;
  accountAudit!: AccountAudit;
  readonly deltaConnection = new DeltaConnection(DATA_DIR);
  accountObserver!: AccountObserver;
  depthRecorder!: DepthRecorder;
  orderFlow!: OrderFlowStore;
  tradeMonitor!: MonitorRuntime;
  replayArchive!: FocusedReplay;
  executionTiming!: ExecutionTiming;
  ethSetupSnapshot?: () => EthWatchSnapshot | undefined;
  private stopSetupWatch?: () => void;
  private stopRetreat?: () => void;
  private stopAgentReview?: () => void;
  readonly advisoryFeedFactory: (() => DeltaFeed) | undefined;
  stopExecutionAudit?: () => void | Promise<void>;
  readonly risk: RiskManager;
  readonly executor: ExchangeExecutor | null = null;
  readonly ops: OpsService;
  readonly telegram: TelegramControl;
  /** Decision 174: screens on demand, one at a time, never over the nightly. */
  readonly screenQueue: ScreenQueue;
  readonly pairAgents: PairAgents;
  readonly context: ContextCollector;
  readonly runtime = new RuntimeState();
  lastError: string | null = null;
  private marketCache: { at: number; list: any[] } | null = null;
  /** Symbols actually scanned after resolving the universe (list / top N / all). */
  resolvedSymbols: string[] = [];

  readonly validation: ValidationModule;
  readonly planComparisons: PlanComparisons;
  readonly entryDepth: EntryDepthGate;
  constructor(deps: AppDeps = {}) {
    this.db = deps.db ?? new Db();
    startResearchTasks();
    const cfg = () => this.config.get();
    this.rest = deps.rest ?? new DeltaRest();
    this.feed = deps.feed ?? new DeltaFeed();
    this.subscriptions.watch(this.feed);
    // A recorded/synthetic feed must never silently start a real research socket in tests.
    this.advisoryFeedFactory =
      deps.advisoryFeedFactory ??
      (deps.feed
        ? () => {
            const f = new DeltaFeed();
            f.start = () => {};
            return f;
          }
        : undefined);
    this.registry = deps.registry ?? new ScannerRegistry();
    if (this.ethScalpingOnly && cfg().execution.mode === 'paper' && cfg().execution.allowProduction === false)
      installEthPaperSources(this.registry.all());
    this.profiles = new ProfileStore(this.db);
    this.candles = new CandleStore(this.rest, this.feed, cfg().historyBars + 50);
    this.subscriptions.watch(this.candles);
    const workers = new WorkerTracker();
    const count = Number(process.env.VNEDGE_WORKERS) || undefined;
    const capacity =
      count &&
      this.ethScalpingOnly &&
      !deps.db &&
      !deps.feed &&
      cfg().execution.mode === 'paper' &&
      !cfg().execution.allowProduction &&
      cfg().symbols.length === 1 &&
      cfg().symbols[0] === 'ETHUSD'
        ? ethBurstBudget(count)
        : undefined;
    this.pool = new PinePool(
      capacity?.size ?? count,
      undefined,
      workers.factory,
      undefined,
      capacity && {
        ...capacity,
        prepared: tryPrefix,
        programs: () =>
          this.registry.all().flatMap((s) => {
            const c = cfg().scanners[s.id];
            return c?.enabled &&
              !c.hidden &&
              s.status === 'ok' &&
              c.pairs?.some((pair) => pair.symbol === 'ETHUSD' && pair.tf === '15m') &&
              this.scanners.isActive(s)
              ? [{ scannerId: s.id, symbol: 'ETHUSD', source: s.patched, inputs: c.inputs }]
              : [];
          }),
      },
    );
    if (capacity)
      try {
        this.pool.seedEthCosts(
          this.db.all<{ scannerId: string; tf: string; ms: number }>(
            `SELECT scanner_id scannerId, tf, avg(worker_ms) ms FROM scanner_run_timing
        WHERE completed_at BETWEEN ? AND ? AND symbol='ETHUSD' AND ok=1 AND delivered_at IS NOT NULL AND worker_ms>0
        GROUP BY scanner_id,tf LIMIT 256`,
            Date.now() - 3600000,
            Date.now(),
          ),
        );
      } catch {
        /* The timing table is optional on first boot. */
      }
    this.paper = new PaperEngine(this.db, cfg);
    this.subscriptions.watch(this.paper);
    this.paper.atrFor = (symbol, tf) =>
      lastAtr(this.candles.get(symbol, tf, { closedOnly: true, limit: 60 }), 14);
    // Shadow pairs are judged in R, so the shadow book sizes against a purse no pair can exhaust
    // and has no position cap: a shadow trade is never skipped because another one holds margin.
    let shadowBase: AppConfig | null = null,
      shadowCfg: AppConfig | null = null;
    const shadowRef = () => {
      const c = cfg();
      if (c !== shadowBase) {
        shadowBase = c;
        shadowCfg = { ...c, paper: bookPaperConfig(c, 'shadow') };
      } // decision 191: one definition
      return shadowCfg!;
    };
    this.shadow = new PaperEngine(this.db, shadowRef, { book: 2 });
    this.subscriptions.watch(this.shadow);
    this.shadow.atrFor = this.paper.atrFor;
    // a scanner's own exit rules reach both books the same way (decision 38)
    // decision 113: a scanner on exit mode `script` trades its own exits; the bot's targets and trail are off for it
    // decision 159: script-exit trades add the bot's trail and floor from `scriptExitTrailFrom`; decision 160: a trade
    // already open then is protected too, its trail starting from that moment (trailStop); decision 161: both books.
    // Decision 191: resolved by the shared policy, which the screen and the backtests ask too
    const protectedExit = (id: string) => scannerExitPolicy(cfg(), id);
    this.paper.scannerExit = protectedExit;
    this.shadow.scannerExit = protectedExit;
    this.paper.sourceHashFor = this.shadow.sourceHashFor = (sid: string) => this.sourceHashFor(sid);
    this.paper.sourceCodeFor = this.shadow.sourceCodeFor = (sid) => this.registry.get(sid)?.patched;
    this.paper.adoptLegacyPolicies();
    this.shadow.adoptLegacyPolicies();
    this.paper.offerConfigFor = this.shadow.offerConfigFor = (paper) => {
      if (!paper.scalperOffer?.verification) return paper;
      let revision: string | null = null;
      try {
        revision = this.deltaConnection.observationRevision()?.revision ?? null;
      } catch {
        /* unavailable credentials cannot establish a new offer policy */
      }
      return bindScalperConnection(paper, revision);
    };
    this.paper.marketFeesFor = this.shadow.marketFeesFor = (symbol) =>
      productFees(this.rest.cachedProduct(symbol));
    // the same trend both books and the backtest use: closes of the position's own timeframe
    const trendFor = (symbol: string, tf: string, emaLen?: number) => {
      const len = emaLen ?? cfg().paper.trendExit?.emaLen ?? 20;
      const closes = this.candles.get(symbol, tf, { closedOnly: true, limit: len * 4 }).map((b) => b.close);
      return closes.length >= len ? trendSide(closes, len) : undefined;
    };
    this.paper.trendFor = trendFor;
    this.shadow.trendFor = trendFor;
    // decision 178: one market-structure tracker per market and timeframe, seeded from history on first use and fed
    // every closed bar after that; both books read the same level
    const structures = new Map<string, MarketStructureTrail>();
    const structureFor = (symbol: string, tf: string): StructureLevel | null => {
      const st = cfg().paper.structureTrail;
      if (!st?.enabled) return null;
      const key = `${symbol}|${tf}`;
      let t = structures.get(key);
      if (!t || t.length !== st.pivot || t.incrPct !== st.incrPct) {
        t = new MarketStructureTrail(st.pivot, st.incrPct);
        for (const b of this.candles.get(symbol, tf, {
          closedOnly: true,
          limit: Math.max(600, st.pivot * 10),
        }))
          t.push(b);
        structures.set(key, t);
      }
      return t.level;
    };
    this.candles.on(
      'closed',
      (e: {
        symbol: string;
        tf: string;
        bar: { time: number; open: number; high: number; low: number; close: number; volume: number };
      }) => {
        structures.get(`${e.symbol}|${e.tf}`)?.push(e.bar);
      },
    );
    this.paper.structureFor = structureFor;
    this.shadow.structureFor = structureFor;
    // decision 185: the account rests limit entries only while no exchange executor mirrors it with market orders
    this.paper.limitEntryAllowed = () => !this.executor;
    this.shadow.limitEntryAllowed = () => true;
    this.incubatorStore = new IncubatorStore(this.db);
    this.incubatorStore.policyFor = (cell) => this.paper.policyForCell(cell);
    this.incubatorStore.evidenceConfig = cfg;
    this.ml = new MlService(this.db, () =>
      Object.fromEntries(this.registry.all().map((s) => [s.id, s.name])),
    );
    this.ml.excluded = () => this.scanners.health.quarantined();
    this.enricher = new FeatureEnricher(this.db, this.candles);
    this.scanners = new ScannerEngine({
      registry: this.registry,
      cfgRef: cfg,
      candles: this.candles,
      pool: this.pool,
      paper: this.paper,
      db: this.db,
      rest: this.rest,
      symbolsRef: () => this.resolvedSymbols,
      ml: this.ethScalpingOnly ? undefined : this.ml,
      cfgStore: this.config,
    });
    this.scanners.executorAttached = () => Boolean(this.executor);
    this.scanners.copyRecoveryRefusal = (cell) =>
      copyRecoveryRefusal(this.incubatorStore, cfg().incubator.mirror, cell);
    this.resolvedSymbols = cfg().symbols;
    this.planComparisons = new PlanComparisons(this.db, cfg, this.shadow, (id) => this.sourceHashFor(id));
    this.incubator = new ShadowRunner({
      timelyResearch: () => timelyTrackerKeys(listTrackers(this.db)),
      compare: (input) => this.planComparisons.observe(input),
      compareScan: (input) => this.planComparisons.observeScan(input),
      compareSourceScan: (input) => this.planComparisons.observeSourceScan(input),
      store: this.incubatorStore,
      cfgRef: cfg,
      candles: this.candles,
      pool: this.pool,
      registry: this.registry,
      paper: this.shadow,
      marketInfo: (s) => this.scanners.marketInfo(s),
      ml: this.ethScalpingOnly ? undefined : this.ml,
      marketVerdict: (s) => {
        const v = this.marketGate?.verdict(s);
        return v ? { allowed: v.allowed, reasons: v.reasons } : null;
      },
      accountTargets: (id, symbol, tf, side) => ({
        targetPositionId:
          this.paper
            .openPositions()
            .find(
              (p) => p.scannerId === id && p.symbol === symbol && p.tf === tf && (!side || side === p.side),
            )?.id ?? null,
        targetPendingIds: this.paper
          .pendingEntries()
          .filter(
            (p) => p.scannerId === id && p.symbol === symbol && p.tf === tf && (!side || side === p.side),
          )
          .map((p) => p.id),
      }),
      mirror: (s, symbol, tf, ev, bars, market, exitMode, lastBar, targets) =>
        this.scanners.ingestEvent(s, symbol, tf, ev, bars, market, exitMode, lastBar, targets),
      subscribe: (symbols) => {
        this.feed.subscribe('v2/ticker', symbols);
        subscribeRealtime(this);
      },
      accountHolds: (scannerId, symbol, tf) =>
        this.paper
          .openPositions()
          .some((p) => p.scannerId === scannerId && p.symbol === symbol && p.tf === tf),
      accountFocus: () => {
        const open = this.paper.openPositions();
        const c = cfg();
        const cap = Math.min(c.paper.maxOpenPositions || Infinity, c.risk?.maxPositionsTotal || Infinity);
        return { held: new Set(open.map((p) => p.symbol)), full: open.length >= cap };
      },
    });
    this.boundExits = new BoundExits({
      db: this.db,
      books: [this.paper, this.shadow],
      cfg,
      registry: this.registry,
      quarantined: (id) => this.scanners.health.isQuarantined(id),
      candles: this.candles,
      pool: this.pool,
      marketInfo: (s) => this.scanners.marketInfo(s),
    });
    this.candles.on('closed', (e: { symbol: string; tf: string }) => {
      void this.boundExits.run(e.symbol, e.tf).catch((err) => log.error(String(err)));
    });
    // 1m candles drive paper fills for every open position
    // `historical` marks bars that a resync or gap fill pulled from REST: they describe the past,
    // so they must not fill new entries or move the live mark (audit: current-time fills from old candles)
    const onMinute = (e: { symbol: string; tf: string; bar: any; historical?: boolean }) => {
      if (e.tf !== '1m') return;
      for (const [book, engine] of [
        [0, this.paper],
        [2, this.shadow],
      ] as const) {
        const at = Date.now(),
          historical = e.historical === true;
        // Retain the actual partial/closed observation and its arrival. Final OHLC
        // cannot reconstruct when a maker fill or candle fallback became possible.
        this.replayArchive?.record(
          e.symbol,
          'paper_bar',
          { book, bar: e.bar, historical },
          at,
          'paper-input',
        );
        engine.onBar(e.symbol, e.bar, at, { historical });
      }
    };
    this.candles.on('bar', onMinute);
    this.candles.on('closed', onMinute);
    this.paper.reclaimHistory = (symbol, from, to) =>
      this.candles.scanReadiness(symbol, '1m')
        ? null
        : this.candles.get(symbol, '1m', { from, to, closedOnly: true });
    this.candles.on(
      'closed',
      (e: { symbol: string; tf: string; bar: import('./data/candleStore.ts').Bar; historical?: boolean }) => {
        if (e.tf === '1m') {
          const at = Date.now(),
            historical = e.historical === true;
          this.replayArchive?.record(
            e.symbol,
            'paper_closed_minute',
            { book: 0, bar: e.bar, historical },
            at,
            'paper-input',
          );
          this.paper.onClosedMinute(e.symbol, e.bar, at, historical);
        }
      },
    );
    this.feed.on('ticker', (t: WsTicker) => {
      const receivedAt = t.receivedAt ?? Date.now();
      this.replayArchive?.record(t.symbol, 'ticker', t, receivedAt, 'execution-feed');
      const reason = priceTimeRefusal(t.timeMs, receivedAt);
      if (reason) {
        this.replayArchive?.record(
          t.symbol,
          'ticker_rejected',
          { reason, eventAt: t.timeMs },
          receivedAt,
          'execution-feed',
        );
        return;
      }
      this.paper.setMark(t.symbol, t.price);
      this.shadow.setMark(t.symbol, t.price);
      this.marks.onWsTicker(t);
    });
    this.feed.on('status', async (s: { connected: boolean }) => {
      if (s.connected) await this.candles.resyncAll();
    });
    this.marketGate = new MarketGate({
      db: this.db,
      candles: this.candles,
      markets: () => this.markets(),
      cfgRef: cfg,
      feesFor: (symbol) => withProductFees(cfg().paper, this.paper.marketFeesFor?.(symbol), symbol),
      book: async (symbol) => {
        const cv = (await this.markets()).find((m) => m.symbol === symbol)?.contractValue || 1;
        const ob = await this.rest.orderbook(symbol, 25);
        const side = (l: Array<{ price: string; size: string | number }>) =>
          (l ?? []).map((x) => [Number(x.price), Number(x.size) * cv] as [number, number]);
        return { bids: side(ob.buy), asks: side(ob.sell) };
      },
    });
    this.entryDepth = new EntryDepthGate({
      cfg,
      book: async (symbol) => await this.rest.orderbook(symbol, 25),
      save: (state) => this.db.kvSet('risk.entryDepth', state),
      quote: (q) => {
        if (cfg().execution.mode === 'paper')
          this.marks.setQuotes(q.symbol, q.bid, q.ask, q.receivedAt, q.exchangeAt, 'rest_depth', {
            bidSize: q.bidSize,
            askSize: q.askSize,
            bookAt: q.exchangeAt,
          });
      },
    });
    wireEntryDepth(this.paper, this.shadow, this.entryDepth);
    for (const book of [this.paper, this.shadow])
      book.alignmentBars = (symbol, tf) => this.candles.get(symbol, tf, { closedOnly: true });
    this.risk = new RiskManager({
      db: this.db,
      paper: this.paper,
      candles: this.candles,
      cfgRef: cfg,
      marketGate: this.marketGate,
    });
    this.paper.risk = this.risk;
    this.executor = createExecutor(this.paper, cfg);
    this.paper.on('trade', () => {
      this.readinessGeneration++;
      this.productionReadiness.invalidate();
      void this.refreshProductionReadiness();
    });
    if (this.executor)
      this.executor.admission = (p) =>
        this.ops.alerts.configured
          ? this.productionReadiness.check(
              cfg(),
              this.readinessSources(),
              p.policy,
              this.paper.policyForCell(p),
            )
          : 'production alert channel unavailable';
    this.tapeAudit = new TapeAudit(
      this.db,
      [
        { engine: this.paper, book: 0 },
        { engine: this.shadow, book: 2 },
      ],
      (symbol, at) =>
        this.config.get().execution.mode === 'paper'
          ? (this.tradeMonitor?.depth.recorder.bookAt(symbol, at, 1000) ??
            this.depthRecorder?.bookAt(symbol, at, 1000) ??
            null)
          : null,
    );
    wireRealtime(this);
    // flow intelligence from public data, once an hour (decision 101)
    this.context = new ContextCollector({
      db: this.db,
      rest: this.rest,
      symbols: () => [...new Set([...this.resolvedSymbols, ...this.incubator.symbols()])],
    });
    this.entryState = new EntryStateRecorder({
      db: this.db,
      enricher: this.enricher,
      candles: this.candles,
      context: () => this.context.latest().global,
    });
    if (!this.ethScalpingOnly) attachEntryState([this.paper, this.shadow], this.entryState);
    this.ops = new OpsService({
      quiesce: () => this.quiesce(),
      cfg,
      onConfigChange: (l) => this.config.onChange(l),
      db: this.db,
      dataDir: DATA_DIR,
      feed: this.feed,
      pool: this.pool,
      paper: this.paper,
      marks: this.marks,
      candles: this.candles,
      scanners: this.scanners,
      workers,
      transport: deps.alertTransport,
      peakEquity: () => this.risk.peakEquity(),
      telegramTarget: () =>
        this.telegram ? this.telegram.deliveryTarget() : telegramFromEnv(cfg().alerts.telegram),
    });
    this.telegram = new TelegramControl({
      db: this.db,
      dataDir: DATA_DIR,
      actions: telegramActions(this),
      alerts: () => this.ops.alerts,
      manageDelivery: !deps.alertTransport,
      fallbackTarget: () => telegramFromEnv(cfg().alerts.telegram),
      ownerActive: (id) => {
        try {
          return !!(this.controlAuthDb ?? this.db).get(
            "SELECT 1 FROM users WHERE id=? AND role='admin' AND disabled=0",
            id,
          );
        } catch {
          return false;
        }
      },
    });
    this.screenQueue = new ScreenQueue({
      db: this.db,
      diagDir: path.join(DATA_DIR, 'diag'),
      serverDir: path.join(ROOT_DIR, 'server'),
      nightlyRunning: () => {
        // A hand screen in a user scope can outlive a trading-service restart too.
        return [
          ['incubator.lastStart', 'incubator.lastRun'],
          ['incubator.lastHandStart', 'incubator.lastHandRun'],
        ].some(([start, end]) => {
          const s = this.db.kvGet<{ at: number; pid?: number }>(start),
            r = this.db.kvGet<{ at: number }>(end);
          if (!s || (r && r.at >= s.at)) return false;
          if (!s.pid) return Date.now() - s.at < 7 * 3600_000;
          try {
            process.kill(s.pid, 0);
            return true;
          } catch {
            return false;
          }
        });
      },
      notify: (text) => {
        void this.ops.alerts.notify(text);
      },
    });
    this.pairAgents = new PairAgents({
      db: this.db,
      cfg,
      store: this.incubatorStore,
      queue: this.screenQueue,
      scanners: () => {
        const list = this.registry
          .all()
          .filter(
            (s) =>
              s.status === 'ok' &&
              cfg().scanners[s.id]?.enabled &&
              !cfg().scanners[s.id]?.hidden &&
              !this.scanners.health.isQuarantined(s.id),
          );
        const aliases = aliasMap(duplicateGroups(list, cfg()));
        // The historical screener has candles, not historical tape. Never screen a footprint source on invented data.
        return list.filter((s) => !aliases.has(s.id) && !/\brequest\.footprint\s*\(/.test(s.patched));
      },
      markets: async () => {
        const [markets, products] = await Promise.all([this.markets(), this.rest.products()]);
        return markets
          .filter((m) => products.has(m.symbol))
          .map((m) => ({ ...m, description: products.get(m.symbol)?.description ?? m.description }));
      },
      verdict: (s, at) => this.marketGate.verdict(s, at),
      pressure: () => this.pool.stats.queuedLive > 0 || this.pool.stats.queued > this.pool.size * 2,
      evaluate: () => this.incubatorEvaluate('pair agents'),
    });
    this.evidenceReview = new EvidenceReview({
      settings: () => {
        const c = cfg();
        return {
          enabled: c.incubator.enabled,
          paper: c.execution.mode === 'paper',
          auto: !!c.incubator.promote.auto,
          minutes: c.incubator.promote.reviewMinutes,
        };
      },
      now: Date.now,
      screenAt: () => this.db.kvGet<{ at: number }>('incubator.lastRun')?.at ?? 0,
      load: () =>
        this.db.kvGet('incubator.reviewState') ?? {
          successAt: this.db.kvGet<{ at: number }>('incubator.lastHunt')?.at ?? 0,
          screenAt: this.db.kvGet<number>('incubator.huntSeenAt') ?? 0,
        },
      save: (state) => this.db.kvSet('incubator.reviewState', state),
      evaluate: (actor) => this.performIncubatorEvaluate(actor),
    });
    this.paper.on('trade', () => this.evidenceReview.noteEvidence());
    this.shadow.on('trade', () => this.evidenceReview.noteEvidence());
    this.validation = createValidation(this);
    this.subscriptions.seal();
  }

  /** Resolve the configured universe to concrete Delta symbols. */
  async resolveUniverse(): Promise<string[]> {
    const cfg = this.config.get();
    const u = cfg.universe ?? { mode: 'list', top: 20, exclude: [] };
    let out: string[];
    if (u.mode === 'list') out = cfg.symbols;
    else {
      try {
        const markets = await this.markets(); // sorted by 24h turnover desc
        const ex = new Set((u.exclude ?? []).map((s) => s.toUpperCase()));
        const live = markets
          .filter((m: any) => m.markPrice > 0 && !ex.has(String(m.symbol).toUpperCase()))
          .map((m: any) => String(m.symbol));
        out = u.mode === 'all' ? live : live.slice(0, u.top);
      } catch (e: any) {
        log.warn(`universe resolve failed (${e?.message ?? e}); falling back to symbol list`);
        out = cfg.symbols;
      }
    }
    if (!out.length) out = cfg.symbols;
    const runnable = this.registry.all().filter((s) => this.scanners.isActive(s)).length;
    const runs = runnable * out.length * cfg.timeframes.length;
    if (runs > 2000)
      log.warn(
        `universe ${u.mode}: ${out.length} symbols × ${runnable} scanners × ${cfg.timeframes.length} tf = ${runs} script runs per bar close — expect several minutes per cycle with ${this.pool.size} workers`,
      );
    this.resolvedSymbols = out;
    return out;
  }

  startExecutionLoops(): void {
    if (this.db.readOnly) throw Error('reporting process cannot start execution loops');
    if (this.executionLoopsStarted) return;
    // Hydrate the persisted journals before feeds/timers can deliver a close.
    // Subsequent closes update one cached row; a cold shadow journal otherwise
    // makes its first live close deserialize the entire history in the hot path.
    this.paper.closedPositions();
    this.shadow.closedPositions();
    this.executionLoopsStarted = true;
    if (this.ethScalpingOnly) {
      try {
        this.stopAgentReview = startAgentReview(this, DATA_DIR);
      } catch {
        log.warn('ETH agent review unavailable');
      }
      try {
        this.stopRetreat = startEthRetreat(this);
      } catch {
        log.warn('ETH retreat observation unavailable');
      }
      try {
        this.stopSetupWatch = startEthSetupWatch(this);
      } catch {
        log.warn('ETH setup monitor unavailable');
      }
    }
    for (const start of this.executionLoops) start();
    if (!this.ethScalpingOnly) this.tradeMonitor?.start();
  }

  async start(): Promise<void> {
    if (this.db.readOnly) throw Error('reporting process cannot start execution');
    if (this.executor?.transport.host === 'production' && !this.executor.transport.dryRun) {
      await this.refreshProductionReadiness();
      this.productionReadinessTimer = setInterval(() => void this.refreshProductionReadiness(), 30_000);
      this.productionReadinessTimer.unref();
    }
    if (this.ethScalpingOnly)
      for (const book of [this.paper, this.shadow])
        for (const order of book.pendingEntries())
          if (book.book !== 0 || !isEthScalpCell(order))
            book.cancelPending(order.id, 'ETH scalping cutover retired this entry');
    this.startExecutionLoops();
    this.tapeAudit.start();
    if (!this.ethScalpingOnly) {
      this.context.start();
      this.accountObserver.start();
    }
    this.feed.start();
    // positions of removed scanners keep running to their levels (the engine manages exits regardless of scanner state)
    await this.resolveUniverse();
    this.candleArchive.start(path.join(DATA_DIR, 'candle-archive.db'), this.candles, () => {
      const p = this.pool.stats;
      return p.queuedLive > 0 || p.busy > 0;
    });
    this.feed.subscribe('v2/ticker', this.resolvedSymbols);
    // decision 184: a position outlives its pair (a demoted cell, a retired shadow pair, a narrowed universe); after a
    // restart its symbol may be in no tracked set, and without 1m bars its stop, trail and targets are never evaluated
    const held = [
      ...new Set(
        [
          ...this.paper.openPositions(),
          ...this.shadow.openPositions(),
          ...this.paper.pendingEntries().filter((p) => p.reclaim),
        ].map((p) => p.symbol),
      ),
    ];
    // The first subscriber owns the REST backfill. A later scanner subscription
    // can increase retention but cannot restore the missing indicator history.
    for (const s of held) {
      const bars =
        this.ethScalpingOnly && s === 'ETHUSD' ? Math.max(300, this.config.get().historyBars) : 300;
      if (!this.candles.has(s, '1m')) await this.candles.track(s, '1m', bars);
    }
    if (held.length) this.feed.subscribe('v2/ticker', held);
    subscribeRealtime(this);
    if (this.executor) await this.executor.start();
    // markets today: judged now and every refreshMinutes, over the fleet's and the incubator's markets
    // decision 157: a market the gate allows again lets its waiting candidates in at once, not at the next night's hunt
    const refreshMarkets = () => {
      const own = [...new Set([...this.resolvedSymbols, ...this.incubator.symbols()])];
      const listed = this.ethScalpingOnly
        ? Promise.resolve(this.resolvedSymbols)
        : this.marketGate.universe(own);
      return listed
        .then((list) => this.marketGate.refresh(list, undefined, own))
        .then(() => (this.ethScalpingOnly ? undefined : this.incubatorAdmit('market gate')))
        .catch((e) => log.warn(`markets today failed: ${e?.message ?? e}`));
    };
    // once the candle store has warmed up (the ATR test needs bars), then hourly
    setTimeout(refreshMarkets, 3 * 60_000).unref?.();
    void refreshMarkets();
    this.marketTimer = setInterval(
      refreshMarkets,
      Math.max(1, this.config.get().risk.marketGate?.refreshMinutes ?? 60) * 60_000,
    );
    this.marketTimer.unref?.();
    // The dedicated ETH profile deliberately skips the Telegram command loop.
    // Bind delivery only after the isolated authentication database is attached.
    if (this.ethScalpingOnly) {
      this.telegram.refreshDelivery();
      const file = process.env.VNEDGE_ETH_ALERT_HANDOVER;
      if (
        file &&
        this.config.get().execution.mode === 'paper' &&
        !this.config.get().execution.allowProduction
      ) {
        if (adoptRelayHistory(this.ops.alerts, file)) log.info('Restored ETH Paper relay reminder limits');
        else log.warn('ETH Paper relay history unavailable or expired');
      }
    }
    this.ops.start();
    if (!this.ethScalpingOnly) {
      // positions already open at a restart have no record yet: take it from the bars closed at their entry, once the series are loaded
      this.entryStateTimer = setTimeout(() => {
        for (const engine of [this.paper, this.shadow])
          for (const p of engine.openPositions()) this.entryState.record(engine.book, p);
      }, 5 * 60_000).unref?.();
      // the movers strip needs a reading each minute whether or not a dashboard is open, so a pump is on the strip from its first minutes
      this.moverTimer = setInterval(() => {
        this.markets().catch((e) => log.warn(`movers sample failed: ${e?.message ?? e}`));
      }, 60_000);
      this.moverTimer.unref?.();
      // Closed trades and the clock drive evidence reviews independently of screening.
      // Reviews share one operation with manual and pair-agent calls; failed screens stay retryable.
      this.lastAdmissionAt = Date.now();
      this.huntTimer = setInterval(() => {
        void this.evidenceReview
          .tick()
          .then(async (reviewed) => {
            if (reviewed) this.lastAdmissionAt = Date.now();
            else if (
              !this.evidenceReview.view().running &&
              Date.now() - this.lastAdmissionAt >= 10 * 60_000
            ) {
              this.lastAdmissionAt = Date.now();
              await this.incubatorAdmit('timer');
            }
          })
          .catch((e) => log.warn(`evidence review failed: ${e?.message ?? e}`));
      }, 60_000);
      this.huntTimer.unref?.();
      this.telegram.start();
      this.screenQueue.start();
      this.pairAgents.start();
    }
    // don't block the API on warm-up
    // A failed scanner startup is fatal; the entry point's supervisor owns process failures.
    void this.scanners.start();
    if (this.ethScalpingOnly) {
      if (!this.quiesced) this.stopPrefixWarmup = startPrefixWarmup(this);
      this.incubator.start(); // Held legacy positions retain their scanner exits.
      return;
    }
    // the incubator's live rows follow the config from the first second (decision 83): a fleet edited on disk and restarted used to
    // keep its new cells in the shadow stage until the next hunt
    {
      const synced = incubatorSyncLive(this.incubatorStore, this.config.get());
      if (synced.added || synced.removed)
        log.info(`incubator live rows synced to the config: +${synced.added} −${synced.removed}`);
    }
    const restorationConfig = this.config.get();
    this.restoringEvidence = restoreCooperatively(
      this.incubatorStore,
      Date.now(),
      () => !this.quiesced && this.config.get() === restorationConfig,
    );
    await this.restoringEvidence;
    if (!this.quiesced) this.incubator.start();
  }

  /**
   * The executor and its transport are built once (review finding 2): a change to the execution
   * mode, host opt-in or bracket setting while running would change the label and not the wires.
   * The change is refused with the reason; a restart applies it.
   */
  assertExecutionUnchanged(next: Partial<AppConfig['execution']> | undefined): void {
    if (!next) return;
    const cur = this.config.get().execution;
    const running = this.executor
      ? { mode: this.executor.mode, allowProduction: cur.allowProduction, bracket: cur.bracket }
      : { mode: 'paper', allowProduction: cur.allowProduction, bracket: cur.bracket };
    const changes: string[] = [];
    if (next.mode !== undefined && next.mode !== running.mode)
      changes.push(`mode ${running.mode} → ${next.mode}`);
    if (next.allowProduction !== undefined && next.allowProduction !== running.allowProduction)
      changes.push(`allowProduction ${running.allowProduction} → ${next.allowProduction}`);
    if (next.bracket !== undefined && next.bracket !== running.bracket)
      changes.push(`bracket ${running.bracket} → ${next.bracket}`);
    if (changes.length)
      throw new Error(
        `execution settings cannot change while running (${changes.join(', ')}): restart the service to apply them`,
      );
  }

  /**
   * Flatten the exchange account in order: no new entries, let queued execution work settle, cancel
   * everything and close every exchange position, then reconcile (review finding 3).
   */
  async flattenExchange(actor: string) {
    if (!this.executor) throw new Error('execution.mode is paper: no exchange account attached');
    this.risk.kill(`flatten by ${actor}`, false);
    await this.executor.flush();
    const result = await this.executor.closeAll({ confirm: true });
    await this.executor.flush();
    const reconcile = await this.executor.reconcile();
    log.error(
      `FLATTEN by ${actor}: ${result.submitted.length} close order attempt(s), ${result.cancelled.length} product(s) cancelled; reconcile ${reconcile.ok ? 'in step' : `${reconcile.drift.length} drift(s)`}; entries stay paused until resumed`,
    );
    return { ...result, reconcile };
  }

  async onConfigChanged(): Promise<void> {
    const cfg = this.config.get();
    this.candles.setMaxBars(cfg.historyBars + 50);
    await this.resolveUniverse();
    this.feed.subscribe('v2/ticker', this.resolvedSymbols);
    await this.scanners.refresh();
    // Config saves can add research plans without changing account scanners.
    // Join the shadow schedule now, while the existing fresh-close budget still
    // permits recovery, and subscribe their entry-price streams in this refresh.
    await this.incubator.sync();
    subscribeRealtime(this);
    if (cfg.risk.marketGate?.enabled && this.marketGate.needsRefresh()) {
      const own = [...new Set([...this.resolvedSymbols, ...this.incubator.symbols()])];
      const symbols = this.ethScalpingOnly ? this.resolvedSymbols : await this.marketGate.universe(own);
      await this.marketGate.refresh(symbols, undefined, own);
    }
  }

  health() {
    const cfg = this.config.get();
    const configFile = this.config.status();
    const all = this.registry.all();
    return {
      status: this.runtime.state !== 'running' ? this.runtime.state : configFile.valid ? 'ok' : 'degraded',
      runtime: { state: this.runtime.state, reason: this.runtime.reason },
      configFile,
      uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
      mode: cfg.execution.mode,
      now: Date.now(),
      exchangeStatus: this.exchangeStatus.snapshot(),
      feed: {
        endpoint: this.feed.endpoint,
        connected: this.feed.connected,
        lastTickAt: this.feed.lastTickAt,
        subscriptions: this.feed.subscriptions,
      },
      candles: this.candles.tracked(),
      candleArchive: this.candleArchive.status,
      scanners: {
        total: all.length,
        runnable: all.filter((s) => s.status === 'ok').length,
        enabled: all.filter((s) => this.scanners.isActive(s)).length,
      },
      universe: {
        mode: cfg.universe?.mode ?? 'list',
        symbols: this.resolvedSymbols.length,
        list: this.resolvedSymbols.slice(0, 50),
      },
      signalRecovery: this.scanners.inbox.status(),
      worker: this.pool.stats,
      lastError: this.lastError,
      attention: this.attention(),
      ...this.ops.status(),
    };
  }

  /**
   * Every gate between a setup and real money, with its live state (the Gate Center, decision 99).
   * Nothing here is computed anew: each row reads the state its owner already keeps, so the page
   * can never disagree with the gate that acts. `blocking` stops entries now, `armed` is a rule
   * that would stop one, `open` lets them through, `off` is disabled, `attention` needs the operator.
   */
  gates() {
    type Gate = {
      key: string;
      group: string;
      name: string;
      state: 'open' | 'armed' | 'blocking' | 'off' | 'attention';
      value: string;
      rule: string;
      next: string;
      href?: string;
    };
    const cfg = this.config.get();
    const now = Date.now();
    const r = this.risk.state();
    const rc = cfg.risk;
    const g: Gate[] = [];
    const pct = (v: number, d = 1) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(d)}%`;
    // --- the account's own limits ---
    g.push({
      key: 'kill',
      group: 'Account',
      name: 'Kill switch',
      state: r.halted ? 'blocking' : 'armed',
      value: r.halted ? (r.haltReason ?? 'halted') : 'not tripped',
      rule: 'No new entries while halted; open positions keep their exits',
      next: r.halted
        ? 'Resume on the Overview once the cause is understood'
        : 'Pause entries on the Overview to halt by hand',
      href: '/',
    });
    g.push({
      key: 'day',
      group: 'Account',
      name: 'Daily loss limit',
      state: r.day.tripped ? 'blocking' : rc.maxDailyLossPct > 0 ? 'armed' : 'off',
      value: `${pct(r.day.pnlPct)} today of −${rc.maxDailyLossPct}%`,
      rule: 'Trips the kill switch for the day',
      next: r.day.tripped ? 'Resets at 00:00 UTC, or Resume' : 'Settings → risk → max daily loss',
      href: '/settings',
    });
    g.push({
      key: 'week',
      group: 'Account',
      name: 'Weekly loss limit',
      state: r.week.tripped ? 'blocking' : rc.maxWeeklyLossPct > 0 ? 'armed' : 'off',
      value: `${pct(r.week.pnlPct)} this week of −${rc.maxWeeklyLossPct}%`,
      rule: 'Trips the kill switch for the week',
      next: 'Settings → risk → max weekly loss',
      href: '/settings',
    });
    g.push({
      key: 'dd',
      group: 'Account',
      name: 'Drawdown scaling',
      state: r.leverageMult < 1 ? 'blocking' : rc.ddScale?.length ? 'armed' : 'off',
      value: `−${r.drawdownPct.toFixed(1)}% from the peak · risk ×${r.leverageMult.toFixed(2)}`,
      rule: 'Risk per trade and leverage shrink with the drawdown',
      next:
        r.leverageMult < 1
          ? 'Recovers as equity climbs back toward the peak'
          : 'Settings → risk → drawdown scale',
      href: '/settings',
    });
    g.push({
      key: 'positions',
      group: 'Account',
      name: 'Position caps',
      state:
        r.positions.max != null && r.positions.open + r.positions.pending >= r.positions.max
          ? 'blocking'
          : 'armed',
      value: `${r.positions.open} open, ${r.positions.pending} pending of ${r.positions.max ?? '∞'} · ${r.positions.maxPerSymbol ?? '∞'} per market · ${r.positions.maxPerScanner ?? '∞'} per scanner`,
      rule: 'Total, per market and per scanner',
      next: 'Settings → risk → positions',
      href: '/settings',
    });
    g.push({
      key: 'exposure',
      group: 'Account',
      name: 'BTC-beta exposure',
      state:
        r.exposure.limitPct > 0
          ? ((r.exposure as any).pct ?? 0) >= r.exposure.limitPct
            ? 'blocking'
            : 'armed'
          : 'off',
      value: `${((r.exposure as any).pct ?? 0).toFixed(1)}% of ${r.exposure.limitPct}% on ${r.exposure.tf}`,
      rule: 'Correlated exposure to BTC is capped',
      next: 'Settings → risk → max beta exposure',
      href: '/settings',
    });
    const cooling = Object.values(r.scanners).filter((s: any) => s.inCooldown).length;
    g.push({
      key: 'cooldown',
      group: 'Account',
      name: 'Loss cooldown',
      state: cooling ? 'blocking' : rc.cooldownAfterLosses > 0 ? 'armed' : 'off',
      value: cooling
        ? `${cooling} scanner${cooling > 1 ? 's' : ''} cooling down`
        : `after ${rc.cooldownAfterLosses} losses in a row, ${rc.cooldownMinutes} min`,
      rule: 'A scanner that loses N in a row sits out',
      next: 'Settings → risk → cooldown',
      href: '/settings',
    });
    g.push({
      key: 'reentry',
      group: 'Account',
      name: 'Re-entry and burst',
      state: (rc.reentryCooldownMinutes ?? 0) > 0 || (rc.burstWindowSec ?? 0) > 0 ? 'armed' : 'off',
      value: `${rc.reentryCooldownMinutes ?? 0} min after a stop on the same market · one entry per side per ${rc.burstWindowSec ?? 0}s`,
      rule: 'No immediate re-entry after a stop, no bursts of the same side',
      next: 'Settings → risk',
      href: '/settings',
    });
    // --- the market ---
    const mt = this.db.kvGet<{
      at: number;
      enabled: boolean;
      markets: Array<{ symbol: string; allowed: boolean; tracked: boolean }>;
    }>('risk.marketsToday');
    const tracked = (mt?.markets ?? []).filter((m) => m.tracked !== false),
      allowed = tracked.filter((m) => this.marketGate.verdict(m.symbol, now)?.allowed);
    const stale = mt ? now - mt.at > 2 * 3600_000 : true;
    g.push({
      key: 'market',
      group: 'Market',
      name: 'Markets today',
      state: !rc.marketGate?.enabled ? 'off' : stale ? 'attention' : allowed.length ? 'armed' : 'blocking',
      value: mt
        ? `${allowed.length} of ${tracked.length} scanned markets allowed${stale ? ' · judgement stale' : ''}`
        : 'no judgement yet',
      rule: `Book under ${rc.marketGate?.maxBookCostPct ?? '?'}% round trip, turnover over $${((rc.marketGate?.minTurnoverUsd ?? 0) / 1e6).toFixed(2)}M, scanner-specific ATR and entry-cost checks`,
      next: stale ? 'Re-judge on the Overview' : 'The Overview lists every market and its reason',
      href: '/',
    });
    g.push({
      key: 'entry-depth',
      group: 'Trade',
      name: 'Fresh depth at actual size',
      state: this.entryDepth.enabled() ? 'armed' : 'off',
      value: `${this.entryDepth.counts.checks} checks · ${this.entryDepth.counts.blocked} blocked · ${cfg.paper.quoteMaxAgeMs / 1000}s max age`,
      rule: 'Account quantity and deployable shadow-equivalent quantity checked before entry and pending fills; stale or unavailable depth refuses entry',
      next: 'Signals shows depth-read counters and entry decisions',
      href: '/signals',
    });
    g.push({
      key: 'regime',
      group: 'Market',
      name: 'Regime',
      state: rc.regime?.enabled ? 'armed' : 'off',
      value: `ATR default ≥ ${rc.regime?.minAtrPct ?? 0}% · ${Object.keys(rc.regime?.minAtrPctByScanner ?? {}).length} scanner overrides${(rc.regime as any)?.minEr ? ` · efficiency ≥ ${(rc.regime as any).minEr}` : ''}${rc.regime?.noWeekend ? ' · no weekend entries' : ''}`,
      rule: 'No entries in dead or choppy markets',
      next: 'Settings → risk → regime',
      href: '/settings',
    });
    // --- the trade ---
    const ratio = cfg.paper.minRiskFeeRatio ?? 0;
    g.push({
      key: 'cost',
      group: 'Trade',
      name: 'Stop versus round-trip cost',
      state: ratio >= 6 ? 'armed' : ratio > 0 ? 'attention' : 'off',
      value: `stop ≥ ${ratio}× fees plus ${this.entryDepth.enabled() ? 'actual-size depth cost' : 'the live spread'}`,
      rule: 'A stop that cannot pay the round trip is refused before it loses (decision 96)',
      next:
        ratio < 6
          ? 'Settings → Paper account → minimum stop over round-trip fee: 6 (measured in decision 96)'
          : 'As measured',
      href: '/settings',
    });
    g.push({
      key: 'liq',
      group: 'Trade',
      name: 'Liquidation headroom',
      state: cfg.paper.liquidation ? 'armed' : 'off',
      value: `leverage capped so the stop sits inside liquidation by 25% of the stop, on each market's maintenance margin`,
      rule: 'The stop must trade before the exchange liquidates (decision 94)',
      next: 'Automatic per market',
      href: '/trades',
    });
    g.push({
      key: 'size',
      group: 'Trade',
      name: 'Risk per trade and size caps',
      state: 'armed',
      value: sizingDescription(cfg.paper),
      rule: 'Contract size follows the active sizing mode, then available margin, liquidation headroom and modeled stop-risk caps. Actual gap losses can exceed the model.',
      next: 'Settings → Paper account',
      href: '/settings',
    });
    // --- the pipeline ---
    const inc = cfg.incubator;
    const shadowN = this.incubatorStore.counts?.()?.shadow ?? null;
    const st = cfg.paper.structureTrail;
    g.push({
      key: 'structureTrail',
      group: 'Trade',
      name: 'Market-structure stop',
      state: st?.enabled ? 'open' : 'off',
      value: st?.enabled
        ? `on for the ${st.books.join(' and ')} book${st.books.length === 1 ? '' : 's'}: after a change of character on the trade's timeframe the stop sits under the broken leg's low and follows the close (pivot ${st.pivot}, increment ${st.incrPct}%), over the trail`
        : 'off: the trail and floor alone',
      rule: "Decision 178. Measured on the trail study's grid at +0.065 → +0.102R a trade, 14 of 15 scanners, every timeframe, by cutting losers before the trail arms. A forward test on the shadow book first; the account takes it on a shadow record with t > 1.",
      next:
        st?.enabled && !st.books.includes('account')
          ? "after two weeks of shadow record, compare the shadow book's exits with the account's on the same signals"
          : st?.enabled
            ? "measure the account's exits against the record"
            : 'switch on for the shadow book to start the forward test',
      href: '/incubator',
    });
    g.push({
      key: 'mirror',
      group: 'Pipeline',
      name: 'Shadow mirror',
      state: inc.mirror?.enabled ? 'open' : 'off',
      value: inc.mirror?.enabled
        ? `on: the account copies a shadow pair once it has ${inc.mirror.minTrades ?? 0} shadow closes with a net R above ${inc.mirror.minNetR ?? 0}${inc.mirror.minTurnoverUsd ? ` on a market over $${(inc.mirror.minTurnoverUsd / 1e6).toFixed(1)}M a day` : ''}, under its own gates and caps`
        : 'off: only promoted cells trade the account',
      rule: 'Decision 116. With the mirror on, the shadow book is the fleet; the risk manager, the efficiency gate, the cost rule, the market gate and the position caps still decide every entry.',
      next: inc.mirror?.enabled
        ? 'switch off in Settings → Incubator to go back to promoted cells only'
        : "switch on in Settings → Incubator to let the account take the shadow book's signals",
      href: '/incubator',
    });
    const pilot = inc.mirror?.pilot;
    const pilotSaved = this.db.kvGet<{ day: number; entries: number }>('incubator.copyPilot');
    const pilotEntries = pilotSaved?.day === Math.floor(now / 86400_000) ? pilotSaved.entries : 0;
    const pilotOpen = [...this.paper.openPositions(), ...this.paper.pendingEntries()].filter(
      (p) => p.features?.copy_pilot === 1,
    ).length;
    if (pilot)
      g.push({
        key: 'copy-pilot',
        group: 'Pipeline',
        name: 'Paper copy pilot',
        state: !inc.mirror?.enabled
          ? 'off'
          : pilotLimitReached(pilotEntries, pilot.maxDailyEntries) ||
              pilotLimitReached(pilotOpen, pilot.maxOpenPositions)
            ? 'blocking'
            : 'armed',
        value: `${Math.round(pilot.sizeScale * 100)}% normal size · ${pilotEntries}${pilot.maxDailyEntries > 0 ? `/${pilot.maxDailyEntries}` : ''} entries today${pilot.maxDailyEntries === 0 ? ' (no pilot cap)' : ''} · ${pilotOpen}${pilot.maxOpenPositions > 0 ? `/${pilot.maxOpenPositions}` : ''} open or pending${pilot.maxOpenPositions === 0 ? ' (shared account capacity)' : ''}`,
        rule: 'Qualified shadow cells only; watch-only tracker entries are excluded. All account entry, sizing, margin and risk checks still apply. Accepted order reservations are counted even if cancelled; a zero pilot cap disables that quota.',
        next: 'Settings → Incubator; switch mirror off to stop new copies',
        href: '/settings',
      });
    g.push({
      key: 'shadow',
      group: 'Pipeline',
      name: 'Shadow book capacity',
      state: shadowN != null && shadowN >= inc.maxShadow ? 'attention' : 'open',
      value: shadowN != null ? `${shadowN} pairs of ${inc.maxShadow}` : `cap ${inc.maxShadow}`,
      rule: 'Candidates enter only while there is room',
      next:
        shadowN != null && shadowN >= inc.maxShadow
          ? 'Raise incubator.maxShadow in Settings, or wait for retirements'
          : 'Room for new candidates',
      href: '/incubator',
    });
    const start = this.db.kvGet<{ at: number }>('incubator.lastStart'),
      run = this.db.kvGet<{ at: number; finishedAt?: number }>('incubator.lastRun');
    // decision 176: a run's `at` is when it started; its `finishedAt` (stamped since today) is what says it finished
    const died = start && (!run || (run.finishedAt ?? run.at) < start.at) && now - start.at > 7 * 3600_000;
    g.push({
      key: 'nightly',
      group: 'Pipeline',
      name: 'Nightly screen',
      state: died ? 'attention' : run && now - run.at > 2 * 86400_000 ? 'attention' : 'open',
      value: run
        ? `last finished ${Math.round((now - run.at) / 3600_000)} h ago on ${inc.tf}`
        : 'never finished',
      rule: 'Disabled scripts are screened every night, then the shadow book is judged',
      next:
        inc.tf === '15m'
          ? 'Settings → incubator timeframe: 1h (the timeframe that pays costs, decision 96)'
          : 'Runs at 01:00 UTC',
      href: '/incubator',
    });
    g.push({
      key: 'promote',
      group: 'Pipeline',
      name: 'Promotion',
      state: 'armed',
      value: `≤ ${inc.promote.maxPerWeek} a week · fleet ≤ ${inc.promote.maxFleet} cells · ${livePairs(cfg).length} live now`,
      rule: '30 shadow trades over 14 days, PF 1.2, positive weeks, then a proposal',
      next: 'Incubator → Waiting for your decision',
      href: '/incubator',
    });
    // --- the way out ---
    const l = this.learning();
    const gl = l.golive;
    g.push({
      key: 'golive',
      group: 'Real money',
      name: 'Go-live rule',
      state: gl.ok ? 'open' : 'blocking',
      value: `${gl.checks.filter((c: any) => c.ok).length} of ${gl.checks.length} checks pass`,
      rule: 'Every check with its number; keys stay unset until all are green',
      next: gl.ok
        ? 'All green'
        : `Failing: ${gl.checks
            .filter((c: any) => !c.ok)
            .map((c: any) => c.name ?? c.label ?? c.key)
            .slice(0, 3)
            .join(', ')}`,
      href: '/analytics',
    });
    const alerts = this.ops.alerts.status();
    g.push({
      key: 'alerts',
      group: 'Real money',
      name: 'Alert channel',
      state: alerts.configured ? 'open' : 'attention',
      value: alerts.configured
        ? `${alerts.channel ?? 'channel'} · ${alerts.sent ?? 0} sent`
        : 'not configured',
      rule: 'A halt, a stranded position or a hunt result must reach a person',
      next: alerts.configured ? 'Configured' : 'Connect and approve a private Telegram chat in Settings',
      href: '/settings#telegram-connection',
    });
    const ex = cfg.execution;
    const live = ex.allowProduction === true && process.env.DELTA_LIVE === '1';
    g.push({
      key: 'execution',
      group: 'Real money',
      name: 'Execution lock',
      state: ex.mode === 'paper' ? 'blocking' : live ? 'attention' : 'armed',
      value: `mode ${ex.mode} · host ${live ? 'production' : 'demo'} · ${ex.bracket ? 'brackets on' : 'market orders, reduce-only exits'}`,
      rule: 'Production needs allowProduction and DELTA_LIVE=1 both; the mode cannot change at runtime',
      next:
        ex.mode === 'paper'
          ? 'Paper until the go-live rule is green'
          : 'Keys live only in the service environment',
      href: '/exchange',
    });
    return {
      at: now,
      gates: g,
      summary: {
        blocking: g.filter((x) => x.state === 'blocking').length,
        attention: g.filter((x) => x.state === 'attention').length,
      },
    };
  }

  /**
   * What the operator must know before anything else: a daily job that died, a scanner in the
   * account that is not running. Each item names the fault and the page that acts on it. The
   * dashboard shows the list on the Overview; an empty list is the normal state.
   */
  attention(): Array<{ key: string; text: string; href: string }> {
    const cfg = this.config.get();
    const now = Date.now();
    const items: Array<{ key: string; text: string; href: string }> = [];
    const commands = this.executor?.outbox.status();
    if (commands?.pending && commands.oldest !== null && now - commands.oldest > 60_000) {
      items.push({
        key: 'execution-handoff',
        text: `${commands.pending} exchange command(s) are waiting for dispatch or reconciliation. Open Exchange to inspect the reason.`,
        href: '/exchange',
      });
    }
    const recovery = this.scanners.inbox?.status();
    if (
      recovery?.pending &&
      (recovery.failed || (recovery.oldest !== null && now - (recovery.oldest ?? now) > 30_000))
    ) {
      items.push({
        key: 'signal-recovery',
        text: `${recovery.pending} account signal decision(s) await recovery; ${recovery.failed} have a recorded retry error. Inspect the pending list.`,
        href: '/signals',
      });
    }
    const names = new Map(this.registry.all().map((s) => [s.id, s.name]));
    const sick = Object.entries(cfg.scanners).filter(
      ([id, c]) => c.enabled && !c.hidden && this.scanners.health.isQuarantined(id),
    );
    if (sick.length) {
      const list = sick
        .slice(0, 3)
        .map(([id]) => `${names.get(id) ?? id} (${this.scanners.health.row(id)?.reason ?? 'quarantined'})`)
        .join(', ');
      items.push({
        key: 'quarantined-live',
        text: `${sick.length} scanner${sick.length > 1 ? 's' : ''} in the account ${sick.length > 1 ? 'are' : 'is'} quarantined and not running: ${list}${sick.length > 3 ? ', …' : ''}`,
        href: '/scanners?book=account',
      });
    }
    const start = this.db.kvGet<{ at: number; slice: string }>('incubator.lastStart');
    const run = this.db.kvGet<{ at: number }>('incubator.lastRun');
    if (start && (!run || run.at < start.at) && now - start.at > 7 * 3600_000) {
      items.push({
        key: 'incubate-died',
        text: `the daily screen started ${Math.round((now - start.at) / 3600_000)} h ago and never finished: the shadow book has not been judged since ${run ? new Date(run.at).toISOString().slice(0, 10) : 'ever'}`,
        href: '/incubator',
      });
    } else if (cfg.incubator.enabled && run && now - run.at > 2 * 86400_000) {
      items.push({
        key: 'incubate-stale',
        text: `the daily screen last finished ${Math.round((now - run.at) / 86400_000)} days ago`,
        href: '/incubator',
      });
    }
    // decision 110: on 23 September the scans ran ten minutes late for twelve hours and 86 entries were refused as stale without a word
    const stale =
      this.db.get<{ n: number }>(
        "SELECT COUNT(*) n FROM signals WHERE kind='entry' AND action LIKE 'rejected:stale%' AND at > ?",
        now - 2 * 3600_000,
      )?.n ?? 0;
    if (stale >= 3)
      items.push({
        key: 'scans-late',
        text: `scans are running late: ${stale} entries refused as stale in the last 2 h (the bar had closed more than the allowed age before the scan ran)`,
        href: '/signals',
      });
    return items;
  }

  /** The asset class of every live market and every market in the trade history, with the group and sector lists the UI filters by. */
  async assetClasses() {
    const products = await this.rest.products().catch(() => new Map<string, unknown>());
    const traded = this.db
      .all<{ symbol: string }>(
        "SELECT DISTINCT symbol FROM positions WHERE symbol IS NOT NULL AND symbol != ''",
      )
      .map((r) => r.symbol);
    return {
      groups: ASSET_GROUPS,
      sectors: ASSET_SECTORS,
      classes: classMap([...new Set([...products.keys(), ...traded])]),
    };
  }

  /** The biggest recent movers with their asset class, for the dashboard strip. */
  async moversNow(limit = Infinity) {
    await this.markets().catch(() => null); // a cold server answers from one fresh reading rather than from nothing
    const now = Date.now();
    return {
      at: now,
      windows: [...MOVER_WINDOWS_MIN],
      historyMinutes: this.movers.historyMinutes(now),
      rows: this.movers
        .movers(now, limit)
        .map((r) => ({ ...r, group: classOf(r.symbol).group, sector: classOf(r.symbol).sector })),
    };
  }

  async markets() {
    if (this.marketCache && Date.now() - this.marketCache.at < 30_000) return this.marketCache.list;
    const sampledAt = Date.now();
    const [tickers] = await Promise.all([this.rest.tickers(), this.rest.products()]);
    if (this.marketCache && this.marketCache.at > sampledAt) return this.marketCache.list;
    const list = tickers
      .filter((t) => t.contract_type === 'perpetual_futures' || !t.contract_type)
      .map((t) => ({
        symbol: t.symbol,
        description: t.description ?? t.symbol,
        tickSize: Number(t.tick_size ?? 0),
        contractValue: Number(t.contract_value ?? 0),
        group: classOf(t.symbol).group,
        sector: classOf(t.symbol).sector,
        markPrice: Number(t.mark_price ?? t.close),
        price: Number(t.close ?? t.mark_price),
        change24hPct: Number(t.mark_change_24h ?? 0),
        volume24h: Number(t.turnover_usd ?? 0),
      }))
      .sort((a, b) => b.volume24h - a.volume24h);
    this.marketCache = { at: sampledAt, list };
    this.movers.record(
      this.marketCache.at,
      list.map((m) => ({ symbol: m.symbol, price: m.markPrice })),
    );
    return list;
  }

  /** Pre-grouped lookups so building the whole scanner list is linear rather than quadratic. */
  private async scannerViewIndex() {
    const week = this.weekFunnelByScanner(),
      pairs = this.incubatorStore.list();
    const backtests = await this.scanners.backtestsByScannerView();
    return {
      closed: this.paper.closedByScanner(),
      open: this.paper.openCountByScanner(),
      signals: this.db.countSignalsByScanner(),
      backtests,
      lastRun: this.scanners.lastRunByScanner(),
      profiles: this.profiles.summaries(),
      books: this.scannerBooks(pairs),
      week,
      attention: this.scannerAttentionIndex(week, pairs),
    };
  }

  private scannerAttentionIndex(week = this.weekFunnelByScanner(), pairs = this.incubatorStore.list()) {
    const cfg = this.config.get(),
      at = Date.now(),
      markets = this.incubatorStore.marketsToday(at);
    return scannerAttentionReadiness({
      week,
      pairs,
      store: this.incubatorStore,
      mirror: cfg.incubator.mirror,
      at,
      copyEnabled: !!(
        cfg.incubator.enabled &&
        cfg.incubator.mirror?.enabled &&
        cfg.execution.mode === 'paper'
      ),
      turnover: (s) => markets.get(s)?.turnoverUsd ?? null,
      scanners: this.registry.all().map((s) => ({
        id: s.id,
        enabled: !!cfg.scanners[s.id]?.enabled,
        hidden: cfg.scanners[s.id]?.hidden,
        scheduledCells: this.scanners.isActive(s) ? this.scanners.pairsFor(s.id).length : 0,
      })),
    });
  }

  /** The last seven days of entry signals per scanner, by what became of them (decision 87): the week explained, not just the last run. */
  private weekFunnelByScanner() {
    return scannerWeekFunnel(this.db);
  }

  /** Which books each scanner is in (decision 64): markets it trades in the account, markets it is proving in the shadow book. */
  private scannerBooks(pairs = this.incubatorStore.list()) {
    const out = new Map<
      string,
      { account: string[]; shadow: string[]; proposed: string[]; tracked: string[]; candidates: string[] }
    >();
    for (const r of pairs) {
      if (r.stage === 'retired') continue;
      const b = out.get(r.scannerId) ?? {
        account: [],
        shadow: [],
        proposed: [],
        tracked: [],
        candidates: [],
      };
      (r.stage === 'live' || r.stage === 'demote_proposed'
        ? b.account
        : r.stage === 'proposed'
          ? b.proposed
          : r.stage === 'tracked'
            ? b.tracked
            : r.stage === 'candidate'
              ? b.candidates
              : b.shadow
      ).push(`${r.symbol} ${r.tf}`);
      out.set(r.scannerId, b);
    }
    return out;
  }

  scannerView(id: string, idx?: Awaited<ReturnType<App['scannerViewIndex']>>) {
    const s = this.registry.get(id);
    if (!s) return null;
    const c = this.scanners.scannerConfig(id);
    const regime = this.config.get().risk.regime;
    const stats = idx
      ? this.paper.scannerStats(id, { closed: idx.closed, open: idx.open })
      : this.paper.scannerStats(id);
    stats.signals = idx ? (idx.signals.get(id) ?? 0) : this.db.countSignals(id);
    stats.backtest = idx
      ? this.scanners.backtestSummary(id, idx.backtests)
      : this.scanners.backtestSummary(id);
    const prof = idx
      ? (idx.profiles.get(id) ?? null)
      : (() => {
          const rows = this.profiles.forScanner(id);
          return rows.length
            ? {
                kind: summarizeKind(rows)!,
                at: Math.max(...rows.map((r) => r.at)),
                tfs: new Set(rows.map((r) => r.tf)).size,
              }
            : null;
        })();
    const health = this.scanners.health.row(id);
    return {
      id: s.id,
      name: s.name,
      author: s.author,
      file: s.file,
      url: s.url,
      status: s.status,
      reason: s.reason,
      category: s.category,
      enabled: Boolean(c.enabled && !c.hidden),
      active: this.scanners.isActive(s),
      hidden: Boolean(c.hidden),
      overlay: s.overlay,
      pineVersion: s.pineVersion,
      lines: s.lines,
      updated: s.updated,
      patches: s.patches,
      symbols: this.scanners.symbolsFor(id),
      timeframes: this.scanners.timeframesFor(id),
      pairs: c.pairs ?? null,
      exitMode: c.exitMode,
      scheduledCells: this.scanners.isActive(s) ? this.scanners.pairsFor(id).length : 0,
      entryProtection: c.entryProtection ?? 'inherit',
      entryLimit: c.entryLimit ?? null,
      minAtrPct: regime.minAtrPctByScanner?.[id] ?? regime.minAtrPct,
      // how the script is read (decision 48): its entry channel, timezone, derivation rule, input overrides and exit overrides
      reads: {
        sources: c.sources ?? null,
        timezone: c.timezone ?? null,
        rule: c.rule ?? null,
        inputs: c.inputs ?? null,
        exit: c.exit ?? null,
        labels: c.labels ?? null,
        edge: c.edge ?? null,
        invert: Boolean(c.invert),
        sides: c.sides ?? null,
        labelStyles: c.labelStyles ?? null,
        variantOf: s.variantOf ?? null,
      },
      // what it produced when last profiled, and whether the runtime has given up on it
      kind: prof?.kind ?? null,
      profiledAt: prof?.at ?? null,
      health: health
        ? {
            fails: health.fails,
            lastAt: health.lastAt,
            lastError: health.lastError,
            reason: health.reason,
            quarantined: health.quarantined,
          }
        : null,
      lastRun: idx ? (idx.lastRun.get(id) ?? null) : this.scanners.getLastRun(id),
      stats,
      books: (idx ? idx.books : this.scannerBooks()).get(id) ?? { account: [], shadow: [], proposed: [] },
      week: (idx ? idx.week : this.weekFunnelByScanner()).get(id) ?? null,
      paperReadiness: (idx ? idx.attention : this.scannerAttentionIndex()).get(id) ?? null,
    };
  }

  async scannerViews() {
    const idx = await this.scannerViewIndex();
    return mapForView(this.registry.all(), (s) => this.scannerView(s.id, idx));
  }

  /**
   * Run one script on a market across timeframes and record what it produced. Background priority:
   * the live scan is never delayed by a profile. Returns the rows it stored.
   */
  async profileScanner(id: string, opts: { market?: string; tfs?: string[] } = {}): Promise<ProfileRow[]> {
    const s = this.registry.get(id);
    if (!s) throw new Error('unknown scanner');
    const market = opts.market ?? 'ETHUSD';
    const tfs = opts.tfs ?? ['15m', '1h', '4h'];
    const BARS: Record<string, number> = { '5m': 4000, '15m': 4000, '1h': 3000, '4h': 2000 };
    const product = await this.rest.product(market);
    const tickSize = Number(product?.tick_size ?? 0.5);
    const cfg = this.config.get();
    const out: ProfileRow[] = [];
    for (const tf of tfs) {
      const at = Date.now();
      if (s.status !== 'ok') {
        out.push({ scannerId: id, market, tf, at, ...brokenRun(s.reason ?? s.status) });
        continue;
      }
      const candles = await this.rest.recentCandles(market, tf, BARS[tf] ?? 3000, TF_SECONDS[tf]);
      const bars = candles.slice(0, -1).map((x) => ({
        time: x.time * 1000,
        open: x.open,
        high: x.high,
        low: x.low,
        close: x.close,
        volume: x.volume,
      }));
      const c = cfg.scanners[id];
      const inputs = c?.inputs && Object.keys(c.inputs).length ? c.inputs : undefined;
      const res = await this.pool.run(
        {
          scannerId: id,
          source: s.patched,
          symbol: market,
          tf,
          tickSize,
          bars,
          tailBars: 'all',
          plotTail: bars.length,
          inputs,
          timezone: c?.timezone,
        },
        { priority: 'background' },
      );
      out.push(observeHistoricalRun(s, c, market, tf, bars, res, 'manual', at).profile);
    }
    for (const r of out) this.profiles.save(r);
    return out;
  }

  /**
   * The fields the header, dropdowns and pickers actually read. The full view carries per-scanner
   * stats and symbol lists for ~2000 scripts, which is about a hundred times more than a name
   * lookup needs; pages that only resolve names ask for this instead.
   */
  scannerIndex() {
    const lastRun = this.scanners.lastRunByScanner();
    return this.registry.all().map((s) => {
      const c = this.scanners.scannerConfig(s.id);
      // `overlay` drives the chart picker and `lastRunError` the fleet error count; both are needed
      // by pages that otherwise only resolve names, and both are a few bytes rather than a stats block
      // `enabled` is the setting as the operator left it; `active` is whether the scheduler runs it (status ok, not quarantined).
      // Showing a quarantined scanner as disabled hid the quarantine behind a switch that would not have changed anything.
      return {
        id: s.id,
        name: s.name,
        author: s.author,
        status: s.status,
        category: s.category,
        enabled: Boolean(c.enabled && !c.hidden),
        active: this.scanners.isActive(s),
        hidden: Boolean(c.hidden),
        overlay: s.overlay,
        lastRunError: lastRun.get(s.id)?.error ?? null,
      };
    });
  }

  /**
   * Did the fills cost what the backtest assumed?
   *
   * Every live fill stores the top of book at that instant. `assumedBps` is what the simulation
   * charged; `observedHalfSpreadBps` is half the quoted spread, which is what crossing it really
   * costs. Their difference, multiplied by two for the round trip and divided by the average stop
   * distance, is the error in R per trade — and the edge is about 0.2R, so this is the number that
   * decides whether the backtest transfers.
   */
  fillQuality(limit = 500) {
    const rows = this.db.all<any>(
      'SELECT * FROM orders WHERE bt=0 AND bid IS NOT NULL AND ask IS NOT NULL ORDER BY at DESC LIMIT ?',
      limit,
    );
    const assumedBps = this.config.get().paper.slippageBps;
    const bySymbol = new Map<string, { n: number; spread: number; slip: number; quoted: number }>();
    let spreadSum = 0,
      slipSum = 0,
      quoted = 0;
    const recent: any[] = [];
    for (const r of rows) {
      const mid = (r.bid + r.ask) / 2;
      if (!(mid > 0)) continue;
      const halfSpreadBps = ((r.ask - r.bid) / 2 / mid) * 10_000;
      // what this fill actually gave up against the mid, signed so positive always means worse
      const dir = r.side === 'buy' ? 1 : -1;
      const slipBps = ((r.price - mid) / mid) * 10_000 * dir;
      spreadSum += halfSpreadBps;
      slipSum += slipBps;
      if (r.price_source === 'quote') quoted++;
      const e = bySymbol.get(r.symbol) ?? { n: 0, spread: 0, slip: 0, quoted: 0 };
      e.n++;
      e.spread += halfSpreadBps;
      e.slip += slipBps;
      if (r.price_source === 'quote') e.quoted++;
      bySymbol.set(r.symbol, e);
      if (recent.length < 25)
        recent.push({
          at: r.at,
          symbol: r.symbol,
          side: r.side,
          reason: r.reason,
          price: r.price,
          bid: r.bid,
          ask: r.ask,
          halfSpreadBps: +halfSpreadBps.toFixed(2),
          slipBps: +slipBps.toFixed(2),
          source: r.price_source,
        });
    }
    const n = rows.length || 1;
    const avgSpread = spreadSum / n,
      avgSlip = slipSum / n;
    const avgStopPct =
      this.db.get<{ v: number }>(
        'SELECT AVG(ABS(entry_price - sl_original) / entry_price) v FROM positions WHERE bt=0 AND sl_original IS NOT NULL AND entry_price > 0',
      )?.v ?? 0;
    const stopBps = avgStopPct * 10_000;
    const errorBps = (avgSpread - assumedBps) * 2; // round trip
    return {
      fills: rows.length,
      assumedBps,
      observedHalfSpreadBps: +avgSpread.toFixed(2),
      modelledSlipBps: +avgSlip.toFixed(2),
      quotedShare: rows.length ? +((quoted / rows.length) * 100).toFixed(0) : null,
      avgStopBps: +stopBps.toFixed(0),
      /** How wrong the assumption is, per trade, in R. Compare against an edge of roughly 0.2R. */
      errorRPerTrade: stopBps > 0 ? +(errorBps / stopBps).toFixed(3) : null,
      verdict: !rows.length
        ? 'no quoted fills yet'
        : avgSpread <= assumedBps
          ? 'the assumption is conservative: real spreads are tighter'
          : `real spreads are ${(avgSpread / Math.max(assumedBps, 0.01)).toFixed(1)}x the assumption`,
      bySymbol: [...bySymbol.entries()]
        .map(([symbol, e]) => ({
          symbol,
          fills: e.n,
          halfSpreadBps: +(e.spread / e.n).toFixed(2),
          slipBps: +(e.slip / e.n).toFixed(2),
          quotedShare: +((e.quoted / e.n) * 100).toFixed(0),
          worseThanAssumed: e.spread / e.n > assumedBps,
        }))
        .sort((a, b) => b.halfSpreadBps - a.halfSpreadBps),
      recent,
    };
  }

  /** Cross-sectional analytics: pairs, scanners, scanner×pair matrix, exits and time-of-day, for backtest and live. */
  /** Median risk per closed account trade as a share of the equity at entry, over the last 30 closed trades so a sizing change shows within weeks; null before five trades. */
  /**
   * Decision 167: each closed account trade's net result as % of the account's equity when it was opened, in exit order —
   * what the money did under margin sizing, where trades carry different risk.
   */
  equityReturnsPct(ids?: Set<number>): number[] {
    const rows = this.db.all<{ id: number; net: number; at: number }>(
      "SELECT id,realized_pnl - fees AS net, entry_at AS at FROM positions WHERE bt=0 AND status='closed' AND exit_at IS NOT NULL ORDER BY exit_at",
    );
    const eq = this.db.all<{ at: number; equity: number }>(
      'SELECT at, equity FROM equity WHERE scanner_id IS NULL ORDER BY at',
    );
    const initial = this.config.get().paper.initialEquity;
    return rows
      .filter((r) => !ids || ids.has(r.id))
      .map((r) => {
        // the last equity point at or before the entry; the series is short enough to search
        let lo = 0,
          hi = eq.length - 1,
          e = initial;
        while (lo <= hi) {
          const m = (lo + hi) >> 1;
          if (eq[m].at <= r.at) {
            e = eq[m].equity;
            lo = m + 1;
          } else hi = m - 1;
        }
        return e > 0 ? (r.net / e) * 100 : 0;
      });
  }

  realisedRiskPct(ids?: Set<number>): number | null {
    const rows = this.db
      .all<{ id: number; risk: number; at: number }>(
        "SELECT id,risk_amount AS risk, entry_at AS at FROM positions WHERE bt=0 AND status='closed' AND risk_amount > 0 ORDER BY entry_at DESC",
      )
      .filter((r) => !ids || ids.has(r.id))
      .slice(0, 30)
      .reverse();
    if (rows.length < 5) return null;
    const eq = this.db.all<{ at: number; equity: number }>(
      'SELECT at, equity FROM equity WHERE scanner_id IS NULL ORDER BY at',
    );
    let j = 0;
    const pcts: number[] = [];
    for (const r of rows) {
      while (j + 1 < eq.length && eq[j + 1].at <= r.at) j++;
      const e = eq[j]?.equity;
      if (e && e > 0) pcts.push((r.risk / e) * 100);
    }
    if (pcts.length < 5) return null;
    pcts.sort((a, b) => a - b);
    return pcts[pcts.length >> 1];
  }

  /** What the journal teaches, in R, for the live book and the shadow book (decision 63). */
  policyHealth() {
    return {
      ...policyHealth(this.db, this.paper, this.shadow),
      allocation: this.scanners.entryCoordinator.status(),
      boundExits: this.boundExits.status(),
      shadowDelivery: this.incubator.receiptStatus,
    };
  }

  learning() {
    const report = this.learningSteps();
    let step = report.next();
    while (!step.done) step = report.next();
    return step.value;
  }

  async reportingLearning() {
    if (!this.db.readOnly) throw Error('reporting requires a read-only journal');
    const report = this.learningSteps();
    let step = report.next();
    while (!step.done) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      step = report.next();
    }
    return step.value;
  }

  private *learningSteps() {
    const since = Date.now() - 30 * 86_400_000;
    const paperTrades = this.db.readOnly
      ? yield* this.paper.learningTrades(5000)
      : this.paper.trades({ limit: 5000 });
    const shadowTrades = this.db.readOnly
      ? yield* this.shadow.learningTrades(20000, since)
      : this.shadow
          .trades({ limit: 20000 })
          .filter((t) => !t.scannerId.startsWith('plan:') && (t.exitAt ?? 0) >= since);
    const ids = [...paperTrades, ...shadowTrades].map((t) => t.id);
    const peaks: ReturnType<typeof peakCaptures> = new Map();
    for (let i = 0; i < ids.length; i += 400) {
      for (const [id, peak] of peakCaptures(this.db, ids.slice(i, i + 400))) peaks.set(id, peak);
      yield;
    }
    const toLearn = (book: number) => (t: any) => ({
      scannerId: t.scannerId,
      scannerName: t.scannerName,
      symbol: t.symbol,
      tf: t.tf,
      side: t.side,
      entryAt: t.entryAt,
      exitAt: t.exitAt,
      pnl: t.pnl,
      fees: t.fees,
      rMultiple: t.rMultiple,
      exitReason: t.exitReason ?? null,
      peakR: t.peakR ?? null,
      sampledPeakR: peaks.get(t.id)?.peakR ?? null,
      riskAmount: t.riskAmount,
      configFp: t.configFp ?? null,
      features: this.featuresOf(book, t),
    });
    function* materialize(trades: typeof paperTrades, convert: ReturnType<typeof toLearn>) {
      const values: ReturnType<typeof convert>[] = [];
      for (const trade of trades) {
        values.push(convert(trade));
        if (values.length % 64 === 0) yield;
      }
      return values;
    }
    const liveAll = yield* materialize(paperTrades, toLearn(this.paper.book));
    const live = learnBook(liveAll);
    // Exact policies plus verified readiness compatibility (decisions 272–273); recorded P&L is never rewritten.
    const policyEvidence = currentPolicyEvidence(this.db, this.paper),
      currentIds = policyEvidence.ids;
    const current = learnBook(liveAll.filter((_t, i) => currentIds.has(paperTrades[i].id)));
    const shadow = learnBook(yield* materialize(shadowTrades, toLearn(this.shadow.book)));
    this.enricher.flush();
    const counts = this.incubatorStore.counts();
    const hunt = this.db.kvGet<any>('incubator.lastHunt') ?? null;
    const ages = this.incubatorStore
      .list(['shadow'])
      .map((r) => (Date.now() - r.since) / 86_400_000)
      .sort((a, b) => a - b);
    const funnel = {
      stages: counts,
      lastHunt: hunt,
      shadowAgeDays: {
        median: ages.length ? ages[ages.length >> 1] : null,
        over30: ages.filter((a) => a > 30).length,
      },
      gate: this.config.get().incubator.gate ?? null,
    };
    // the go-live rule (decision 65): the journal's R series through the fleet's own halts, plus the checks a rule can state
    const cfg = this.config.get();
    const liveTrades = paperTrades.filter(
      (t) => currentIds.has(t.id) && Number.isFinite(t.exitAt) && t.exitAt! >= since,
    );
    const readinessIds = new Set(liveTrades.map((t) => t.id));
    const span =
      liveTrades.length > 1
        ? (Math.max(...liveTrades.map((t) => t.exitAt!)) - Math.min(...liveTrades.map((t) => t.entryAt))) /
          86_400_000
        : 1;
    const halts = this.db.get<{ n: number }>('SELECT COUNT(*) n FROM risk_halts WHERE at>=?', since)?.n ?? 0;
    const equityPcts = cfg.paper.sizingMode === 'margin' ? this.equityReturnsPct(readinessIds) : null;
    const readyBook = learnBook(liveAll.filter((_t, i) => readinessIds.has(paperTrades[i].id)));
    const golive = goLive({
      equityPcts,
      lbPct90: equityPcts && equityPcts.length >= 10 ? band(equityPcts).lb : null,
      rs: [...liveTrades]
        .sort((a, b) => a.exitAt! - b.exitAt!)
        .map((t) => (typeof t.rMultiple === 'number' && Number.isFinite(t.rMultiple) ? t.rMultiple : 0)),
      // the risk actually taken, not the configured intention: quality sizing and the stop cap set the size, so measure risk_amount against equity at entry (decision 69)
      tradesPerDay: liveTrades.length / Math.max(1, span),
      riskPct: this.realisedRiskPct(readinessIds) ?? cfg.paper.riskPerTradePct,
      dailyLossPct: cfg.risk.maxDailyLossPct,
      maxLossPct: cfg.risk.maxWeeklyLossPct || 30,
      drawdownAlertPct: cfg.alerts.drawdownPct,
      lb90: readyBook.lb90,
      haltsInWindow: halts,
      alertsConfigured: this.ops.alerts.configured,
    });
    const capacityCompatible = liveTrades.filter((t) =>
      policyEvidence.capacityCompatibleIds.has(t.id),
    ).length;
    const scopeCompatible = liveTrades.filter((t) => policyEvidence.scopeCompatibleIds.has(t.id)).length;
    const sizingCompatible = liveTrades.filter((t) => policyEvidence.sizingCompatibleIds.has(t.id)).length;
    const executionCompatible = liveTrades.filter((t) =>
      policyEvidence.executionCompatibleIds.has(t.id),
    ).length;
    const burstCompatible = liveTrades.filter((t) => policyEvidence.burstCompatibleIds.has(t.id)).length;
    if (capacityCompatible || scopeCompatible || sizingCompatible || executionCompatible || burstCompatible)
      golive.advisories.push({
        key: 'capacity-evidence',
        label: 'Readiness evidence in the last 30 days',
        value: `${liveTrades.length - capacityCompatible - scopeCompatible - sizingCompatible - executionCompatible - burstCompatible} exact + ${capacityCompatible} capacity-compatible${scopeCompatible ? ` + ${scopeCompatible} unrelated-cell settings` : ''}${sizingCompatible ? ` + ${sizingCompatible} same-size replay` : ''}${executionCompatible ? ` + ${executionCompatible} identical execution replay` : ''}${burstCompatible ? ` + ${burstCompatible} burst-removal compatible` : ''} trades`,
        note: 'Compatible history is verified against saved policies. Same-size replays must reproduce the recorded contracts, entry price and stop risk using saved orders, quotes and depth; profits are never scaled up. All other settings and evidence exclusions must match. Burst-removal compatibility only removes that admission throttle from the comparison and still requires every existing execution/sizing proof. It infers no extra trades or performance at higher concurrency; promotion and leverage rules are unchanged.',
      });
    return { at: Date.now(), live, current, shadow: { ...shadow, windowDays: 30 }, funnel, golive };
  }

  /** The trade's entry-time features: its own when it carries them, else computed from the bars closed at its entry (decision 108). */
  private featuresOf(book: number, t: any): Record<string, number> | null {
    return (
      this.entryState.featuresOf(t.id) ??
      this.enricher.featuresFor({
        book,
        id: t.id,
        symbol: t.symbol,
        tf: t.tf,
        side: t.side,
        entryAt: t.entryAt,
        entryPrice: t.entryPrice,
        sl: t.sl ?? null,
        tp: t.tp ?? null,
        levelsSource: t.levelsSource ?? null,
        features: t.features ?? null,
      })
    );
  }

  /**
   * Would the model's gate have paid (decision 108)? Every closed trade of the last `days` in both books,
   * with saved entry predictions only for threshold evaluation. Current-model rescoring is
   * shown separately, and thresholds selected on this window remain exploratory candidates.
   */
  mlYardstick(days = 60) {
    const since = Date.now() - days * 86_400_000;
    const eligible = new Set(
      this.db
        .all<{ id: number }>(
          `SELECT p.id FROM positions p JOIN trade_policies t ON t.id=p.policy_id WHERE p.status='closed' AND p.exit_at>=? AND ${eligibleEvidence}`,
          since,
        )
        .map((r) => r.id),
    );
    const verified = this.ml.predictionEvidence.verified(since);
    const collect = (engine: PaperEngine): YardTrade[] =>
      engine
        .trades({ limit: 20000 })
        .filter(
          (t) =>
            eligible.has(t.id) &&
            Number.isFinite(t.exitAt) &&
            (t.exitAt ?? 0) >= since &&
            Number.isFinite(t.rMultiple),
        )
        .map((t) => {
          const r = t.rMultiple as number;
          if (typeof t.mlProb === 'number' && Number.isFinite(t.mlProb))
            return { r, prob: t.mlProb, scored: 'entry' as const, verified: verified.has(t.id) };
          const f = this.featuresOf(engine.book, t);
          const prob = f
            ? (this.ml.score(t.scannerId, f as any, { record: false, tf: t.tf })?.prob ?? null)
            : null;
          return { r, prob, scored: prob === null ? null : ('later' as const) };
        });
    const liveRows = collect(this.paper),
      shadowRows = collect(this.shadow);
    const live = yardstick(liveRows),
      shadow = yardstick(shadowRows);
    const prospective = {
      live: yardstick(liveRows.filter((t) => t.verified)),
      shadow: yardstick(shadowRows.filter((t) => t.verified)),
    };
    this.enricher.flush();
    const snap = this.ml.insights();
    return {
      at: Date.now(),
      windowDays: days,
      evaluation:
        'saved-entry-predictions; candidates require verified model/time/policy receipts; threshold search is exploratory',
      model: {
        trainedAt: snap.trainedAt,
        holdoutAuc: snap.global?.model?.auc ?? null,
        samples: snap.samples,
      },
      config: this.config.get().ml,
      enriched: this.enricher.size(),
      live,
      shadow,
      prospective,
      call: theCall(prospective.live, prospective.shadow),
    };
  }

  /** Account exits by reason and the totals, in dollars (decision 108): the cuts the journal does not already give in R. */
  /** Decision 139: the operator's trackers with each member cell's shadow record since the tracker began. */
  trackers() {
    return listTrackers(this.db).map((t) => trackerView(this.db, this.incubatorStore, t));
  }
  saveTracker(def: {
    id: string;
    name: string;
    scanners: string[];
    symbols: string[];
    tfs: string[];
    scanPriority?: 'normal' | 'timely';
  }) {
    const r = saveTracker(this.db, this.incubatorStore, def);
    void this.incubator.sync();
    return r;
  }
  removeTracker(id: string) {
    const n = removeTracker(this.db, this.incubatorStore, id);
    void this.incubator.sync();
    return { removed: n };
  }

  /** Decision 136: one row per UTC day for the books and the incubator, newest first, today partial. */
  dailyReport(days = 30) {
    return dailyReport(this.db, this.paper.stats().initialEquity, Math.max(1, Math.min(120, days)));
  }

  analytics() {
    type Agg = { trades: number; wins: number; pnl: number; gp: number; gl: number; fees: number };
    const mk = (): Agg => ({ trades: 0, wins: 0, pnl: 0, gp: 0, gl: 0, fees: 0 });
    const add = (a: Agg, pnl: number, fees: number) => {
      a.trades++;
      if (pnl > 0) {
        a.wins++;
        a.gp += pnl;
      } else a.gl += -pnl;
      a.pnl += pnl;
      a.fees += fees;
    };
    const fin = (a: Agg) => ({
      trades: a.trades,
      wins: a.wins,
      winRatePct: a.trades ? (a.wins / a.trades) * 100 : 0,
      pnl: a.pnl,
      fees: a.fees,
      profitFactor: a.gl > 0 ? a.gp / a.gl : a.gp > 0 ? 999 : null,
    });
    const trades = this.paper.trades({ limit: 5000 });
    const exits: Record<string, Agg> = {};
    const total = mk();
    for (const t of trades) {
      add((exits[String(t.exitReason ?? 'unknown')] ??= mk()), t.pnl, t.fees);
      add(total, t.pnl, t.fees);
    }
    return {
      at: Date.now(),
      exits: Object.entries(exits)
        .map(([reason, a]) => ({ reason, ...fin(a) }))
        .sort((a, b) => b.trades - a.trades),
      totals: { live: fin(total) },
    };
  }

  // ---- incubator ----

  /** Everything the Incubator page shows: stages, the evidence behind each pair, and the audit trail. */
  /** Decision 174: queue a screen of scripts, an author, or a family, on one timeframe. */
  screenNow(
    body: { ids?: string[]; author?: string; family?: string; tf?: string; markets?: string[] },
    actor: string,
  ) {
    const tf = String(body.tf ?? '15m');
    if (!(tf in TF_SECONDS)) throw Object.assign(new Error(`unknown timeframe ${tf}`), { status: 400 });
    for (const id of body.ids ?? []) {
      const blocked = candleReplayBlock(id);
      if (blocked) throw Object.assign(Error(blocked), { status: 400 });
    }
    const all = this.registry.all().filter((s) => s.status === 'ok' && !candleReplayBlock(s.id));
    let ids: string[] = [],
      label = '';
    if (body.ids?.length) {
      ids = all.filter((s) => body.ids!.includes(s.id)).map((s) => s.id);
      label = ids.length === 1 ? (all.find((s) => s.id === ids[0])?.name ?? ids[0]) : `${ids.length} scripts`;
    } else if (body.author) {
      ids = all.filter((s) => s.author === body.author).map((s) => s.id);
      label = `everything by ${body.author}`;
    } else if (body.family) {
      ids = all.filter((s) => s.family === body.family).map((s) => s.id);
      label = `the ${body.family} family`;
    }
    const markets = Array.isArray(body.markets)
      ? body.markets.map((m) => String(m).toUpperCase()).filter(Boolean)
      : undefined;
    return this.screenQueue.enqueue({ label, ids, tf, markets, actor });
  }

  /**
   * The signal radar (decision 183): every market × timeframe the book knows, with its pairs by stage, what the last
   * `hours` produced (signals as the account saw them, entries and stops in both books, net R) in `bins` time slices,
   * and the one refusal that explains a quiet cell. The page draws it as a grid.
   */
  private srcHashCache = new Map<string, { src: string; hash: string | null }>();
  /** Decision 190: the hash of a scanner's patched source, cached until the source changes. */
  sourceHashFor(sid: string): string | null {
    const src = this.registry.get(sid)?.patched ?? '';
    const c = this.srcHashCache.get(sid);
    if (c && c.src === src) return c.hash;
    const hash = sourceHash(src);
    this.srcHashCache.set(sid, { src, hash });
    return hash;
  }

  radarView(hours = 24, bins = 6) {
    const cfg = this.config.get();
    const now = Date.now(),
      since = now - hours * 3600_000,
      binMs = (hours * 3600_000) / bins;
    const tfs = cfg.incubator.tfs?.length ? cfg.incubator.tfs : ['15m', '1h', '4h'];
    type Cell = {
      live: number;
      shadow: number;
      candidate: number;
      tracked: number;
      signals: number;
      shadowSignals: number;
      shadowHistoryCapped: boolean;
      opened: number;
      stops: number;
      closes: number;
      netR: number;
      refusal: string | null;
      bins: Array<{ opened: number; stops: number }>;
    };
    const cells = new Map<string, Cell>();
    const cell = (symbol: string, tf: string) => {
      const k = `${symbol}|${tf}`;
      let c = cells.get(k);
      if (!c) {
        c = {
          live: 0,
          shadow: 0,
          candidate: 0,
          tracked: 0,
          signals: 0,
          shadowSignals: 0,
          shadowHistoryCapped: false,
          opened: 0,
          stops: 0,
          closes: 0,
          netR: 0,
          refusal: null,
          bins: Array.from({ length: bins }, () => ({ opened: 0, stops: 0 })),
        };
        cells.set(k, c);
      }
      return c;
    };
    for (const r of this.incubatorStore.list()) {
      if (!tfs.includes(r.tf) || r.stage === 'retired') continue;
      const c = cell(r.symbol, r.tf);
      if (r.stage === 'live' || r.stage === 'demote_proposed') c.live++;
      else if (r.stage === 'shadow' || r.stage === 'proposed') c.shadow++;
      else if (r.stage === 'candidate') c.candidate++;
      else if (r.stage === 'tracked') c.tracked++;
    }
    const refusals = new Map<string, Map<string, number>>();
    const classify = (a: string) =>
      /stop too tight|cost rule|round trip/i.test(a)
        ? 'cost rule'
        : /regime|entry alignment/i.test(a)
          ? 'regime gate'
          : /market gate|dead:|thin|costly book|not paying/i.test(a)
            ? 'market gate'
            : /max .*positions|burst|cooldown|one at a time/i.test(a)
              ? 'position caps'
              : /daily loss|halt|kill/i.test(a)
                ? 'halt'
                : /own stop/i.test(a)
                  ? 'script stop'
                  : /unpriceable/i.test(a)
                    ? 'no quote'
                    : 'other';
    for (const s of this.db.all<{ symbol: string; tf: string; action: string | null }>(
      'SELECT symbol, tf, action FROM signals WHERE at >= ? AND kind = ?',
      since,
      'entry',
    )) {
      if (!tfs.includes(s.tf)) continue;
      const c = cell(s.symbol, s.tf);
      c.signals++;
      if (s.action?.startsWith('rejected')) {
        const k = `${s.symbol}|${s.tf}`;
        const m = refusals.get(k) ?? new Map();
        const cls = classify(s.action);
        m.set(cls, (m.get(cls) ?? 0) + 1);
        refusals.set(k, m);
      }
    }
    // Shadow entry evaluations live in their own bounded funnel, not the account signal journal.
    // Keep the books separate: a copied opportunity may legitimately be evaluated in both.
    for (const [key, samples] of Object.entries(this.incubatorStore.shadowFunnel())) {
      const parts = key.split('|');
      if (parts.length !== 3) continue;
      const [, symbol, tf] = parts;
      if (!tfs.includes(tf)) continue;
      const current = samples.filter(([at]) => at >= since && at <= now);
      if (!current.length) continue;
      const c = cell(symbol, tf);
      c.shadowSignals += current.length;
      if (samples.length >= 120 && Math.min(...samples.map(([at]) => at)) >= since)
        c.shadowHistoryCapped = true;
      const k = `${symbol}|${tf}`,
        m = refusals.get(k) ?? new Map<string, number>();
      for (const [, kind] of current)
        if (!['opened', 'pending'].includes(kind)) {
          const cls = `shadow ${kind}`;
          m.set(cls, (m.get(cls) ?? 0) + 1);
        }
      refusals.set(k, m);
    }
    for (const [k, m] of refusals) {
      const c = cells.get(k)!;
      const top = [...m].sort((a, b) => b[1] - a[1])[0];
      if (top) c.refusal = `${top[0]} ×${top[1]}`;
    }
    for (const p of this.db.all<{
      symbol: string;
      tf: string;
      entry_at: number;
      exit_at: number | null;
      exit_reason: string | null;
      net: number;
      risk: number;
    }>(
      `SELECT symbol, tf, entry_at, exit_at, exit_reason, realized_pnl - fees AS net, risk_amount AS risk FROM positions WHERE bt IN (0, 2) AND scanner_id NOT LIKE 'plan:%' AND status IN ('open','closed') AND (entry_at >= ? OR exit_at >= ?)`,
      since,
      since,
    )) {
      if (!tfs.includes(p.tf)) continue;
      const c = cell(p.symbol, p.tf);
      if (p.entry_at >= since) {
        c.opened++;
        c.bins[Math.min(bins - 1, Math.floor((p.entry_at - since) / binMs))].opened++;
      }
      if (p.exit_at && p.exit_at >= since) {
        c.closes++;
        if (p.risk > 0) c.netR += p.net / p.risk;
        if (p.exit_reason === 'sl') {
          c.stops++;
          c.bins[Math.min(bins - 1, Math.floor((p.exit_at - since) / binMs))].stops++;
        }
      }
    }
    const gate = new Map(this.marketGate.today.markets.map((m) => [m.symbol, m]));
    const symbols = [...new Set([...cells.keys()].map((k) => k.split('|')[0]))];
    const markets = symbols
      .map((symbol) => ({
        symbol,
        turnoverUsd: gate.get(symbol)?.turnoverUsd ?? null,
        allowed: this.marketGate.verdict(symbol, now)?.allowed ?? null,
        atrPct: gate.get(symbol)?.atrPct ?? null,
        cells: Object.fromEntries(tfs.map((tf) => [tf, cells.get(`${symbol}|${tf}`) ?? null])),
      }))
      .sort((a, b) => (b.turnoverUsd ?? -1) - (a.turnoverUsd ?? -1));
    const totals = Object.fromEntries(
      tfs.map((tf) => {
        const t = {
          live: 0,
          shadow: 0,
          candidate: 0,
          tracked: 0,
          signals: 0,
          shadowSignals: 0,
          opened: 0,
          stops: 0,
          closes: 0,
          netR: 0,
        };
        for (const [k, c] of cells)
          if (k.endsWith(`|${tf}`)) for (const f of Object.keys(t) as Array<keyof typeof t>) t[f] += c[f];
        return [tf, t];
      }),
    );
    return {
      at: now,
      hours,
      bins,
      tfs,
      markets,
      totals,
      shadowHistoryCapped: [...cells.values()].some((c) => c.shadowHistoryCapped),
      reserve: cfg.incubator.admit.reserve ?? [],
      maxShadow: cfg.incubator.maxShadow,
    };
  }

  private incubatorUnavailable(id: string): string | null {
    const s = this.registry.get(id);
    if (!s || s.status !== 'ok') return s?.reason ?? 'scanner cannot run';
    return null; // Hidden library rows may still be intentionally allocated to research.
  }

  async incubatorView() {
    const cfg = this.config.get();
    const now = Date.now();
    const openShadow = new Map<string, number>();
    for (const p of this.shadow.openPositions()) {
      const k = `${p.scannerId}|${p.symbol}|${p.tf}`;
      openShadow.set(k, (openShadow.get(k) ?? 0) + 1);
    }
    const names = new Map(this.registry.all().map((s) => [s.id, s.name]));
    const markets = this.incubatorStore.marketsToday();
    const since14 = now - 14 * 86400_000;
    const proposedAt = proposalTimes(this.db);
    const rotation = this.incubatorStore.rotationState();
    const pairs = await mapForView(this.incubatorStore.list(), (r) => {
      const book = r.stage === 'live' || r.stage === 'demote_proposed' ? 0 : 2;
      const judged = r.stage !== 'candidate' && r.stage !== 'retired';
      const key = `${r.scannerId}|${r.symbol}|${r.tf}`;
      const trades = judged ? this.incubatorStore.trades(r.scannerId, r.symbol, r.tf, book) : [];
      const assessment =
        r.stage === 'shadow' || r.stage === 'proposed'
          ? this.incubatorStore.copyAssessment(
              r,
              cfg.incubator.mirror,
              markets.get(r.symbol)?.turnoverUsd ?? null,
              now,
            )
          : null;
      const restoration = assessment ? assessment.restoration : this.incubatorStore.restoration(r, now);
      const paperCopy = assessment?.paperCopy ?? null;
      return {
        ...r,
        rotationUntil: r.stage === 'candidate' ? (rotation.paused[r.id]?.until ?? null) : null,
        proposedAt: proposedAt.get(r.id) ?? null,
        scannerName: names.get(r.scannerId) ?? r.scannerId,
        restoration,
        paperCopy,
        collection:
          book === 2 && judged
            ? this.incubator.collectionOf(r, restoration?.startedAt ?? since14, now)
            : null,
        admissionEvidence: r.screen ? admissionEvidence(r, cfg.incubator) : null,
        stats: judged ? pairStats(trades, r.since, now) : null,
        openShadow: openShadow.get(key) ?? 0,
        // decision 104: whether the account could trade this market today, and why not
        market: markets.get(r.symbol) ?? null,
        // decision 112: what became of the cell's signals in the last 14 days, from the account's record or the shadow runner's
        funnel:
          book === 0
            ? this.incubatorStore.signalFunnel(r.scannerId, r.symbol, r.tf, since14)
            : judged
              ? this.incubator.funnelOf(key, since14)
              : null,
        lastTradeAt:
          book === 0
            ? this.incubatorStore.lastAccountEntryAt(r.scannerId, r.symbol, r.tf, r.since)
            : trades.length
              ? Math.max(...trades.map((t) => t.entryAt))
              : null,
        accountHolding: book === 0 && this.incubatorStore.accountHolds(r.scannerId, r.symbol, r.tf),
      };
    });
    return {
      automation: this.evidenceReview.view(),
      paperCopy: {
        enabled: Boolean(
          cfg.incubator.enabled && cfg.incubator.mirror?.enabled && cfg.execution.mode === 'paper',
        ),
        eligible: pairs.filter((p) => p.paperCopy?.eligible).length,
        at: now,
      },
      capacity: shadowCapacity(
        pairs.filter((r) => r.stage === 'shadow' || r.stage === 'proposed'),
        cfg.incubator,
      ),
      rotation: {
        enabled: cfg.incubator.admit.rotation?.enabled ?? false,
        maxPerDay: cfg.incubator.admit.rotation?.maxPerDay ?? 0,
        usedToday: rotation.day === Math.floor(now / 86400_000) ? rotation.used : 0,
        last: rotation.last,
      },
      enabled: cfg.incubator.enabled,
      config: cfg.incubator,
      counts: this.incubatorStore.counts(),
      fleet: livePairs(cfg).length,
      promotionsThisWeek: this.incubatorStore.promotionsSince(now - 7 * 86400_000),
      lastRun: this.db.kvGet('incubator.lastRun') ?? null,
      lastStart: this.db.kvGet('incubator.lastStart') ?? null,
      lastHunt: this.db.kvGet<any>('incubator.lastHunt') ?? null,
      runner: {
        ...this.incubator.stats,
        entries: filledEntries(this.db, 2, this.startedAt, now),
        startedAt: this.startedAt,
        active: this.incubator.active.length,
        dispatch: this.incubator.dispatchStats,
      },
      pairs,
      events: this.incubatorStore.events(100),
      // decision 157: why the candidates that passed their screen are not in the shadow book, right now
      candidates: candidateBlockers(this.incubatorStore, cfg, now, {
        needsRescreen: (id) => this.registry.get(id)?.scriptType === 'strategy',
        unavailable: (id) => this.incubatorUnavailable(id),
      }),
      lastAdmit: this.db.kvGet<any>('incubator.lastAdmit') ?? null,
    };
  }

  async incubatorDecide(
    id: number,
    action: 'approve' | 'reject' | 'demote',
    actor: string,
    note: string | null = null,
  ) {
    const setScanner = (sid: string, patch: Partial<ScannerConfig>) => {
      this.config.setScanner(sid, patch);
    };
    const r =
      action === 'approve'
        ? incubatorApprove(this.incubatorStore, this.config.get(), id, actor, setScanner)
        : action === 'demote'
          ? incubatorDemote(this.incubatorStore, this.config.get(), id, actor, setScanner, note)
          : incubatorReject(this.incubatorStore, id, actor, note);
    if (action !== 'reject') await this.onConfigChanged();
    await this.incubator.sync();
    log.info(`incubator: ${actor} ${action}d ${r.scannerId} ${r.symbol} ${r.tf} → ${r.stage}`);
    return r;
  }

  /** Re-judge shadow and live pairs now (the daily job does this too, after screening). */
  /**
   * The hunt: judge the shadow book, promote what the gate proposed when `promote.auto` is on, and
   * say what happened. Runs on the owner's click and every time the daily screen finishes.
   */
  /** Decision 157: admission alone, as often as the market gate and the timer allow; judging stays with the hunt. */
  async incubatorAdmit(actor: string): Promise<string[]> {
    const admitted = incubatorAdmitOnly(this.incubatorStore, this.config.get(), Date.now(), {
      needsRescreen: (id) => this.registry.get(id)?.scriptType === 'strategy',
      unavailable: (id) => this.incubatorUnavailable(id),
    });
    if (admitted.length) {
      await this.incubator.sync();
      this.db.kvSet('incubator.lastAdmit', { at: Date.now(), actor, admitted });
      log.info(
        `incubator: ${admitted.length} admitted to the shadow book (${actor}): ${admitted.slice(0, 5).join(', ')}${admitted.length > 5 ? ' …' : ''}`,
      );
    }
    return admitted;
  }

  incubatorEvaluate(actor: string) {
    return this.evidenceReview.run(actor);
  }

  private async performIncubatorEvaluate(actor: string) {
    const cfg = this.config.get();
    const synced = incubatorSyncLive(this.incubatorStore, cfg);
    const report = await evaluateCooperative(
      this.incubatorStore,
      cfg,
      Date.now(),
      {
        needsRescreen: (id) => this.registry.get(id)?.scriptType === 'strategy',
        unavailable: (id) => this.incubatorUnavailable(id),
      },
      () => this.config.get() === cfg,
    );
    let promoted: string[] = [],
      blocked: string[] = [];
    if (cfg.incubator.enabled && cfg.execution.mode === 'paper' && cfg.incubator.promote.auto) {
      ({ promoted, blocked } = incubatorAutoPromote(this.incubatorStore, cfg, (sid, patch) => {
        this.config.setScanner(sid, patch);
      }));
      if (promoted.length) await this.onConfigChanged();
    }
    await this.incubator.sync();
    const screen = this.db.kvGet<any>('incubator.lastRun');
    const hunt = {
      at: Date.now(),
      actor,
      screen: screen
        ? {
            at: screen.at,
            slice: screen.slice,
            runs: screen.runs,
            passed: screen.passed,
            newCandidates: screen.new,
            quarantined: screen.quarantined,
            minutes: Math.round((screen.ms ?? 0) / 60000),
          }
        : null,
      admitted: report.admitted,
      proposed: report.proposed,
      promoted,
      blocked,
      retired: report.retired,
      demoteProposed: report.demoteProposed,
      brewing: report.brewing,
      free: report.free,
      auto: Boolean(cfg.incubator.promote.auto),
    };
    this.db.kvSet('incubator.lastHunt', hunt);
    if (promoted.length || report.proposed.length || report.retired.length || report.demoteProposed.length) {
      const lines = [
        `Pair hunt (${actor})`,
        screen ? `screen: ${screen.runs} runs, ${screen.passed} passed, ${screen.new} new` : '',
        `admitted ${report.admitted.length} · proposed ${report.proposed.length} · promoted ${promoted.length} · retired ${report.retired.length}`,
        ...promoted.map((p) => `+ LIVE ${p}`),
        ...report.proposed.filter((p) => !promoted.includes(p)).map((p) => `? proposed ${p}`),
        ...blocked.map((b) => `! ${b}`),
        ...report.demoteProposed.map((p) => `- demotion proposed ${p}`),
      ].filter(Boolean);
      void this.ops.alerts.raise('incubator.hunt', lines.join('\n')).catch(() => undefined);
    }
    log.info(
      `incubator: evaluated by ${actor}: ${report.proposed.length} proposed, ${promoted.length} promoted, ${report.retired.length} retired, ${report.admitted.length} admitted, ${report.demoteProposed.length} proposed for demotion`,
    );
    return { synced, report, promoted, blocked };
  }

  async stop() {
    this.quiesce();
    await this.restoringEvidence?.catch(() => false);
    await this.candleArchive.stop();
    await this.ops.monitor.stop();
    await stopResearchTasks();
    await this.ml.stop();
    await this.refreshingReadiness;
    this.tapeAudit.stop();
    this.context.stop();
    await this.telegram.stop();
    this.pairAgents.stop();
    this.scanners.stop();
    this.boundExits.stop();
    this.validation.stop();
    const auditStopped = this.stopExecutionAudit?.();
    this.screenQueue.stop();
    this.incubator.stop();
    this.executor?.stop();
    if (this.entryStateTimer) {
      clearTimeout(this.entryStateTimer);
      this.entryStateTimer = null;
    }
    if (this.marketTimer) clearInterval(this.marketTimer);
    if (this.moverTimer) clearInterval(this.moverTimer);
    if (this.huntTimer) clearInterval(this.huntTimer);
    this.feed.stop();
    await this.pool.stop();
    await Promise.all([this.scanners.drain(), this.incubator.drain(), this.validation.service.drain()]);
    await auditStopped;
    this.subscriptions.detach();
  }
}

export type { AppConfig };
