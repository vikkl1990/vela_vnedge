import { unpackSetups } from './willyMirror.ts';
import path from 'node:path';
import { logger } from '../log.ts';
import { repoSha } from '../paper/fingerprint.ts';
import { App } from '../app.ts';
import { Db } from '../db.ts';
import { DepthRecorder } from '../execution/depthRecorder.ts';
import { DeltaFeed } from '../delta/ws.ts';
import { ReadReplay } from './readReplay.ts';
import { EngineClient, unavailable } from './client.ts';
import type { EngineFrame } from './protocol.ts';
import { priceTimeRefusal } from '../execution/observationTime.ts';

/** Replace references to the discarded construction store, never a live writer handle. */
function bindReadOnly(root: object, from: Db, to: Db) {
  const seen = new WeakSet<object>();
  const visit = (o: any) => {
    if (!o || typeof o !== 'object' || seen.has(o) || o === to || ArrayBuffer.isView(o)) return;
    seen.add(o);
    if (o instanceof Map) {
      for (const [k, v] of o) {
        if (v === from) o.set(k, to);
        else visit(v);
      }
      return;
    }
    if (o instanceof Set) {
      for (const v of o) visit(v);
      return;
    }
    for (const [key, d] of Object.entries(Object.getOwnPropertyDescriptors(o))) {
      if (!('value' in d)) continue;
      if (d.value === from) {
        if (!d.writable) throw Error(`immutable database binding: ${key}`);
        o[key] = to;
      } else visit(d.value);
    }
  };
  visit(root);
}

/** Builds a passive reporting projection. Constructors only see a disposable in-memory
 * schema; all producers are drained/detached before the real journal is attached read-only.
 * It can never start execution, recover a pending order or install evidence. */
export async function createReadModel(dataDir: string, client: EngineClient, bootstrap: any) {
  const scratch = new Db(':memory:');
  const feed = new DeltaFeed();
  feed.start = () => {
    throw Error('reporting process cannot start a market feed');
  };
  const app = new App({ db: scratch, feed });
  await app.stop();
  if (app.paper.openPositions().length || app.shadow.openPositions().length)
    throw Error('reporting bootstrap acquired positions');
  const db = new Db(path.join(dataDir, 'vnedge.db'), { readOnly: true });
  bindReadOnly(app, scratch, db);
  scratch.db.close();
  let config = bootstrap.config,
    configRevision = bootstrap.revision,
    generation = bootstrap.generation;
  let configLoading: Promise<void> | null = null;
  const build = repoSha();
  const x = app as any;
  app.config.get = () => config;
  let lastPacket: unknown;
  let unpacked: ReturnType<typeof unpackSetups>;
  app.ethSetupSnapshot = () => {
    if (!client.fresh) return;
    const packet = client.state?.ethSetups;
    if (packet !== lastPacket) {
      lastPacket = packet;
      unpacked = unpackSetups(packet);
    }
    return unpacked;
  };
  app.config.status = () =>
    client.state?.configStatus ?? { valid: false, error: 'execution mirror unavailable' };
  (app.config as any).save = () => {
    throw Error('reporting process cannot save trading configuration');
  };
  (app.rest as any).productCache = new Map((bootstrap.products ?? []).map((p: any) => [p.symbol, p]));
  (app.rest as any).productCacheAt = Date.now();
  app.deltaConnection.observationRevision = () => bootstrap.connectionRevision;
  const depth = new DepthRecorder(db, [], () => {}, false),
    advisoryDepth = new DepthRecorder(db, [], () => {}, false);
  x.depthRecorder = depth;
  (app.tradeMonitor.depth as any).recorder = advisoryDepth;
  const originalEntryStatus = app.scanners.entryCoordinator.status.bind(app.scanners.entryCoordinator);
  const replay = new ReadReplay(path.join(dataDir, 'replay'));
  x.replayArchive = replay;
  const originalHealth = app.health.bind(app);
  const windowVersions = new Map<string, string>();
  let windowTask: Promise<void> | null = null;
  let closed = false;
  let onEvent: ((data: any) => void) | undefined;
  let lastEthTick = 0;
  const logs: any[] = bootstrap.logs ?? [];
  let changedAt = -1;
  let refreshedAt = 0;
  const state = () => {
    client.assertFresh();
    return client.state;
  };
  app.health = () => {
    const h = originalHealth();
    return {
      ...h,
      status: client.fresh && (!client.state?.build || client.state.build === build) ? h.status : 'degraded',
      runtime: client.state?.runtime ?? { state: 'failed', reason: 'Execution mirror disconnected' },
      apiIsolation: {
        role: 'reporting',
        readOnly: true,
        engineFresh: client.fresh,
        engineAt: client.lastStateAt,
        generation: client.state?.apiMirror?.generation ?? null,
        ...client.state?.apiMirror,
        windowsReady: windowVersions.size,
        windowsExpected: client.state?.candleStatus?.length ?? 0,
      },
    };
  };
  app.ops.status = () => ({
    ...client.state?.ops,
    apiIsolation: { readOnly: true, engineFresh: client.fresh, engineAt: client.lastStateAt },
  });
  // Readiness must use execution's configured delivery channel, never the credential-free
  // disposable composition's empty alert transport.
  Object.defineProperty(app.ops.alerts, 'configured', {
    configurable: true,
    get: () => client.state?.ops?.alerts?.configured ?? false,
  });
  const initialAlertsStatus = app.ops.alerts.status.bind(app.ops.alerts);
  app.ops.alerts.status = () => client.state?.ops?.alerts ?? initialAlertsStatus();
  const initialMonitor = app.ops.monitor.state;
  Object.defineProperty(app.ops.monitor, 'state', {
    configurable: true,
    get: () => client.state?.ops?.ops?.monitor ?? initialMonitor,
  });
  const initialBackupStatus = app.ops.backups.status.bind(app.ops.backups);
  app.ops.backups.status = () => client.state?.ops?.ops?.backup ?? initialBackupStatus();
  app.exchangeStatus.snapshot = () =>
    client.state?.exchange ?? { connected: false, system: null, productsKnown: 0 };
  Object.defineProperty(app.pool, 'stats', {
    get: () => client.state?.pool ?? { size: 0, busy: 0, queued: 0 },
  });
  Object.defineProperty(app.candleArchive, 'status', {
    get: () => client.state?.candleArchive ?? { ready: false },
  });
  app.candles.integrity = () => client.state?.integrity ?? {};
  // Source clocks are retained. A stalled consumer must never make an old quote/depth fresh.
  client.onFrame = (f: EngineFrame) => {
    if (f.kind === 'invalidate') {
      app.marks.invalidateQuotes();
      app.depthRecorder.disconnect(f.at);
      advisoryDepth.disconnect(f.at);
      windowVersions.clear();
      return;
    }
    const d = f.data;
    if (f.kind === 'price') {
      app.paper.setMark(d.symbol, d.price);
      app.shadow.setMark(d.symbol, d.price);
      if (
        app.ethScalpingOnly &&
        d.symbol === 'ETHUSD' &&
        d.price > 0 &&
        d.at - lastEthTick >= 250 &&
        !priceTimeRefusal(d.at, Date.now())
      ) {
        lastEthTick = d.at;
        onEvent?.({ event: 'tick', data: { symbol: d.symbol, price: d.price, time: d.at } });
      }
    }
    if (f.kind === 'quote') app.marks.onWsQuote(d);
    if (f.kind === 'funding') app.marks.onWsFunding(d);
    if (f.kind === 'candle') {
      app.candles.mirrorReadModelBar(d.symbol, d.tf, d.bar);
      app.candles.emit('bar', d);
    }
    if (f.kind === 'depth') {
      const recorder = d.feed === 'advisory' ? advisoryDepth : app.depthRecorder;
      if (['snapshot', 'update', 'checkpoint'].includes(d.kind)) recorder.onDepth(d.payload, d.at);
      else if (d.kind === 'gap') recorder.invalidateSymbols([d.symbol], d.at);
    }
    if (f.kind === 'state') {
      x.startedAt = d.startedAt;
      x.resolvedSymbols = d.resolvedSymbols;
      x.lastError = d.lastError;
      Object.assign(app.runtime, d.runtime);
      for (const key of ['connected', 'endpoint', 'lastTickAt', 'subscriptions'])
        Object.defineProperty(app.feed, key, { configurable: true, get: () => client.state?.feed?.[key] });
      Object.assign(app.incubator.stats, d.shadow.stats);
      Object.defineProperty(app.incubator, 'dispatchStats', {
        configurable: true,
        get: () => client.state?.shadow.dispatch,
      });
      app.evidenceReview.view = () => client.state?.evidenceReview;
      Object.defineProperty(app.marketGate, 'today', {
        configurable: true,
        get: () => client.state?.marketToday,
      });
      Object.defineProperty(app.entryDepth, 'stats', {
        configurable: true,
        get: () => client.state?.entryDepth,
      });
      app.scanners.entryCoordinator.status = () => ({
        ...originalEntryStatus(),
        ...client.state?.entryCoordinator,
      });
      Object.defineProperty(app.scanners.recovery, 'counts', {
        configurable: true,
        get: () => client.state?.recovery,
      });
      app.depthRecorder.setSymbols(d.depthSymbols ?? []);
      advisoryDepth.setSymbols(d.monitoring.symbols ?? []);
      replay.setStatus(d.replay);
      (app.tradeMonitor as any).markets = new Map(d.monitoring.markets);
      (app.tradeMonitor as any).symbols = d.monitoring.symbols;
      (app.tradeMonitor as any).lastTick = d.monitoring.lastTick;
      app.tradeMonitor.depth.summary = () => client.state?.monitoring.depth;
    }
    // Existing SSE handlers may broadcast visual bar/quote changes; no engine listener remains.
    // Event hints invalidate dashboard queries only; never manufacture a trade event.
    if (f.kind === 'event') {
      if (d.event === 'feed-gap') {
        app.marks.invalidateQuotes();
        depth.disconnect(f.at);
      } else if (d.event === 'market-state') {
        app.marks.installReadSnapshot(d.data.marks);
        (app.paper as any).marks = new Map(d.data.paper);
        (app.shadow as any).marks = new Map(d.data.shadow);
      } else if (d.event === 'mark') app.marks.onWsMark(d.data);
      else if (d.event === 'metrics') app.ops.metrics.installMirror(d.data);
      else if (d.event === 'log') {
        logs.push(d.data);
        if (logs.length > 1000) logs.shift();
        onEvent?.(d);
      } else onEvent?.(d);
    }
  };
  const syncConfig = async () => {
    const s = state();
    if (configRevision === s.configRevision && generation === s.apiMirror.generation) return;
    if (!configLoading)
      configLoading = client
        .get('/internal/bootstrap')
        .then((b) => {
          if (b.generation !== client.state?.apiMirror.generation) throw unavailable();
          config = b.config;
          configRevision = b.revision;
          generation = b.generation;
          (app.rest as any).productCache = new Map((b.products ?? []).map((p: any) => [p.symbol, p]));
          app.deltaConnection.observationRevision = () => b.connectionRevision;
        })
        .finally(() => {
          configLoading = null;
        });
    await configLoading;
  };
  const seedWindows = async () => {
    const s = state();
    for (const m of s.candleStatus ?? []) {
      if (closed || !client.fresh) return;
      const key = `${m.symbol}|${m.tf}`,
        revision = `${generation}:${m.loadedAt}:${m.lastClosedBarTime}`;
      if (!m.loaded || windowVersions.get(key) === revision) continue;
      try {
        const w = await client.get(
          `/internal/window?symbol=${encodeURIComponent(m.symbol)}&tf=${encodeURIComponent(m.tf)}`,
          1024 * 1024,
        );
        // Frames can arrive while the snapshot is in flight. Preserve only newer received bars.
        const later = app.candles.get(m.symbol, m.tf).filter((b) => b.time > (w.bars.at(-1)?.time ?? 0));
        app.candles.hydrateReadModel(m.symbol, m.tf, [...w.bars, ...later], w.meta);
        windowVersions.set(key, revision);
      } catch {
        return;
      }
      await new Promise((r) => setTimeout(r, 70));
    }
  };
  const refreshNow = async (requireFresh = true) => {
    if (requireFresh) client.assertFresh();
    if (!client.fresh) return;
    if (client.state?.build && client.state.build !== build)
      throw unavailable('Dashboard build differs from execution; restart the API service');
    await syncConfig();
    const s = state(),
      v = db.get<any>('PRAGMA data_version')?.data_version ?? 0;
    if (Date.now() - refreshedAt >= 1000 && (v !== changedAt || Date.now() - refreshedAt > 3000)) {
      app.paper.refreshReadModel();
      app.shadow.refreshReadModel();
      app.risk.refreshReadModel();
      app.scanners.refreshReadModel();
      app.ml.refreshReadModel();
      app.enricher.refreshReadModel();
      app.incubator.refreshReadModel(s.shadow.active);
      const monitor = app.tradeMonitor.monitor as any;
      monitor.states = new Map(
        db.all<any>('SELECT payload FROM advisory_trade_states').map((r) => {
          const p = JSON.parse(r.payload);
          return [`${p.id}:${p.entryAt}`, p];
        }),
      );
      monitor.lastTick = s.monitoring.lastTick;
      monitor.invalidation.startedAt =
        db.get<any>('SELECT started_at FROM advisory_invalidation_study LIMIT 1')?.started_at ?? null;
      monitor.scannerExits.startedAt =
        db.get<any>(
          'SELECT started_at FROM advisory_scanner_exit_studies WHERE rule=?',
          'scanner-half-stop-v1',
        )?.started_at ?? null;
      for (const study of [monitor.intrabar, monitor.earlyProfit, ...monitor.scannerProfit]) {
        study.startedAt =
          db.get<any>('SELECT started_at FROM advisory_intrabar_studies WHERE rule=?', study.rule)
            ?.started_at ?? null;
      }
      refreshedAt = Date.now();
      changedAt = v;
    }
    await replay.refresh();
    if (!windowTask)
      windowTask = seedWindows()
        .catch(() => {
          // Optional chart-cache recovery retries on the next refresh. A stale source
          // still fails runtime reads; it must not become an unhandled API rejection.
        })
        .finally(() => {
          windowTask = null;
        });
  };
  let refreshTask: Promise<void> | null = null;
  const refresh = async (requireFresh = true) => {
    if (requireFresh) await client.waitFresh();
    if (!refreshTask)
      refreshTask = refreshNow(requireFresh).finally(() => {
        refreshTask = null;
      });
    return refreshTask;
  };
  const timer = setInterval(() => {
    void refresh(false).catch(() => {});
  }, 1000);
  timer.unref();
  Object.defineProperty(app.ops.backups, 'dir', { value: path.join(dataDir, 'backups') });
  return {
    app,
    db,
    refresh,
    logs: (n: number, level?: string) => {
      const apiLogs = logger
        .tail(1000)
        .filter((e) => ['api', 'auth'].includes(e.scope))
        .map((e) => ({ ...e, role: 'api' }));
      const unique = new Map([...logs, ...apiLogs].map((e) => [`${e.time}:${e.scope}:${e.msg}`, e]));
      return [...unique.values()]
        .filter(
          (e) =>
            !level ||
            ['debug', 'info', 'warn', 'error'].indexOf(e.level) >=
              ['debug', 'info', 'warn', 'error'].indexOf(level),
        )
        .sort((a, b) => String(a.time).localeCompare(String(b.time)))
        .slice(-Math.max(1, Math.min(1000, n)));
    },
    setEventHandler(fn: (data: any) => void) {
      onEvent = fn;
    },
    close() {
      closed = true;
      clearInterval(timer);
      client.close();
      db.db.close();
    },
  };
}
