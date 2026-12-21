import { timeDbOperation } from '../dbTiming.ts';
import { FundingJournal } from './fundingJournal.ts';
import { MonitorRuntime } from '../research/monitorRuntime.ts';
import { FocusedReplay, EXIT_STUDY_SYMBOLS } from '../research/focusedReplay.ts';
import path from 'node:path';
import { PaperExitPump } from './paperExitPump.ts';
import { ExecutionTiming } from './executionTiming.ts';
import { installMaintenanceIndexes } from './maintenanceIndexes.ts';
import { initChartReceipts } from '../scanners/chartReceipts.ts';
import { AccountAudit } from './accountAudit.ts';
import { AccountObserver } from '../connections/observer.ts';
import { DepthRecorder } from './depthRecorder.ts';
import { DepthWriter } from './depthWriter.ts';
import { repoSha } from '../paper/fingerprint.ts';
import { OrderFlowStore, FLOW_SETTLE_MS } from '../orderflow/store.ts';
import { TF_SECONDS, DATA_DIR } from '../config.ts';
import { fundingAssessment } from '../paper/fundingGuard.ts';
import { depthFill } from '../paper/entryExecution.ts';
/**
 * Composition helpers for the phase 2/3/5 modules so app.ts only needs a couple of calls:
 * feed channels → paper engine (tape, mark, funding), the funding scheduler, risk ticks and
 * pending-entry housekeeping.
 */
import { TradingStatus } from '../delta/tradingStatus.ts';
import { toMs, isExecutableTrade } from '../delta/ws.ts';
import { wireExecutionReplay } from './replayCapture.ts';
import { priceTimeRefusal } from './observationTime.ts';
import { tradeRefusal } from './tradeFreshness.ts';
import type { App } from '../app.ts';
import type { WsFunding, WsMark, WsTrade } from '../delta/ws.ts';
import { logger } from '../log.ts';

const log = logger.scoped('realtime');
const TICK_MS = 5000;

/** Coalesce refreshes, retaining one fresh pass after a reconnect or maintenance recovery. */
export function wireTradingStatus(
  app: Pick<App, 'feed' | 'rest' | 'executionLoops'>,
  status: TradingStatus,
): () => void {
  let running = false,
    requested = false,
    fresh = false,
    stopped = false;
  const refresh = async (recovery = false) => {
    if (stopped) return;
    requested = true;
    fresh ||= recovery;
    if (running) return;
    running = true;
    try {
      do {
        requested = false;
        const forceFresh = fresh;
        fresh = false;
        const generation = status.generation,
          at = Date.now();
        try {
          const products = await (forceFresh ? app.rest.revalidateProducts() : app.rest.products(true));
          if (!stopped)
            for (const p of products.values())
              status.product(p.symbol, p.trading_status ?? 'unknown', at, generation);
        } catch (e: any) {
          log.warn(`exchange product-status refresh failed: ${e?.message ?? e}`);
        }
      } while (requested && !stopped);
    } finally {
      running = false;
    }
  };
  const connection = ({ connected }: { connected: boolean }) => {
    status.connection(connected);
    if (connected) void refresh(true);
    else requested = false;
  };
  const system = (m: any) => {
    if (
      status.systemUpdate(
        String(m.status ?? ''),
        toMs(m.timestamp ?? m.ts),
        Date.now(),
        String(m.event ?? ''),
      )
    )
      void refresh(true);
    log.info(`exchange system status ${m.status} (${m.event ?? 'update'})`);
  };
  const product = (m: any) =>
    status.product(
      String(m.product?.symbol ?? ''),
      String(m.product?.trading_status ?? ''),
      toMs(m.timestamp ?? m.ts),
    );
  app.feed.on('status', connection);
  app.feed.on('system_status', system);
  app.feed.on('product_updates', product);
  const stopTimer = deferLoop(
    app,
    () => {
      if (app.feed.connected) void refresh();
    },
    60_000,
  );
  return () => {
    stopped = true;
    stopTimer();
    app.feed.off('status', connection);
    app.feed.off('system_status', system);
    app.feed.off('product_updates', product);
  };
}

/** Register a timer that does not run until {@link App.startExecutionLoops}. */
export function deferLoop(
  app: { executionLoops?: Array<() => ReturnType<typeof setInterval>> },
  fn: () => void,
  ms: number,
): () => void {
  let timer: ReturnType<typeof setInterval> | null = null;
  (app.executionLoops ??= []).push(() => {
    if (!timer) {
      timer = setInterval(fn, ms);
      timer.unref?.();
    }
    return timer;
  });
  return () => {
    if (timer) clearInterval(timer);
    timer = null;
  };
}

/** Keep a healthy ETH Paper subscription continuous across diagnostic retention.
 * A missing or stale stream still gets the original resubscription recovery. */
export function refreshDiagnosticDepth(
  app: Pick<App, 'config' | 'ethScalpingOnly' | 'paper' | 'depthRecorder' | 'feed'>,
  now = Date.now(),
) {
  const depth = app.depthRecorder;
  const c = app.config.get();
  const ethPaper =
    app.ethScalpingOnly &&
    c.runtimeProfile === 'eth-scalping' &&
    c.execution.mode === 'paper' &&
    c.execution.allowProduction === false &&
    c.symbols.length === 1 &&
    c.symbols[0] === 'ETHUSD' &&
    app.paper.book === 0;
  const refresh = depth.symbols.filter((symbol) => {
    if (ethPaper && symbol === 'ETHUSD') {
      const top = depth.bookAt(symbol, now, 1000, 1);
      if (top?.bids.length && top.asks.length) {
        depth.requestTapeSnapshot(symbol);
        return false;
      }
    }
    return true;
  });
  if (refresh.length) {
    app.feed.unsubscribe('ob_updates', refresh);
    app.feed.subscribe('ob_updates', refresh);
  }
}

/** Attach feed listeners in the constructor. Periodic work starts only from {@link App.start}. */
export function wireRealtime(app: App): void {
  // The incubator's shadow book gets exactly the same market data as the live book, so its evidence
  // describes the same fills, liquidation and funding a promoted pair would see.
  const books = [app.paper, app.shadow];
  let schedulerTask: Promise<void> | null = null,
    schedulerStopped = false;
  const timing = (app.executionTiming = new ExecutionTiming(app.db));
  try {
    initChartReceipts(app.db);
  } catch {
    log.warn('chart receipt indexes unavailable');
  }
  app.scanners.observeTiming = (run) => timing.recordScan(run);
  app.db.observeOperation = (run) => timing.recordOperation(run);
  const stopLiveCalendar = deferLoop(
    app,
    () => {
      app.pool.setLivePeriods(() => {
        if (app.config.get().execution.mode !== 'paper') return [];
        const cfg = app.config.get();
        return [
          ...new Set(
            Object.entries(cfg.scanners)
              .filter(([id, sc]) => sc.enabled && !sc.hidden && app.registry.get(id)?.status === 'ok')
              .flatMap(([id]) => app.scanners.timeframesFor(id)),
          ),
        ].map((tf) => (TF_SECONDS[tf] ?? 0) * 1000);
      });
      stopLiveCalendar();
    },
    1,
  );
  for (const b of books) b.causalExits = app.config.get().execution.mode === 'paper';
  // Freeze the deployable quantity at entry; shadow's research purse must not
  // consume fictitious millions of dollars of depth or change size at exit.
  app.shadow.exitQuantity = (p, market) =>
    app.paper.previewDepthQuantity({
      scannerId: p.scannerId,
      symbol: p.symbol,
      tf: p.tf,
      price: p.entryPrice,
      sl: p.slOriginal!,
      at: p.entryAt,
      market,
      maker: p.fills[0]?.liquidity === 'maker',
    });
  const exitPump = new PaperExitPump({
    pending: () =>
      books.flatMap((b) => b.pendingExits()).sort((a, b) => a.ready_at - b.ready_at || a.id - b.id),
    paperExposure: () => app.paper.openPositions().length > 0,
    cached: (symbol, readyAt, at) => {
      const book = app.depthRecorder?.bookAt(symbol, at, 1000);
      if (!book || book.receivedAt < readyAt || (app.ethScalpingOnly && book.exchangeAt < readyAt))
        return null;
      return book;
    },
    observe: (event) => {
      timing.record(event);
      if (event.kind === 'loop-delay')
        app.replayArchive?.record('*', 'processing_gap', event, event.at, 'exit-pump');
    },
    fetch: async (symbol, readyAt) => {
      const book = await readPaperExitBook(app, symbol, readyAt);
      return book;
    },
    apply: (symbol, book, at) => {
      // Retain exactly the observation offered to settlement; no extra fetch or backdating.
      if (book) app.replayArchive?.record(symbol, 'exit_depth', book, at, 'paper-exit-depth');
      for (const b of books) b.settleExits(symbol, book, at);
    },
    applyEthPaper: app.ethScalpingOnly
      ? (book, at) => {
          const c = app.config.get();
          if (
            c.runtimeProfile !== 'eth-scalping' ||
            c.execution.mode !== 'paper' ||
            c.execution.allowProduction !== false ||
            app.paper.book !== 0 ||
            c.symbols.length !== 1 ||
            c.symbols[0] !== 'ETHUSD'
          )
            return;
          app.replayArchive?.record('ETHUSD', 'exit_depth', book, at, 'paper-exit-depth');
          app.paper.settleExits('ETHUSD', book, at);
        }
      : undefined,
  });
  const stopExit = deferLoop(app, () => exitPump.tick(), 100);
  const flow = (app.orderFlow = new OrderFlowStore(app.db, app.ethScalpingOnly ? ['ETHUSD'] : undefined));
  app.feed.subscribe('all_trades', flow.symbols);
  app.pool.footprintLoader = async (job) => {
    const end = (job.bars.at(-1)?.time ?? 0) + (TF_SECONDS[job.tf] ?? 900) * 1000;
    const wait = end + FLOW_SETTLE_MS - Date.now();
    // Wait outside the workers only for a just-closed bar. Historical runs never wait;
    // malformed future jobs cannot reserve a worker or an unbounded timer.
    if (wait > 0 && wait <= FLOW_SETTLE_MS) await new Promise((resolve) => setTimeout(resolve, wait));
    flow.flush();
    return flow.minutes(job.symbol, job.bars[0]?.time ?? 0, end);
  };
  const funding = (app.fundingJournal = new FundingJournal(app.db));
  const audit = (app.accountAudit = new AccountAudit(app.db));
  app.accountObserver = new AccountObserver(app.db, app.deltaConnection);
  const depth = (app.depthRecorder = new DepthRecorder(app.db, undefined, (symbol) => {
    app.feed.unsubscribe('ob_updates', [symbol]);
    app.feed.subscribe('ob_updates', [symbol]);
  }));
  depth.disconnect();
  const replay = (app.replayArchive = new FocusedReplay(
    { dir: path.join(DATA_DIR, 'replay') },
    app.ethScalpingOnly,
  ));
  const stopReplayCapture = wireExecutionReplay({ feed: app.feed, candles: app.candles, depth, replay });
  if (app.ethScalpingOnly)
    replay.record(
      'ETHUSD',
      'capture_version',
      { revision: repoSha(), profile: 'eth-scalping', targetFillModel: 'shared-print-v1' },
      Date.now(),
      'execution-feed',
    );
  app.tradeMonitor = new MonitorRuntime(app, app.advisoryFeedFactory);
  installMaintenanceIndexes(app.db);
  app.tradeMonitor.depth.recorder.setCapture((symbol, kind, payload, at) => {
    replay.record(symbol, kind, payload, at, 'advisory-depth');
    if ((kind === 'snapshot' || kind === 'update') && app.shadow.needsMakerBook(symbol, at, 'tick-depth-v2'))
      app.shadow.observeMakerBook(
        symbol,
        app.tradeMonitor.depth.recorder.bookAt(symbol, at, 1000),
        at,
        'tick-depth-v2',
      );
  });
  for (const b of books)
    b.makerFillBook = (symbol, at, model) =>
      model === 'tick-depth-v2' && b === app.shadow
        ? app.tradeMonitor.depth.recorder.bookAt(symbol, at, 1000)
        : depth.bookAt(symbol, at, 1000);
  app.feed.on('depth', (m: unknown, at = Date.now()) => {
    depth.onDepth(m, at);
    const packet = m as { sy?: string; symbol?: string } | null;
    const symbol = String(packet?.sy ?? packet?.symbol ?? '');
    if (app.paper.needsMakerBook(symbol, at, 'tick-depth-v1'))
      app.paper.observeMakerBook(symbol, depth.bookAt(symbol, at, 1000), at, 'tick-depth-v1');
    if (symbol === 'ETHUSD' && app.ethScalpingOnly) exitPump.onEthDepth(at);
    // The SOL research arm retains its own post-only arrival path.
    if (symbol === 'SOLUSD')
      app.shadow.observeMakerBook(symbol, depth.bookAt(symbol, at, 1000), at, 'tick-depth-v1');
  });
  let auditing = false,
    staging = false;
  const stopAudit = deferLoop(
    app,
    () => {
      if (auditing || !app.executor) return;
      auditing = true;
      void audit
        .sync(app.executor.transport)
        .catch((e) => log.warn(`account history audit: ${e.message}`))
        .finally(() => {
          auditing = false;
        });
    },
    60_000,
  );
  const stopHistory = deferLoop(
    app,
    () => {
      if (staging) return;
      staging = true;
      void funding
        .stageHistory(app.rest)
        .catch((e) => log.warn(`funding history audit: ${e.message}`))
        .finally(() => {
          staging = false;
        });
      refreshDiagnosticDepth(app);
    },
    600_000,
  );
  const depthWriter = app.ethScalpingOnly && app.db.file !== ':memory:' ? new DepthWriter(app.db) : undefined;
  let depthTask: Promise<void> | undefined;
  const stopDepth = deferLoop(
    app,
    () => {
      void replay.flush();
      timeDbOperation(app.db.observeOperation, 'MAINTENANCE closed_samples', () =>
        app.ml.recoverClosedSamples(),
      );
      timeDbOperation(app.db.observeOperation, 'MAINTENANCE timing_flush', () => timing.flush());
      if (depthTask) return;
      depthTask = (async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        try {
          timeDbOperation(app.db.observeOperation, 'MAINTENANCE flow_flush', () => flow.flush());
        } catch (e: any) {
          log.warn(`order flow: ${e.message}`);
        }
        if (schedulerStopped) return;
        await new Promise<void>((resolve) => setImmediate(resolve));
        try {
          await depth.flushCooperative(Date.now(), depthWriter);
        } catch (e: any) {
          log.warn(`depth audit: ${e.message}`);
        }
      })().finally(() => {
        depthTask = undefined;
      });
    },
    5000,
  );
  app.stopExecutionAudit = async () => {
    schedulerStopped = true;
    app.tradeMonitor.stop();
    exitPump.stop();
    stopExit();
    app.accountObserver.stop();
    stopStatus();
    for (const stop of [stopAudit, stopHistory, stopDepth, stopScheduler, stopLiveCalendar]) stop();
    await schedulerTask;
    await depthTask;
    await depth.drained();
    depth.disconnect();
    try {
      await depth.flushCooperative(Date.now(), depthWriter);
    } catch (e: any) {
      log.warn(`depth shutdown flush: ${e.message}`);
    } finally {
      await depthWriter?.close();
    }
    try {
      flow.connection(false);
    } catch (e: any) {
      log.warn(`audit shutdown flush: ${e.message}`);
    }
    app.scanners.observeTiming = undefined;
    app.db.observeOperation = undefined;
    timing.flush();
    stopReplayCapture();
    await replay.close();
  };
  const status = app.exchangeStatus ?? new TradingStatus();
  const stopStatus = wireTradingStatus(app, status);
  for (const b of books) b.entryBlock = (symbol, at) => app.runtime?.entryBlock ?? status.block(symbol, at);
  app.db.run(
    'CREATE TABLE IF NOT EXISTS funding_guard_blocks (symbol TEXT PRIMARY KEY, until_at INTEGER NOT NULL)',
  );
  for (const b of books)
    b.fundingEntryBlock = (symbol, side, tf, notional, risk, at) => {
      if (!app.config.get().paper.fundingGuard?.enabled) return null;
      if (
        (app.db.get<{ until_at: number }>('SELECT until_at FROM funding_guard_blocks WHERE symbol=?', symbol)
          ?.until_at ?? 0) > at
      )
        return 'funding guard: awaiting settlement after protective exit';
      const a = fundingAssessment(
        app.marks.funding(symbol),
        app.config.get().paper,
        side,
        tf,
        notional,
        risk,
        at,
      );
      return a.trigger
        ? `funding guard: next payment ${a.costR!.toFixed(3)}R exceeds ${a.limitR}R budget`
        : null;
    };
  app.feed.on('status', ({ connected }: { connected: boolean }) => {
    try {
      flow.connection(connected);
      if (!app.ethScalpingOnly) app.tradeMonitor.intrabarFlow.connection(connected);
    } catch (e: any) {
      log.warn(`order flow connection: ${e.message}`);
    }
    if (!connected) {
      replay.record(
        '*',
        'gap',
        { reason: 'execution feed disconnected; trades/marks/funding unavailable' },
        Date.now(),
        'execution-feed',
      );
      depth.disconnect();
      app.marks.invalidateQuotes();
    }
  });
  app.feed.on('quote', (q) => {
    replay.record(q.symbol, 'quote', q, Date.now(), 'execution-feed');
    app.marks.onWsQuote(q);
  });
  app.feed.on('quoteGap', ({ symbols, at }: { symbols: string[]; at?: number }) => {
    for (const symbol of symbols)
      replay.record(
        symbol,
        'quote_gap',
        { reason: 'L1 unavailable; cached quote invalidated' },
        at ?? Date.now(),
        'execution-feed',
      );
    app.marks.invalidateQuotes(symbols);
  });
  // Depth observation is deliberately asynchronous and labelled post-entry; it never changes an entry.
  const queue: Array<{ id: number; symbol: string; side: 'long' | 'short'; qty: number; entryAt: number }> =
    [];
  let busy = 0;
  const drain = () => {
    while (busy < 2 && queue.length) {
      const p = queue.shift()!;
      busy++;
      void (async () => {
        try {
          const book = await app.rest.orderbook(p.symbol, 25),
            at = Date.now();
          const d = depthFill(p.side === 'long' ? book.sell : book.buy, p.qty, p.side);
          app.db.run(
            'UPDATE entry_execution SET depth_state=?,depth_at=?,depth_lag_ms=?,depth_vwap=?,depth_impact_bps=?,depth_coverage=? WHERE position_id=?',
            d.coverage >= 1 ? 'complete' : 'incomplete',
            at,
            at - p.entryAt,
            d.vwap,
            d.impactBps,
            d.coverage,
            p.id,
          );
        } catch (e: any) {
          app.db.run(
            'UPDATE entry_execution SET depth_state=?,depth_error=? WHERE position_id=?',
            'error',
            String(e?.message ?? e).slice(0, 200),
            p.id,
          );
        } finally {
          busy--;
          drain();
        }
      })().catch((e) => log.warn(`entry depth audit failed: ${e?.message ?? e}`));
    }
  };
  for (const engine of books)
    engine.on('position', (e: any) => {
      if (e.type === 'closed') {
        if (app.ethScalpingOnly) subscribeRealtime(app);
        else app.tradeMonitor.captureClosed(e.position, engine.book);
      }
      if (e.type !== 'opened') return;
      if (engine.book === 0) syncExecutionDepth(app);
      if (!app.ethScalpingOnly) app.tradeMonitor.captureEntry(e.position, engine.book);
      if (queue.length >= 100) {
        app.db.run(
          'UPDATE entry_execution SET depth_state=? WHERE position_id=?',
          'skipped queue full',
          e.position.id,
        );
        return;
      }
      const p = e.position;
      queue.push({ id: p.id, symbol: p.symbol, side: p.side, qty: p.qty, entryAt: p.entryAt });
      drain();
    });
  for (const b of books) b.quotes = app.marks; // spread-crossing fills (paper.useSpread)
  // decision 190: the audit sees each print before the books do, so the print that fills a limit is counted as its through
  app.feed.on('trade', (t: WsTrade) => {
    const receivedAt = t.receivedAt ?? Date.now();
    depth.onTrade(t, receivedAt);
    replay.record(t.symbol, 'trade', t, receivedAt, 'execution-feed');
    if (isExecutableTrade(t, receivedAt)) {
      app.tapeAudit.onTrade(t);
      for (const b of books) b.onTrade(t.symbol, t.price, t.qty, t.timeMs, receivedAt, t.id, t.aggressor);
    } else
      replay.record(
        t.symbol,
        'trade_rejected',
        { reason: tradeRefusal(t, receivedAt), eventAt: t.timeMs, ageMs: receivedAt - t.timeMs },
        receivedAt,
        'execution-feed',
      );
    try {
      flow.onTrade(t);
      if (!app.ethScalpingOnly) app.tradeMonitor.intrabarFlow.onTrade(t, receivedAt);
    } catch (e: any) {
      log.warn(`order flow print: ${e.message}`);
    }
  });
  app.feed.on('mark', (m: WsMark) => {
    const receivedAt = m.receivedAt ?? Date.now();
    replay.record(m.symbol, 'mark', m, receivedAt, 'execution-feed');
    const reason = priceTimeRefusal(m.timeMs, receivedAt);
    if (reason) {
      replay.record(m.symbol, 'mark_rejected', { reason, eventAt: m.timeMs }, receivedAt, 'execution-feed');
      return;
    }
    funding.mark(m);
    app.marks.onWsMark(m);
    for (const b of books) b.onMarkPrice(m.symbol, m.markPrice, m.timeMs, receivedAt);
  });
  app.feed.on('funding', (f: WsFunding) => {
    replay.record(f.symbol, 'funding', f, Date.now(), 'execution-feed');
    funding.observe(f);
    app.marks.onWsFunding(f);
  });
  const stopScheduler = deferLoop(
    app,
    () => {
      if (schedulerStopped || schedulerTask) return;
      schedulerTask = (async () => {
        try {
          await funding.settleCooperatively(
            Date.now(),
            (...args) => {
              app.shadow.reconcileFunding(...args);
            },
            {
              stopped: () => schedulerStopped,
              priority: (...args) => {
                app.paper.reconcileFunding(...args);
              },
            },
          );
          if (schedulerStopped) return;
          const now = Date.now();
          // Settle overdue charges first: never backdate an avoidance exit after settlement.
          if (!app.executor)
            for (const b of books)
              for (const p of b.openPositions()) {
                const mark = app.marks.mark(p.symbol);
                if (!(mark && mark > 0)) continue;
                const a = fundingAssessment(
                  app.marks.funding(p.symbol),
                  app.config.get().paper,
                  p.side,
                  p.tf,
                  p.qtyOpen * p.contractValue * mark,
                  p.riskAmount,
                  now,
                );
                if (a.trigger && b.closeForFunding(p.id, now))
                  app.db.run(
                    'INSERT INTO funding_guard_blocks(symbol,until_at) VALUES(?,?) ON CONFLICT(symbol) DO UPDATE SET until_at=max(until_at,excluded.until_at)',
                    p.symbol,
                    a.nextAt! + 1000,
                  );
              }
          for (const b of books)
            for (const symbol of new Set(b.pendingEntries().map((p) => p.symbol)))
              void b.prepareEntryDepth?.(symbol);
          for (const b of books) b.housekeeping(now);
          app.risk.tick(now);
        } catch (e: any) {
          log.warn(`scheduler step failed: ${e?.message ?? e}`);
        }
      })().finally(() => {
        schedulerTask = null;
      });
    },
    TICK_MS,
  );
}

/** Subscribe the tape / mark / funding channels for the scanned symbols plus anything with an open position. */
export function subscribeRealtime(app: App): void {
  // A paper allocation can be outside the global universe and the shadow runner.
  // Subscribe before its first order: candles alone cannot price a quoted entry.
  const symbols = [
    ...new Set([
      ...app.resolvedSymbols,
      ...app.scanners.requiredSeries().map((p) => p.symbol),
      ...app.paper.openPositions().map((p) => p.symbol),
      ...app.shadow.openPositions().map((p) => p.symbol),
      ...app.paper.pendingEntries().map((p) => p.symbol),
      ...app.shadow.pendingEntries().map((p) => p.symbol),
      ...(app.ethScalpingOnly ? [] : [...app.incubator.symbols(), ...EXIT_STUDY_SYMBOLS]),
    ]),
  ];
  syncExecutionDepth(app);
  if (!symbols.length) return;
  const kept = new Set(symbols);
  const subscriptions = {
    'v2/ticker': symbols,
    ob_l1: symbols,
    all_trades: [...new Set([...symbols, ...app.orderFlow.symbols])],
    mark_price: symbols,
    funding_rate: symbols,
  };
  for (const [channel, requested] of Object.entries(subscriptions)) {
    if (app.ethScalpingOnly) {
      const removed = app.feed.subscriptions
        .filter((entry) => entry.endsWith(`:${channel}`))
        .map((entry) => entry.slice(0, -(channel.length + 1)))
        .filter((symbol) => !kept.has(symbol));
      if (removed.length) app.feed.unsubscribe(channel, removed);
    }
    app.feed.subscribe(channel, requested);
  }
  if (app.ethScalpingOnly) {
    // A legacy position keeps its candles until its own exits no longer need them.
    for (const series of app.candles.tracked())
      if (!kept.has(series.symbol)) app.candles.untrack(series.symbol, series.tf);
  } else app.tradeMonitor?.setSymbols(symbols);
}

/** Warm the existing verified execution stream for account allocations and
 * exposure, rather than depending on a successful REST call after a stop hits.
 * Delta's 100-symbol/socket limit is a feed bound, never a trading/risk rule. */
export function syncExecutionDepth(
  app: Pick<App, 'paper' | 'scanners' | 'depthRecorder' | 'feed'> &
    Partial<Pick<App, 'shadow' | 'ethScalpingOnly'>>,
) {
  const requested = [
    ...new Set([
      ...app.paper.openPositions().map((p) => p.symbol),
      ...app.paper.pendingEntries().map((p) => p.symbol),
      ...(app.ethScalpingOnly
        ? ['ETHUSD', ...(app.shadow?.openPositions().map((p) => p.symbol) ?? [])]
        : ['BTCUSD', 'ETHUSD', 'SOLUSD']),
      ...app.scanners.requiredSeries().map((p) => p.symbol),
    ]),
  ];
  const symbols = requested.slice(0, 100),
    old = [...app.depthRecorder.symbols];
  const removed = old.filter((s) => !symbols.includes(s));
  if (removed.length) app.feed.unsubscribe('ob_updates', removed);
  app.depthRecorder.setSymbols(symbols);
  app.feed.subscribe('ob_updates', symbols);
  if (requested.length > 100)
    log.warn('execution depth subscription full; remaining account markets retain fresh REST exits');
}

/** Prefer the verified stream retained for account markets; REST supplies missing books.
 * Neither source may backdate an observation across the simulated order's arrival.
 */
export async function readPaperExitBook(
  app: Pick<App, 'rest' | 'depthRecorder'> & { ethScalpingOnly?: boolean },
  symbol: string,
  readyAt: number,
  now: () => number = () => Date.now(),
) {
  const cached = app.depthRecorder?.bookAt(symbol, now(), 1000);
  if (cached && cached.receivedAt >= readyAt && (!app.ethScalpingOnly || cached.exchangeAt >= readyAt))
    return { ...cached, source: 'l2-websocket' };
  const requestedAt = now();
  const raw = await app.rest.orderbook(symbol, 100, { retries: 0, timeoutMs: 2000 });
  return {
    ...(app.ethScalpingOnly ? { requestedAt } : {}),
    receivedAt: now(),
    exchangeAt: toMs(raw.timestamp ?? raw.last_updated_at, 0),
    source: 'l2-rest',
    bids: raw.buy.map((x) => ({ price: Number(x.price), size: Number(x.size) })),
    asks: raw.sell.map((x) => ({ price: Number(x.price), size: Number(x.size) })),
  };
}
