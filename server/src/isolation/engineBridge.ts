import { packSetups } from './willyMirror.ts';
import http from 'node:http';
import { logger } from '../log.ts';
import { randomUUID } from 'node:crypto';
import { isExecutableTrade } from '../delta/ws.ts';
import { priceTimeRefusal } from '../execution/observationTime.ts';
import type { App } from '../app.ts';
import { repoSha } from '../paper/fingerprint.ts';
import { configView } from '../api/configView.ts';
import { FRAME_BYTES, MIRROR_QUEUE_BYTES, type EngineFrame } from './protocol.ts';

type Pending = { kind: EngineFrame['kind']; at: number; json: string; bytes: number };
/** One bounded, lossy reporting observer. Execution never waits for its consumer. */
export class EngineBridge {
  readonly generation = randomUUID();
  private app: App;
  private sequence = 0;
  private response: http.ServerResponse | null = null;
  private pending = new Map<string, Pending>();
  private queuedBytes = 0;
  private blocked = false;
  private needsReset = false;
  private dropped = 0;
  private timer: ReturnType<typeof setInterval>;
  private detach: Array<() => void> = [];
  private continuation?: ReturnType<typeof setImmediate>;
  private lastState = 0;
  private ready = false;
  private lastWindowAt = 0;
  private configRef: unknown;
  private configRevision = 0;
  private productsRef: unknown;
  private connectionRevision: any = null;
  private connectionAt = 0;
  private bootstrapConnectionRevision: string | null = null;
  private bootstrap = '';
  private replayAt = 0;
  private metricsAt = 0;
  private feedGap = 0;
  private replay: unknown;
  constructor(app: App) {
    this.app = app;
    const on = (emitter: NodeJS.EventEmitter, name: string, fn: (...args: any[]) => void) => {
      emitter.on(name, fn);
      this.detach.push(() => emitter.off(name, fn));
    };
    const price = (t: any) => {
      const at = t.receivedAt ?? Date.now();
      if (!priceTimeRefusal(t.timeMs, at))
        this.offer('price', t.symbol, { symbol: t.symbol, price: t.price, at });
    };
    on(app.feed, 'trade', (t) => {
      if (isExecutableTrade(t, t.receivedAt ?? Date.now())) price(t);
    });
    on(app.feed, 'ticker', price);
    on(app.feed, 'mark', (m) => {
      if (!priceTimeRefusal(m.timeMs, m.receivedAt ?? Date.now()))
        this.offer('event', `mark:${m.symbol}`, { event: 'mark', data: m });
    });
    on(app.feed, 'status', (s) => {
      if (!s.connected) this.offer('event', `feed-gap:${++this.feedGap}`, { event: 'feed-gap' });
    });
    on(app.feed, 'quote', (q) => this.offer('quote', q.symbol, q));
    on(app.feed, 'funding', (f) => this.offer('funding', f.symbol, f));
    const bar = (e: any) => this.offer('candle', `${e.symbol}:${e.tf}:${e.bar.time}`, e);
    on(app.candles, 'bar', bar);
    on(app.candles, 'closed', bar);
    on(app.candles, 'revision', bar);
    on(logger, 'entry', (e) => {
      if (e.level !== 'debug') this.offer('event', `log:${e.time}:${e.scope}`, { event: 'log', data: e });
    });
    on(app.scanners, 'signal', (s) => this.offer('event', `signal:${s.id}`, { event: 'signal', data: s }));
    // One refresh hint per frame per flush, including quiet scans and partial fills.
    // The isolated API reads committed receipts independently. Never send the book or a Pine result here.
    if (app.ethScalpingOnly) {
      on(app.scanners, 'scanner', ({ lastRun }) => {
        if (lastRun?.symbol === 'ETHUSD')
          this.offer('event', `eth-scan:${lastRun.tf}`, { event: 'eth-scan', data: { tf: lastRun.tf } });
      });
      on(app.paper, 'order', (o) => {
        if (o.symbol === 'ETHUSD' && o.qty > 0)
          this.offer('event', 'eth-fill', { event: 'eth-fill', data: { at: o.at } });
      });
    }
    for (const book of [app.paper, app.shadow]) {
      on(book, 'trade', (t) =>
        this.offer('event', `trade:${book.book}:${t.id}`, { event: 'trade', book: book.book, data: t }),
      );
      on(book, 'accounting', (e) =>
        this.offer('event', `accounting:${book.book}`, { event: 'accounting', book: book.book, data: e }),
      );
      on(book, 'position', (e) =>
        this.offer('event', `position:${book.book}:${e.position.id}`, {
          event: 'position',
          book: book.book,
          id: e.position.id,
          type: e.type,
        }),
      );
      on(book, 'pending', (e) =>
        this.offer('event', `pending:${book.book}:${e.id ?? e.entry?.id}`, {
          event: 'pending',
          book: book.book,
          id: e.id ?? e.entry?.id,
          type: e.type,
        }),
      );
    }
    this.detach.push(
      app.depthRecorder.addCapture((symbol, kind, payload, at) =>
        this.offer('depth', `${symbol}:${kind}`, { symbol, kind, payload, at, feed: 'execution' }),
      ),
    );
    this.detach.push(
      app.tradeMonitor.depth.recorder.addCapture((symbol, kind, payload, at) =>
        this.offer('depth', `advisory:${symbol}:${kind}`, { symbol, kind, payload, at, feed: 'advisory' }),
      ),
    );
    this.timer = setInterval(() => this.flushSafely(), 100);
    this.timer.unref();
  }
  setReady() {
    this.ready = true;
  }
  status() {
    return {
      separated: true,
      connected: !!this.response,
      queuedBytes: this.queuedBytes,
      blocked: this.blocked,
      dropped: this.dropped,
      generation: this.generation,
    };
  }
  private write(kind: EngineFrame['kind'], json: string, at = Date.now()): boolean {
    // Sequence is assigned at transport time, after coalescing; it must never go backwards.
    const prefix = JSON.stringify({
      version: 1,
      generation: this.generation,
      sequence: ++this.sequence,
      at,
      kind,
    });
    return this.response!.write(prefix.slice(0, -1) + ',"data":' + json + '}\n');
  }
  private offer(kind: EngineFrame['kind'], key: string, data: unknown) {
    if (!this.response) return;
    let json: string;
    try {
      json = JSON.stringify(data);
    } catch {
      this.dropped++;
      this.needsReset = true;
      return;
    }
    const bytes = Buffer.byteLength(json) + 200;
    const id = kind === 'depth' ? `${kind}:${++this.nextPending}` : `${kind}:${key}`;
    const old = this.pending.get(id);
    if (old) {
      this.queuedBytes -= old.bytes;
      this.pending.delete(id);
    }
    if (bytes > FRAME_BYTES || this.queuedBytes + bytes > MIRROR_QUEUE_BYTES) {
      this.pending.clear();
      this.queuedBytes = 0;
      this.dropped++;
      this.needsReset = true;
      return;
    }
    this.pending.set(id, { kind, json, bytes, at: Date.now() });
    this.queuedBytes += bytes;
  }
  private nextPending = 0;
  private config() {
    const c = this.app.config.get();
    const productsRef = (this.app.rest as any).productCache;
    if (Date.now() - this.connectionAt > 5000) {
      this.connectionAt = Date.now();
      try {
        this.connectionRevision = this.app.deltaConnection.observationRevision();
      } catch {
        this.connectionRevision = null;
      }
    }
    if (
      c !== this.configRef ||
      productsRef !== this.productsRef ||
      this.bootstrapConnectionRevision !== (this.connectionRevision?.revision ?? null)
    ) {
      const products = [...((this.app.rest as any).productCache?.values() ?? [])];
      const payload = JSON.stringify({
        generation: this.generation,
        revision: ++this.configRevision,
        config: configView(c),
        products,
        connectionRevision: this.connectionRevision,
      });
      if (Buffer.byteLength(payload) > 8 * 1024 * 1024) throw Error('reporting bootstrap exceeds bound');
      this.bootstrap = payload;
      this.configRef = c;
      this.productsRef = productsRef;
      this.bootstrapConnectionRevision = this.connectionRevision?.revision ?? null;
    }
  }
  private state() {
    const a = this.app,
      shadow = a.incubator;
    this.config();
    if (Date.now() - this.replayAt > 5000) {
      this.replayAt = Date.now();
      this.replay = a.replayArchive.runtimeStatus();
    }
    // Already computed, bounded runtime state only. Never health(), learning(), gates(),
    // journal aggregation, policy evaluation, ledger/history, or a dashboard report here.
    return {
      ready: this.ready,
      build: repoSha(),
      startedAt: a.startedAt,
      configRevision: this.configRevision,
      configStatus: a.config.status(),
      runtime: { state: a.runtime.state, reason: a.runtime.reason },
      lastError: a.lastError,
      feed: {
        connected: a.feed.connected,
        endpoint: a.feed.endpoint,
        lastTickAt: a.feed.lastTickAt,
        subscriptions: a.feed.subscriptions,
      },
      resolvedSymbols: a.resolvedSymbols,
      pool: a.pool.stats,
      candleArchive: a.candleArchive.status,
      candleStatus: a.candles.tracked(),
      integrity: a.candles.integrity(),
      exchange: a.exchangeStatus.snapshot(),
      shadow: { stats: shadow.stats, dispatch: shadow.dispatchStats, active: shadow.active.map((p) => p.id) },
      evidenceReview: a.evidenceReview.view(),
      marketToday: a.marketGate.today,
      ops: a.ops.status(),
      entryDepth: a.entryDepth.stats,
      entryCoordinator: a.scanners.entryCoordinator.runtimeState(),
      recovery: a.scanners.recovery.counts,
      ethSetups: packSetups(a.ethSetupSnapshot?.()),
      depthSymbols: a.depthRecorder.symbols,
      depthCounters: {
        failures: (a.depthRecorder as any).failures,
        dropped: (a.depthRecorder as any).dropped,
        queued: (a.depthRecorder as any).queue.length,
      },
      execution: a.executor?.status() ?? null,
      replay: this.replay,
      monitoring: {
        markets: [...((a.tradeMonitor as any).markets ?? [])].map(([s, m]: [string, any]) => [
          s,
          { ...m, depth: undefined },
        ]),
        symbols: (a.tradeMonitor as any).symbols,
        depth: a.tradeMonitor.depth.summary(),
        lastTick: (a.tradeMonitor as any).lastTick,
      },
      apiMirror: this.status(),
    };
  }
  private flushSafely() {
    try {
      this.flush();
    } catch {
      this.dropped++;
      this.response?.destroy();
    }
  }
  private flush() {
    if (!this.response || this.blocked) return;
    if (this.needsReset) {
      this.needsReset = false;
      this.pending.clear();
      this.queuedBytes = 0;
      if (
        !this.write(
          'invalidate',
          JSON.stringify({ reason: 'reporting mirror resync; await actual checkpoints' }),
        )
      )
        this.blocked = true;
      for (const r of [this.app.depthRecorder, this.app.tradeMonitor.depth.recorder])
        for (const s of r.symbols) r.requestCheckpoint(s);
    }
    if (Date.now() - this.metricsAt >= 5000) {
      this.metricsAt = Date.now();
      const metrics = this.app.ops.metrics.mirror();
      Object.assign(metrics.runtime, this.app.ops.runtimeMetrics());
      this.offer('event', 'metrics', { event: 'metrics', data: metrics });
      this.offer('event', 'market-state', {
        event: 'market-state',
        data: {
          marks: this.app.marks.readSnapshot(),
          paper: [...(this.app.paper as any).marks],
          shadow: [...(this.app.shadow as any).marks],
        },
      });
    }
    if (!this.blocked && Date.now() - this.lastState >= 1000) {
      this.lastState = Date.now();
      const state = this.state();
      let json = JSON.stringify(state);
      if (Buffer.byteLength(json) + 200 > FRAME_BYTES && state.ethSetups?.priceWatches) {
        delete state.ethSetups.priceWatches;
        json = JSON.stringify(state);
      }
      if (Buffer.byteLength(json) + 200 <= FRAME_BYTES) {
        if (!this.write('state', json)) this.blocked = true;
      } else {
        this.dropped++;
        this.response.destroy();
        return;
      }
    }
    const until = performance.now() + 4;
    while (!this.blocked && this.pending.size && performance.now() < until) {
      const [key, p] = this.pending.entries().next().value!;
      this.pending.delete(key);
      this.queuedBytes -= p.bytes;
      if (!this.write(p.kind, p.json, p.at)) this.blocked = true;
    }
    if (this.pending.size && !this.blocked && !this.continuation)
      this.continuation = setImmediate(() => {
        this.continuation = undefined;
        this.flushSafely();
      });
  }
  handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    if (req.method !== 'GET') {
      res.writeHead(405);
      res.end();
      return;
    }
    if (url.pathname === '/internal/stream') {
      if (this.response) {
        res.writeHead(409);
        res.end('one reporting mirror only');
        return;
      }
      this.response = res;
      this.blocked = false;
      this.lastState = 0;
      this.needsReset = true;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
      res.on('drain', () => {
        this.blocked = false;
        this.flush();
      });
      const detached = () => {
        if (this.response === res) {
          this.response = null;
          this.pending.clear();
          this.queuedBytes = 0;
          this.blocked = false;
        }
      };
      res.on('close', detached);
      res.on('error', detached);
      this.flush();
      return;
    }
    if (url.pathname === '/internal/bootstrap') {
      this.config();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(this.bootstrap.slice(0, -1) + ',"logs":' + JSON.stringify(logger.tail(200)) + '}');
      return;
    }
    if (url.pathname === '/internal/overlay') {
      if (
        Date.now() - this.lastWindowAt < 60 ||
        this.app.pool.stats.queuedLive ||
        this.app.pool.stats.queuedMirror
      ) {
        res.writeHead(503);
        res.end();
        return;
      }
      this.lastWindowAt = Date.now();
      const id = url.searchParams.get('id') ?? '',
        symbol = url.searchParams.get('symbol') ?? '',
        tf = url.searchParams.get('tf') ?? '';
      const overlay = this.app.scanners.getOverlay(id, symbol, tf);
      const payload = JSON.stringify(
        overlay ?? {
          at: null,
          plots: [],
          shapes: [],
          labels: [],
          unavailable: 'No retained execution overlay',
        },
      );
      if (Buffer.byteLength(payload) > 1024 * 1024) {
        res.writeHead(413);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(payload);
      return;
    }
    if (url.pathname === '/internal/window') {
      const now = Date.now(),
        stats = this.app.pool.stats;
      if (now - this.lastWindowAt < 60 || stats.queuedLive || stats.queuedMirror) {
        res.writeHead(503, { 'Retry-After': '1' });
        res.end();
        return;
      }
      this.lastWindowAt = now;
      const symbol = url.searchParams.get('symbol') ?? '',
        tf = url.searchParams.get('tf') ?? '';
      const meta = this.app.candles.tracked().find((s) => s.symbol === symbol && s.tf === tf);
      if (!meta) {
        res.writeHead(404);
        res.end();
        return;
      }
      const payload = JSON.stringify({
        meta,
        bars: this.app.candles.get(symbol, tf, {
          limit: Math.min(4000, this.app.config.get().historyBars + 50),
        }),
      });
      if (Buffer.byteLength(payload) > 1024 * 1024) {
        res.writeHead(413);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(payload);
      return;
    }
    res.writeHead(404);
    res.end();
  }
  close() {
    clearInterval(this.timer);
    if (this.continuation) clearImmediate(this.continuation);
    for (const off of this.detach) off();
    this.response?.end();
    this.response = null;
  }
}
