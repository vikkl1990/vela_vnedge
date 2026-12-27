import { retreatEvidence } from '../research/retreatEvidence.ts';
import { crossSiteWrite, localDevOrigin } from './origin.ts';
import { CONTENT_SECURITY_POLICY } from '../../../shared/csp.ts';
import { tradeDiagnostics } from '../analytics/tradeDiagnostics.ts';
import { signalTimeline } from '../signals/timeline.ts';
import { selectionStudyView } from '../research/candidateSelection.ts';
import { peakCapture, fixedPathExposure } from '../analytics/peakCapture.ts';
import { chartSource, chartCohorts } from './chartSubjects.ts';
import {
  appScriptLifecycle,
  scriptLifecycleRoute,
  willyBoardRoute,
  type ScriptLifecycle,
} from './scriptLifecycle.ts';
import { fillComparison } from './fillComparison.ts';
import { signalFees } from './signalFees.ts';
import { productFees } from '../paper/productFees.ts';
import { chartReceipt, chartWindow, chartWindowIssue } from '../scanners/chartReceipts.ts';
import { gatedSignalPage } from '../evidence/gatedSignals.ts';
import { positionsHealthReader } from './positionsHealth.ts';
import { paperPositionViews } from './paperPositions.ts';
import { isAssetGroup, isAssetSector } from '../../../shared/assetClass.ts';
import { pineLibraries } from '../pine/libraries.ts';
import { costAudit } from '../paper/costAudit.ts';
import { allocationAudit } from '../analytics/allocationAudit.ts';
import { performanceReport, validatePerformanceFilter } from '../analytics/performance.ts';
import { reclaimStatus } from '../paper/reclaimAudit.ts';
import http from 'node:http';
import { flowQuery } from '../orderflow/query.ts';
import { sourceHash } from '../paper/fingerprint.ts';
import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { URL } from 'node:url';
import type { App } from '../app.ts';
import {
  DEFAULT_CONFIG,
  DASHBOARD_DIST,
  DATA_DIR,
  ETH_SCANNER_PAPER_FRAMES,
  isEthScalpCell,
  SUPPORTED_TIMEFRAMES,
  TF_SECONDS,
} from '../config.ts';
import { logger } from '../log.ts';
import type { Db } from '../db.ts';
import { AuthStore, can, type User } from '../auth/store.ts';
import {
  authRoutes,
  cookieHeader,
  createAuth,
  isSecureRequest,
  parseCookies,
  permissionFor,
  SESSION_COOKIE,
} from '../auth/routes.ts';
import { signalActivity } from './uiMetrics.ts';
import { positionView } from '../paper/engine.ts';
import { partQty } from '../paper/manual.ts';
import { LibraryService } from '../library/library.ts';
import { EXTENSIONS } from './extensions.ts';
import { aggregateMonthly } from '../pine/provider.ts';
import { duplicateGroups } from '../scanners/identity.ts';
import { overlapClusters } from '../incubator/overlap.ts';
import { lockStudy } from '../analytics/lockStudy.ts';
import { ContributionService } from '../scanners/contributions.ts';
import { ReadinessService } from '../scanners/readiness.ts';
import { ContractRegistry } from '../scanners/contracts.ts';
import {
  deltaConnectionRoutes,
  protectConnectionRequest,
  markAuthenticatedLocalControl,
} from '../connections/routes.ts';
import { telegramRoutes } from '../telegram/routes.ts';
import { Journal, journalFilter } from '../analytics/journal.ts';
import { entryOrigin, entryOriginSql, paperFleet } from '../analytics/paperFleet.ts';
import { configView, configPatch } from './configView.ts';
import { ReportLane } from './reportLane.ts';
import { singleFlightView } from './cooperativeView.ts';

const log = logger.scoped('api');

type Handler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  params: Record<string, string>,
  url: URL,
  body: any,
) => Promise<unknown> | unknown;
interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.map': 'application/json',
  '.txt': 'text/plain',
};

class HttpError extends Error {
  status: number;
  constructor(status: number, msg: string) {
    super(msg);
    this.status = status;
  }
}

export interface ApiServerOptions {
  authDb?: Db;
  controlOnly?: boolean;
  internal?: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => Promise<void> | void;
  forward?: (req: http.IncomingMessage, res: http.ServerResponse, url: URL, body: unknown) => Promise<void>;
  beforeRead?: (url: URL) => Promise<void>;
  logView?: (n: number, level?: string) => unknown;
}
export const engineReadRoutes = new Set([
  '/api/connections/delta',
  '/api/connections/telegram',
  '/api/ops/alerts',
  '/api/paper/eth/scanner-entry',
  '/api/paper/eth/depth',
  '/api/paper/eth/readings',
  '/api/paper/eth/allocations',
  '/api/paper/eth/scorecard',
]);
const localAuthPath = (p: string) => /^\/api\/(auth|users|share)(?:\/|$)/.test(p);

export class ApiServer {
  private routes: Route[] = [];
  private sse = new Set<http.ServerResponse>();
  private background: Array<ReturnType<typeof setInterval>> = [];
  /** Users, passwords and sessions; shares the application database. */
  readonly auth: AuthStore;
  private authCtx: ReturnType<typeof createAuth>;
  private server: http.Server;
  private app: App;
  private reports = new ReportLane();
  private scriptLifecycle?: ScriptLifecycle;
  private reportCache = new Map<string, { at: number; expiresAt: number; task: Promise<unknown> }>();
  private positionViews: ReturnType<typeof paperPositionViews>;

  private options: ApiServerOptions;
  constructor(app: App, options: ApiServerOptions = {}) {
    this.options = options;
    this.app = app;
    this.positionViews = paperPositionViews(app);
    // nothing a request does may take the process down: a rejected dispatch answers 500 and is logged
    this.server = http.createServer((req, res) => {
      void this.dispatch(req, res).catch((e: any) => {
        log.error(`${req.method} ${req.url}: ${e?.stack ?? e}`);
        try {
          const carried = Number(e?.status);
          const status = Number.isInteger(carried) && carried >= 400 && carried <= 599 ? carried : 500;
          if (!res.headersSent)
            json(
              res,
              status,
              { error: status < 500 || status === 503 ? String(e.message) : 'internal error' },
              req,
            );
          else res.end();
        } catch {
          /* socket gone */
        }
      });
    });
    this.auth = new AuthStore(options.authDb ?? app.db);
    this.authCtx = createAuth(this.auth);
    authRoutes(
      (m, r, h) => this.add(m, r, h),
      this.authCtx,
      (req) => this.userFor(req),
    );
    deltaConnectionRoutes((m, r, h) => this.add(m, r, h), app.deltaConnection);
    telegramRoutes(
      (m, r, h) => this.add(m, r, h),
      app.telegram,
      (req) => this.userFor(req),
    );
    this.defineRoutes();
    for (const ext of EXTENSIONS)
      ext(
        (method, route, handler) =>
          this.add(method, route, (_r, _s, params, url, body) => handler(params, url, body)),
        app,
      );
    if (!options.controlOnly) this.wireEvents();
  }

  listen(port: number, host = '127.0.0.1'): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        this.server.off('error', reject);
        this.startBackground();
        log.info(`listening on http://${host}:${port}`);
        resolve();
      });
    });
  }

  close() {
    this.reports.close();
    void this.scriptLifecycle?.close();
    for (const timer of this.background) clearInterval(timer);
    this.background = [];
    for (const r of this.sse) r.end();
    this.server.close();
  }

  listenSocket(file: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(file, () => {
        this.server.off('error', reject);
        fs.chmodSync(file, 0o600);
        resolve();
      });
    });
  }

  /** Broadcast and session sweep start only after the socket is bound. */
  private startBackground() {
    if (this.options.controlOnly || this.background.length) return;
    const sweep = setInterval(() => {
      try {
        this.auth.sweep();
      } catch {
        /* ignore */
      }
    }, 3600_000);
    const stats = setInterval(() => this.broadcastLazy('stats', () => this.app.paper.stats()), 5_000);
    const health = setInterval(() => this.broadcastLazy('health', () => this.app.health()), 10_000);
    for (const timer of [sweep, stats, health]) timer.unref?.();
    this.background.push(sweep, stats, health);
  }

  /** The signed-in user for a request, or null. Reads the session cookie only. */
  userFor(req: http.IncomingMessage): User | null {
    return this.auth.resolve(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
  }

  // ---- routing ----

  private add(method: string, route: string, handler: Handler) {
    const keys: string[] = [];
    const pattern = new RegExp(
      '^' +
        route.replace(/:(\w+)/g, (_, k) => {
          keys.push(k);
          return '([^/]+)';
        }) +
        '/?$',
    );
    this.routes.push({ method, pattern, keys, handler });
  }

  private async dispatch(req: http.IncomingMessage, res: http.ServerResponse) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (this.options.internal && url.pathname.startsWith('/internal/')) {
      await this.options.internal(req, res, url);
      return;
    }
    if (
      this.options.controlOnly &&
      (localAuthPath(url.pathname) ||
        (!['POST', 'PUT', 'DELETE'].includes(req.method ?? '') && !engineReadRoutes.has(url.pathname)))
    ) {
      json(res, 404, { error: 'execution control endpoint only' }, req);
      return;
    }
    // The Prometheus alias goes through exactly the same session/role checks as the API.
    if (/^\/metrics\/?$/.test(url.pathname)) url.pathname = '/api/metrics';
    // Session cookies travel on this API, so the origin cannot be a wildcard. Only a local
    // development origin is reflected, and only then are credentials allowed.
    const origin = String(req.headers.origin ?? '');
    if (origin && localDevOrigin(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    // The engine's control endpoint is reached only over its local socket, never by a browser.
    if (!this.options.controlOnly && crossSiteWrite(req.method, req.headers.origin, req.headers.host)) {
      json(res, 403, { error: 'cross-site request refused' }, req);
      return;
    }
    if (url.pathname === '/api/events') {
      if (!this.userFor(req)) {
        json(res, 401, { error: 'not signed in' }, req);
        return;
      }
      return this.handleSse(req, res);
    }
    // decision 117: a share link signs its visitor in as the read-only guest and lands them on the dashboard
    if (url.pathname.startsWith('/share/')) {
      const token = url.pathname.slice('/share/'.length).replace(/\/$/, '');
      const got = this.auth.redeemShareLink(token);
      if (!got) {
        res.writeHead(410, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('This share link is not valid any more.');
        return;
      }
      res.setHeader(
        'Set-Cookie',
        cookieHeader(
          got.session.token,
          Math.max(60, Math.floor((got.session.expiresAt - Date.now()) / 1000)),
          isSecureRequest(req),
        ),
      );
      log.warn(`share link #${got.link.id} "${got.link.label}" opened (use ${got.link.uses})`);
      res.writeHead(302, { Location: '/' });
      res.end();
      return;
    }
    if (!url.pathname.startsWith('/api/')) return this.serveStatic(url.pathname, res, req);
    // Authorisation happens here, before any handler runs, so no route can forget it.
    const needed = permissionFor(req.method ?? 'GET', url.pathname);
    if (needed !== null) {
      const user = this.userFor(req);
      if (!user) {
        json(
          res,
          401,
          {
            error:
              this.auth.countUsers() === 0
                ? 'not configured: create the first administrator'
                : 'not signed in',
          },
          req,
        );
        return;
      }
      if (!can(user.role, needed)) {
        log.warn(`${user.username} (${user.role}) denied ${req.method} ${url.pathname}: needs ${needed}`);
        json(
          res,
          403,
          { error: `your account may not do this (needs ${needed} access)`, needed, role: user.role },
          req,
        );
        return;
      }
    }
    const deskControl =
      this.app?.ethScalpingOnly &&
      this.app.db.readOnly &&
      !this.options.controlOnly &&
      req.method === 'POST' &&
      ['/api/paper/desks/meme/control', '/api/paper/desks/solana/control'].includes(url.pathname);
    if (this.app?.ethScalpingOnly && !localAuthPath(url.pathname)) {
      const read = req.method === 'GET' || req.method === 'HEAD';
      const archived = /^\/api\/(incubator|validation|learn|ml|trackers|trade-monitor|backtest)(?:\/|$)/.test(
        url.pathname,
      );
      const marketView =
        /^\/api\/(candles|ticker|signals|journal|chart)(?:\/|$)/.test(url.pathname) ||
        /^\/api\/scanners\/[^/]+\/(overlay|chart-window|chart-receipt)$/.test(url.pathname);
      const symbol = url.searchParams.get('symbol');
      const tf = url.searchParams.get('tf');
      const outside =
        marketView &&
        ((symbol !== null && symbol !== 'ETHUSD') || (tf !== null && !ETH_SCANNER_PAPER_FRAMES.includes(tf)));
      const controls = ['/api/risk/kill', '/api/risk/resume', '/api/risk/drawdown-unlock', '/api/ops/backup'];
      const paperControl =
        req.method === 'POST' &&
        (deskControl ||
          url.pathname === '/api/paper/eth/scanner-entry' ||
          /^\/api\/positions\/\d+\/(close|levels)$/.test(url.pathname) ||
          /^\/api\/paper\/eth\/orders\/\d+\/cancel$/.test(url.pathname) ||
          url.pathname === '/api/paper/eth/manual-order');
      if ((read && (archived || outside)) || (!read && !controls.includes(url.pathname) && !paperControl)) {
        json(res, 409, { error: 'This operation is unavailable in the ETH scalping profile' }, req);
        return;
      }
    }
    if (
      this.options.forward &&
      !deskControl &&
      !localAuthPath(url.pathname) &&
      (!['GET', 'HEAD'].includes(req.method ?? '') || engineReadRoutes.has(url.pathname))
    ) {
      if (url.pathname.startsWith('/api/connections/')) protectConnectionRequest(req);
      const body = await readBody(req);
      await this.options.forward(req, res, url, body);
      return;
    }
    if (this.options.controlOnly && !req.socket.remoteAddress) markAuthenticatedLocalControl(req);
    if (['GET', 'HEAD'].includes(req.method ?? '') && this.options.beforeRead && !localAuthPath(url.pathname))
      await this.options.beforeRead(url);
    for (const r of this.routes) {
      if (r.method !== req.method) continue;
      const m = url.pathname.match(r.pattern);
      if (!m) continue;
      const params: Record<string, string> = {};
      r.keys.forEach((k, i) => {
        try {
          params[k] = decodeURIComponent(m[i + 1]);
        } catch {
          params[k] = m[i + 1];
        }
      });
      try {
        const body = await readBody(req);
        const cacheable =
          this.options.beforeRead &&
          req.method === 'GET' &&
          [
            '/api/trade-monitor/retreat-evidence',
            '/api/trade-monitor/diagnostics',
            '/api/gates',
            '/api/learning',
            '/api/incubator',
            '/api/scanners',
            '/api/scanners/readiness',
          ].includes(url.pathname);
        let out: unknown;
        if (cacheable) {
          const key = url.pathname + url.search,
            now = Date.now();
          let cached = this.reportCache.get(key);
          if (!cached || now > cached.expiresAt) {
            const entry: { at: number; expiresAt: number; task: Promise<unknown> } = {
              at: now,
              expiresAt: Infinity,
              task: Promise.resolve(),
            };
            const task = this.reports.run(async () => {
              await this.options.beforeRead!(url);
              entry.at = Date.now();
              return r.handler(req, res, params, url, body);
            });
            entry.task = task;
            cached = entry;
            this.reportCache.set(key, cached);
            void task.then(
              () => {
                entry.expiresAt = Date.now() + 2000;
              },
              () => {
                if (this.reportCache.get(key) === entry) this.reportCache.delete(key);
              },
            );
            while (this.reportCache.size > 16) this.reportCache.delete(this.reportCache.keys().next().value!);
          }
          out = await cached.task;
          res.setHeader('X-VNEdge-Report-At', String(cached.at));
        } else out = await r.handler(req, res, params, url, body);
        if (!res.headersSent) json(res, 200, out ?? { ok: true }, req);
      } catch (e: any) {
        // Any error may carry a `status`; without this an intended 401 or 400 is reported as a crash.
        const carried = Number((e as any)?.status);
        const status =
          e instanceof HttpError
            ? e.status
            : Number.isInteger(carried) && carried >= 400 && carried <= 599
              ? carried
              : 500;
        if (status >= 500) log.error(`${req.method} ${url.pathname}: ${e?.stack ?? e}`);
        json(res, status, { error: String(e?.message ?? e) }, req);
      }
      return;
    }
    json(res, 404, { error: 'not found' }, req);
  }

  private serveStatic(pathname: string, res: http.ServerResponse, req?: http.IncomingMessage) {
    if (!fs.existsSync(DASHBOARD_DIST)) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        '<h1>VN EDGE server running</h1><p>Dashboard not built yet — run <code>npm run build</code> in the repo root, or use the Vite dev server on :5173.</p><p>API: <a href="/api/health">/api/health</a></p>',
      );
      return;
    }
    let file = path.join(DASHBOARD_DIST, path.normalize(pathname).replace(/^(\.\.[/\\])+/, ''));
    if (!insideDir(file, DASHBOARD_DIST)) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      // hashed build assets must never fall back to the SPA shell (stale tabs after a rebuild)
      if (pathname.startsWith('/assets/')) {
        res.writeHead(404);
        res.end();
        return;
      }
      file = path.join(DASHBOARD_DIST, 'index.html');
    }
    const ext = path.extname(file);
    // build assets carry a content hash in their name, so they can never change under the same URL
    const cache =
      ext === '.html'
        ? 'no-cache'
        : pathname.startsWith('/assets/')
          ? 'public, max-age=31536000, immutable'
          : 'public, max-age=3600';
    const head: Record<string, string> = {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'Cache-Control': cache,
      Vary: 'Accept-Encoding',
    };
    const text = ['.html', '.js', '.css', '.svg', '.json', '.webmanifest', '.map', '.txt'].includes(ext);
    if (
      text &&
      req &&
      /\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? '')) &&
      fs.statSync(file).size >= COMPRESS_MIN_BYTES
    ) {
      head['Content-Encoding'] = 'gzip';
      res.writeHead(200, head);
      fs.createReadStream(file).pipe(zlib.createGzip()).pipe(res);
      return;
    }
    res.writeHead(200, head);
    fs.createReadStream(file).pipe(res);
  }

  // ---- SSE ----

  private handleSse(req: http.IncomingMessage, res: http.ServerResponse) {
    if (this.sse.size >= 50) {
      json(res, 503, { error: 'event stream capacity reached' }, req);
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`event: hello\ndata: ${JSON.stringify({ now: Date.now(), health: this.app.health() })}\n\n`);
    this.sse.add(res);
    const ping = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        /* ignore */
      }
    }, 15_000);
    req.on('close', () => {
      clearInterval(ping);
      this.sse.delete(res);
    });
  }

  broadcast(event: string, data: unknown) {
    if (this.sse.size === 0) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const r of this.sse) {
      try {
        if (r.writableLength > 1024 * 1024) {
          r.destroy();
          this.sse.delete(r);
          continue;
        }
        r.write(payload);
      } catch {
        this.sse.delete(r);
      }
    }
  }

  /** Reporting must not do snapshot work on the execution loop for zero viewers. */
  broadcastLazy(event: string, snapshot: () => unknown) {
    if (this.sse.size === 0) return;
    this.broadcast(event, snapshot());
  }

  private wireEvents() {
    const a = this.app;
    const tickThrottle = new Map<string, number>();
    a.candles.on('bar', (e: any) => {
      const elapsed = e.bar.time + TF_SECONDS[e.tf] * 1000 <= Date.now();
      this.broadcast('candle', {
        symbol: e.symbol,
        tf: e.tf,
        bar: e.bar,
        closed: a.ethScalpingOnly && elapsed,
      });
      // The isolated ETH desk receives price frames directly. A correction or REST backfill
      // must never synthesize a current tick (including for in-browser crossing alerts).
      if (a.ethScalpingOnly && (a.db.readOnly || e.historical !== false || elapsed)) return;
      if (e.tf === '1m') {
        const last = tickThrottle.get(e.symbol) ?? 0;
        if (Date.now() - last > 500) {
          tickThrottle.set(e.symbol, Date.now());
          this.broadcast('tick', { symbol: e.symbol, price: e.bar.close, time: Date.now() });
        }
      }
    });
    a.candles.on('closed', (e: any) =>
      this.broadcast('candle', { symbol: e.symbol, tf: e.tf, bar: e.bar, closed: true }),
    );
    a.scanners.on('signal', (s: any) => this.broadcast('signal', s));
    a.scanners.on('scanner', (s: any) => this.broadcast('scanner', s));
    a.paper.on('position', (e: any) =>
      this.broadcastLazy('position', () => ({ type: e.type, position: this.positionViews.one(e.position) })),
    );
    a.paper.on('trade', (t: any) => this.broadcast('trade', t));
    a.paper.on('order', (o: any) => this.broadcast('order', o));
    a.paper.on('pending', (e: { type: string; id?: number; entry?: { id: number }; reason?: string }) =>
      this.broadcast('pending', { type: e.type, id: e.id ?? e.entry?.id, reason: e.reason }),
    );
    a.paper.on('accounting', (e: any) => this.broadcast('accounting', e));
    a.paper.on('stats', (s: any) => this.broadcast('stats', s));
    logger.on('entry', (e: any) => {
      if (e.level !== 'debug') this.broadcast('log', e);
    });
  }

  // ---- routes ----

  private defineRoutes() {
    const a = this.app;
    this.add('GET', '/api/clock', () => ({ now: Date.now() }));
    this.add('GET', '/api/health', (req, res) => {
      const health = a.health();
      return json(res, health.status === 'ok' ? 200 : 503, health, req);
    });
    for (const method of ['GET', 'HEAD'])
      this.add(method, '/api/metrics', (req, res, _p, url) => {
        const asJson = url.searchParams.get('format') === 'json';
        let text: string;
        try {
          text = asJson ? JSON.stringify(a.ops.metrics.snapshot()) : a.ops.metrics.render();
        } catch {
          throw new HttpError(500, 'Metrics unavailable');
        }
        res.writeHead(200, {
          'Content-Type': asJson
            ? 'application/json; charset=utf-8'
            : 'text/plain; version=0.0.4; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Length': Buffer.byteLength(text),
        });
        res.end(req.method === 'HEAD' ? undefined : text);
      });
    this.add('GET', '/api/trade-monitor', () => a.tradeMonitor.view());
    this.add('GET', '/api/trade-monitor/diagnostics', (_r, _s, _p, u) => {
      const now = Date.now(),
        day = 86400000,
        offset = 330 * 60000;
      const start = Math.floor((now + offset) / day) * day - offset;
      const from = Number(u.searchParams.get('from') ?? start);
      const to = Number(u.searchParams.get('to') ?? start + day);
      const book = Number(u.searchParams.get('book') ?? 0);
      if (
        ![from, to].every(Number.isSafeInteger) ||
        to <= from ||
        to - from > 7 * day ||
        from < now - 90 * day ||
        to > now + day ||
        ![0, 2].includes(book)
      )
        throw new HttpError(400, 'Invalid diagnostics interval or book');
      return tradeDiagnostics(a.db, from, to, book as 0 | 2);
    });
    this.add('GET', '/api/trade-monitor/retreat-evidence', (_r, _s, _p, u) => {
      const integer = (key: string, fallback: number, max: number) => {
        const value = u.searchParams.get(key);
        if (value === null) return fallback;
        const n = Number(value);
        if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new HttpError(400, 'Invalid ' + key);
        return n;
      };
      const book = u.searchParams.get('book'),
        tf = u.searchParams.get('tf') ?? undefined;
      if (book !== null && book !== '0' && book !== '2') throw new HttpError(400, 'Invalid book');
      if (tf && !Object.hasOwn(TF_SECONDS, tf)) throw new HttpError(400, 'Invalid timeframe');
      return retreatEvidence(a.db, Date.now(), {
        book: book === null ? undefined : (Number(book) as 0 | 2),
        tf,
        search: u.searchParams.get('search') ?? undefined,
        page: integer('page', 1, 100000),
        pageSize: integer('pageSize', 10, 25),
      });
    });
    this.add('GET', '/api/trade-monitor/positions/:id', (_r, _s, p) => {
      const id = Number(p.id);
      if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(400, 'Invalid position');
      return a.tradeMonitor.monitor.detail(id);
    });
    this.add('GET', '/api/config', () => ({
      ...configView(a.config.get()),
      resolvedSymbols: a.resolvedSymbols,
    }));
    // decision 119: the measured defaults, so the Settings page can show every value as a diff against them
    this.add('GET', '/api/config/defaults', () => configView(DEFAULT_CONFIG));
    this.add('PUT', '/api/config', async (_r, _s, _p, _u, body) => {
      let next;
      try {
        a.assertExecutionUnchanged(body?.execution);
      } catch (e: any) {
        throw new HttpError(409, String(e?.message ?? e));
      }
      try {
        next = a.config.update(configPatch(body ?? {}, a.config.get()));
      } catch (e: any) {
        throw new HttpError(400, String(e?.message ?? e));
      }
      await a.onConfigChanged();
      return { ...configView(next), resolvedSymbols: a.resolvedSymbols };
    });

    this.add('GET', '/api/markets', async () => a.markets());
    // every market the bot has seen or traded with its asset group and sector, so each page can show and filter by class
    this.add('GET', '/api/markets/classes', async () => a.assetClasses());
    this.add('GET', '/api/markets/movers', async () => a.moversNow());
    this.add('GET', '/api/ticker', async (_r, _s, _p, url) => {
      const symbol = url.searchParams.get('symbol') ?? a.config.get().symbols[0];
      const price = a.paper.mark(symbol) ?? a.candles.lastPrice(symbol);
      if (price === undefined) {
        const t = await a.rest.ticker(symbol);
        return { symbol, price: t.close, markPrice: Number(t.mark_price), time: Date.now() };
      }
      return { symbol, price, markPrice: price, time: Date.now() };
    });
    this.add('GET', '/api/candles', async (_r, _s, _p, url) => {
      const symbol = url.searchParams.get('symbol') ?? a.config.get().symbols[0];
      const tf = url.searchParams.get('tf') ?? '15m';
      const limit = Math.min(Number(url.searchParams.get('limit') ?? 1000), 4000);
      const from = url.searchParams.get('from') ? Number(url.searchParams.get('from')) : undefined;
      const to = url.searchParams.get('to') ? Number(url.searchParams.get('to')) : undefined;
      const monthsM = tf.match(/^(\d+)M$/);
      if (tf === '1w' || monthsM) {
        // weekly straight from Delta; N-month buckets aggregated from daily (Delta has no monthly resolution)
        const months = monthsM ? Number(monthsM[1]) : 0;
        const endSec = to ? Math.floor(to / 1000) : Math.floor(Date.now() / 1000);
        const src = tf === '1w' ? '1w' : '1d';
        const secs = tf === '1w' ? 604800 : 86400;
        const want = tf === '1w' ? limit : Math.min(4000, limit * 31 * months);
        const list = await a.rest.candles(
          symbol,
          src,
          from ? Math.floor(from / 1000) : endSec - secs * (want + 2),
          endSec,
          want + 5,
        );
        const bars = list.map((c) => ({
          time: c.time * 1000,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
          volume: c.volume,
        }));
        return (tf === '1w' ? bars : aggregateMonthly(bars, months)).slice(-limit);
      }
      if (!(tf in TF_SECONDS))
        throw new HttpError(400, `unsupported tf ${tf}; use ${SUPPORTED_TIMEFRAMES.join(',')},1w,1M,3M,12M`);
      if (a.candles.has(symbol, tf) && !from) return a.candles.get(symbol, tf, { limit, from, to });
      // not tracked: fetch on demand from REST (not subscribed)
      const secs = TF_SECONDS[tf];
      const endSec = to ? Math.floor(to / 1000) : Math.floor(Date.now() / 1000);
      const startSec = from ? Math.floor(from / 1000) : endSec - secs * (limit + 2);
      const list = await a.rest.candles(symbol, tf, startSec, endSec, limit + 5);
      return list.slice(-limit).map((c) => ({
        time: c.time * 1000,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
      }));
    });

    // `?view=lite` returns id/name/status/category/enabled/hidden only; the default shape is unchanged
    // markets today: which pairs the fleet may trade now, and why not (decision 56)
    this.add('GET', '/api/markets/today', () => a.marketGate.today);
    this.add('POST', '/api/markets/today/refresh', async () => {
      const own = [...new Set([...a.resolvedSymbols, ...a.incubator.symbols()])];
      return a.marketGate.refresh(await a.marketGate.universe(own), undefined, own);
    });
    const scannerReport = singleFlightView(() => a.scannerViews());
    this.add('GET', '/api/scanners', (_r, _s, _p, url) =>
      url.searchParams.get('view') === 'lite' ? a.scannerIndex() : scannerReport(),
    );
    const contracts = new ContractRegistry();
    const contributions = new ContributionService(a, contracts);
    const readiness = new ReadinessService(a, contracts);
    this.add('GET', '/api/scanners/readiness', (_r, _s, _p, url) =>
      readiness.view(Date.now(), url.searchParams.get('refresh') === '1'),
    );
    this.add('GET', '/api/scanners/:id/contract', (_r, _s, p, url) => {
      const detail = readiness.detail(p.id, url.searchParams.get('plan') ?? undefined);
      if (!detail) throw new HttpError(404, 'unknown scanner or plan');
      return detail;
    });
    this.add('GET', '/api/scanners/contributions', () => contributions.view());
    this.add('GET', '/api/scanners/:id/contribution', (_r, _s, p) => {
      const detail = contributions.detail(p.id);
      if (!detail) throw new HttpError(404, 'unknown scanner');
      return detail;
    });
    this.add('POST', '/api/scanners/auto-tune', async (_r, _s, _p, _u, body) => {
      const report = a.scanners.autoTune({
        minTrades: Number(body?.minTrades ?? 3),
        minProfitFactor: Number(body?.minProfitFactor ?? 1),
      });
      const applied = !a.config.get().incubator.enabled;
      if (applied) await a.onConfigChanged();
      return {
        applied,
        tuned: report.length,
        disabled: applied ? report.filter((r) => r.disabled).length : 0,
        report,
      };
    });
    // decision 201: before /api/scanners/:id, which would take 'run-health' for an id
    this.add('GET', '/api/scanners/run-health', (_r, _s, _p, url) =>
      a.scanners.runHealth(Math.min(336, Math.max(1, Number(url.searchParams.get('hours') ?? 24)))),
    );
    // decision 194: before /api/scanners/:id, which would take 'duplicates' for an id
    this.add('GET', '/api/scanners/duplicates', () => {
      const withPairs = new Set(a.incubatorStore.list().map((p) => p.scannerId));
      return duplicateGroups(a.registry.all(), a.config.get(), (id) => withPairs.has(id));
    });
    this.add('GET', '/api/scanners/:id', (_r, _s, p) => {
      const v = a.scannerView(p.id);
      if (!v) throw new HttpError(404, 'unknown scanner');
      return v;
    });
    this.add('POST', '/api/scanners/:id', async (_r, _s, p, _u, body) => {
      const s = a.registry.get(p.id);
      if (!s) throw new HttpError(404, 'unknown scanner');
      const patch: any = {};
      if (typeof body?.enabled === 'boolean') {
        if (body.enabled && s.status !== 'ok')
          throw new HttpError(400, `scanner is ${s.status}: ${s.reason}`);
        patch.enabled = body.enabled;
      }
      if (Array.isArray(body?.symbols)) patch.symbols = body.symbols.map(String);
      if (body?.symbols === null) patch.symbols = null;
      if (Array.isArray(body?.timeframes)) {
        for (const tf of body.timeframes)
          if (!(tf in TF_SECONDS)) throw new HttpError(400, `unsupported tf ${tf}`);
        patch.timeframes = body.timeframes;
      }
      if (body?.timeframes === null) patch.timeframes = null;
      if (body?.exitMode) {
        if (!['levels', 'script', 'both'].includes(body.exitMode)) throw new HttpError(400, 'bad exitMode');
        patch.exitMode = body.exitMode;
      }
      if (body?.entryProtection === null) patch.entryProtection = undefined;
      else if (body?.entryProtection !== undefined) {
        if (!['atr', 'native'].includes(body.entryProtection))
          throw new HttpError(400, 'entryProtection must be atr|native');
        patch.entryProtection = body.entryProtection;
      }
      if (body?.entryLimit === null) patch.entryLimit = undefined;
      else if (body?.entryLimit !== undefined) patch.entryLimit = body.entryLimit;
      if (typeof body?.hidden === 'boolean') {
        patch.hidden = body.hidden;
        if (body.hidden) patch.enabled = false;
      }
      // how the script is read (decision 48)
      if (body?.sources === null) patch.sources = undefined;
      if (body?.labels === null) patch.labels = undefined;
      if (typeof body?.invert === 'boolean') patch.invert = body.invert || undefined;
      if (body?.pairs === null) patch.pairs = undefined;
      if (Array.isArray(body?.pairs)) {
        const ps = body.pairs
          .map((x: any) => ({ symbol: String(x?.symbol ?? '').toUpperCase(), tf: String(x?.tf ?? '') }))
          .filter((x: any) => x.symbol && x.tf);
        if (ps.length > 60) throw new HttpError(400, 'too many pairs');
        for (const x of ps)
          if (!/^[A-Z0-9]+USD$/.test(x.symbol) || !['1m', '5m', '15m', '1h', '4h', '1d'].includes(x.tf))
            throw new HttpError(400, `bad pair ${x.symbol} ${x.tf}`);
        patch.pairs = ps.length ? ps : undefined;
      }
      if (Array.isArray(body?.labels)) {
        const ls = body.labels.map((x: unknown) => String(x).trim().slice(0, 60)).filter(Boolean);
        if (ls.length > 40) throw new HttpError(400, 'too many labels');
        patch.labels = ls.length ? ls : undefined;
      }
      if (Array.isArray(body?.sources)) {
        const ok = ['alert', 'alertcondition', 'shape', 'derived'];
        for (const x of body.sources) if (!ok.includes(x)) throw new HttpError(400, `bad source ${x}`);
        patch.sources = body.sources.length ? body.sources : undefined;
      }
      if (body?.timezone === null || body?.timezone === '') patch.timezone = undefined;
      else if (typeof body?.timezone === 'string') {
        try {
          new Intl.DateTimeFormat('en-US', { timeZone: body.timezone });
        } catch {
          throw new HttpError(400, 'not an IANA timezone');
        }
        patch.timezone = body.timezone;
      }
      if (body?.rule === null) patch.rule = null;
      else if (typeof body?.rule === 'string') {
        if (!['trailing', 'oscillator'].includes(body.rule)) throw new HttpError(400, 'bad rule');
        patch.rule = body.rule;
      }
      a.config.setScanner(p.id, patch);
      // removal stops new entries; positions already open keep running to their stop/targets (closing them at market gave back profits)
      await a.onConfigChanged();
      return a.scannerView(p.id);
    });
    this.add('POST', '/api/scanners/:id/run', (_r, _s, p) => ({ queued: a.scanners.runNow(p.id) }));
    // quarantine is the runtime's verdict; releasing it is the operator's, and the next run re-judges (a repeat failure quarantines again)
    this.add('POST', '/api/scanners/:id/release', (_r, _s, p) => {
      if (!a.registry.get(p.id)) throw new HttpError(404, 'unknown scanner');
      return { released: a.scanners.health.releaseOne(p.id) };
    });
    // what the script produces in our runtime, on one market across timeframes (decision 48)
    this.add('POST', '/api/scanners/:id/profile', async (_r, _s, p, _u, body) => ({
      rows: await a.profileScanner(p.id, {
        market: body?.market ? String(body.market) : undefined,
        tfs: Array.isArray(body?.tfs) ? body.tfs.map(String) : undefined,
      }),
    }));
    this.add('GET', '/api/scanners/:id/profile', (_r, _s, p) => ({ rows: a.profiles.forScanner(p.id) }));
    // decision 153: the Library page — every script with its measured record, one script's detail, and each user's favorites
    const library = new LibraryService(a);
    this.add('GET', '/api/library', (req) => {
      const u = this.userFor(req);
      return { ...library.list(), favorites: u ? library.favorites(u.id) : [] };
    });
    this.add('GET', '/api/library/:id', (_r, _s, p) => {
      const d = library.detail(p.id);
      if (!d) throw new HttpError(404, 'unknown script');
      return d;
    });
    this.add('POST', '/api/library/favorites', (req, _s, _p, _u, body) => {
      const u = this.userFor(req);
      if (!u) throw new HttpError(401, 'sign in to keep favorites');
      if (!body || typeof body.id !== 'string') throw new HttpError(400, 'id required');
      try {
        return { favorites: library.setFavorite(u.id, body.id, body.on !== false) };
      } catch (e: any) {
        throw new HttpError(404, String(e?.message ?? e));
      }
    });
    this.add('GET', '/api/pine-library', (_r, _s, _p, url) => {
      try {
        return pineLibraries().get(url.searchParams.get('path') ?? '', url.searchParams.get('hash') ?? '');
      } catch (error) {
        throw new HttpError(409, (error as Error).message);
      }
    });
    this.add('GET', '/api/scanners/:id/chart-receipt', (_r, _s, p, url) => {
      if (!a.registry.get(p.id) && !a.db.get('SELECT 1 FROM execution_plan_cohorts WHERE scanner_id=?', p.id))
        throw new HttpError(404, 'unknown scanner or cohort');
      return chartReceipt(a.db, p.id, url.searchParams.get('symbol') ?? '', url.searchParams.get('tf') ?? '');
    });
    this.add('GET', '/api/scanners/:id/chart-window', (_r, _s, p, url) => {
      if (!a.registry.get(p.id) && !a.db.get('SELECT 1 FROM execution_plan_cohorts WHERE scanner_id=?', p.id))
        throw new HttpError(404, 'unknown scanner or cohort');
      const at = Number(url.searchParams.get('barTime'));
      if (!Number.isSafeInteger(at) || at <= 0) throw new HttpError(400, 'Invalid closed bar');
      const window = chartWindow(
        a.db,
        p.id,
        url.searchParams.get('symbol') ?? '',
        url.searchParams.get('tf') ?? '',
        at,
      );
      if (!window)
        throw new HttpError(
          410,
          chartWindowIssue(
            a.db,
            p.id,
            url.searchParams.get('symbol') ?? '',
            url.searchParams.get('tf') ?? '',
            at,
          ),
        );
      return window;
    });
    this.add('GET', '/api/positions/:id/fill-comparison', (_r, _s, p) => {
      const id = Number(p.id);
      if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(400, 'Invalid position');
      const result = fillComparison(a.db, id);
      if (!result) throw new HttpError(404, 'No such position');
      return result;
    });
    this.add('GET', '/api/chart/cohorts', (_r, _s, _p, url) =>
      chartCohorts(a.db, url.searchParams.get('symbol') ?? '', url.searchParams.get('tf') ?? ''),
    );
    // The script's own reported trades for the chart: a read-only replay, never a signal or an order.
    this.scriptLifecycle = appScriptLifecycle(a);
    this.add('GET', '/api/chart/script-lifecycle', scriptLifecycleRoute(this.scriptLifecycle));
    // Every catalogued Willy script on one frame, from the replay cache: it queues what is missing and never waits.
    this.add('GET', '/api/chart/willy-board', willyBoardRoute(this.scriptLifecycle));
    this.add('GET', '/api/scanners/:id/source', (_r, _s, p) => {
      if (!p.id.startsWith('plan:') && !a.registry.get(p.id)) throw new HttpError(404, 'unknown scanner');
      try {
        return chartSource(a.db, a.registry, a.config.get(), p.id);
      } catch (e) {
        throw new HttpError(409, (e as Error).message);
      }
    });
    this.add('GET', '/api/scanners/:id/overlay', (_r, _s, p, url) => {
      const symbol = url.searchParams.get('symbol') ?? a.scanners.symbolsFor(p.id)[0];
      const tf = url.searchParams.get('tf') ?? a.scanners.timeframesFor(p.id)[0];
      return a.scanners.getOverlay(p.id, symbol, tf) ?? { at: null, plots: [], shapes: [], labels: [] };
    });

    this.add('GET', '/api/execution-plans', () => {
      const view = a.planComparisons.view(),
        marks = a.incubatorStore.liveMarks() ?? {};
      return {
        ...view,
        cohorts: view.cohorts.map((p) => ({
          ...p,
          scannerName: a.registry.get(p.sourceScannerId)?.name ?? p.sourceScannerId,
        })),
        configured: view.configured.map((p) => ({
          ...p,
          scannerName: a.registry.get(p.scannerId)?.name ?? p.scannerId,
          sourceStatus: a.registry.get(p.scannerId)?.status ?? 'missing',
          lastSourceBar: marks[`${p.scannerId}:${p.symbol}:${p.tf}`] ?? null,
        })),
        costs: costAudit(a.db, {
          ...a.config.get(),
          paper: a.paper.offerConfigFor?.(a.config.get().paper) ?? a.config.get().paper,
        }),
      };
    });
    this.add('GET', '/api/decision-trace', () =>
      a.db
        .all<any>('SELECT * FROM decision_trace WHERE book=0 ORDER BY id DESC LIMIT 100')
        .map((r) => ({ ...r, snapshot: JSON.parse(r.snapshot) })),
    );
    this.add('GET', '/api/signals/activity', () => signalActivity(a.db));
    this.add('GET', '/api/signals/selection-study', () => selectionStudyView(a.db));
    this.add('GET', '/api/signals/:id/timeline', (_r, _s, p) => {
      const value = signalTimeline(a.db, Number(p.id));
      if (!value) throw new HttpError(404, 'Signal not found');
      return value;
    });
    this.add('GET', '/api/signals', (_r, _s, _p, url) => {
      const rows = a.db.signals({
        limit: Number(url.searchParams.get('limit') ?? 200),
        scanner: url.searchParams.get('scanner') ?? undefined,
        symbol: url.searchParams.get('symbol') ?? undefined,
        kind: url.searchParams.get('kind') ?? undefined,
        side: url.searchParams.get('side') ?? undefined,
        tf: url.searchParams.get('tf') ?? undefined,
        positionId: url.searchParams.has('positionId')
          ? Number(url.searchParams.get('positionId'))
          : undefined,
        since: url.searchParams.get('since') ? Number(url.searchParams.get('since')) : undefined,
      });
      // Most scripts signal through a bare alertcondition, which carries a direction and nothing
      // else; the levels are derived from ATR when the position opens. Showing blank columns hides
      // the prices the trade actually used, so fall back to the position they produced.
      const budgets = signalFees(
        a.db,
        rows,
        a.config.get(),
        (symbol) => a.marks.markState(symbol),
        Date.now(),
        (symbol) => productFees(a.rest.cachedProduct(symbol)),
      );
      return rows.map((row) => {
        const r = { ...row, feeBudget: budgets.get(row.id) ?? null };
        if (!r.positionId || (r.price && r.sl)) return r;
        const p = a.paper.position(r.positionId);
        if (!p) return r;
        return {
          ...r,
          price: r.price ?? p.entryPrice,
          sl: r.sl ?? p.slOriginal ?? p.sl,
          tp: r.tp?.length ? r.tp : p.tp,
          levelsSource: r.levelsSource ?? p.levelsSource,
          derived: true,
        };
      });
    });
    this.add('GET', '/api/positions', () => this.positionViews.all());
    this.add('GET', '/api/positions/health', positionsHealthReader(a));
    this.add('POST', '/api/positions/:id/close', (_r, _s, p, _url, body) => {
      const id = Number(p.id);
      if (a.ethScalpingOnly) {
        const position = a.paper.openPositions().find((row) => row.id === id);
        if (!position || !isEthScalpCell(position)) throw new HttpError(404, 'no open ETH scalping position');
        if (!a.paper.supportsVerifiedExit(position))
          throw new HttpError(409, 'verified exit execution is unavailable');
      }
      // Decision 380: a part close takes whole contracts and leaves the rest working.
      let qty: number | undefined;
      if (body?.fraction !== undefined && body.fraction !== 1) {
        const open = a.paper.openPositions().find((row) => row.id === id);
        if (!open) throw new HttpError(404, 'no open position');
        const part = partQty(open.qtyOpen, Number(body.fraction));
        if (part === null) throw new HttpError(400, 'that part rounds to nothing or to the whole position');
        qty = part;
      }
      const pos = a.paper.closeManual(id, 'manual', undefined, qty);
      if (!pos) throw new HttpError(404, 'no open position');
      return this.positionViews.one(pos);
    });
    // Decision 380: the desk's hand on working orders and levels. ETH Paper only.
    const ethOpen = (raw: string) => {
      const id = Number(raw),
        position = a.paper.openPositions().find((row) => row.id === id);
      if (!position || !isEthScalpCell(position)) throw new HttpError(404, 'no open ETH scalping position');
      return position;
    };
    this.add('POST', '/api/positions/:id/levels', (_r, _s, p, _url, body) => {
      const position = ethOpen(p.id);
      if (body?.sl === undefined && body?.target === undefined)
        throw new HttpError(400, 'give sl, or target {index, price}');
      if (body.sl !== undefined) {
        const refusal = a.paper.manualStop(position.id, Number(body.sl));
        if (refusal) throw new HttpError(409, refusal);
      }
      if (body.target !== undefined) {
        const refusal = a.paper.manualTarget(
          position.id,
          Number(body.target?.index),
          Number(body.target?.price),
        );
        if (refusal) throw new HttpError(409, refusal);
      }
      return this.positionViews.one(position);
    });
    this.add('POST', '/api/paper/eth/orders/:id/cancel', (_r, _s, p) => {
      const id = Number(p.id),
        pending = a.paper.pendingEntries().find((row) => row.id === id);
      if (!pending || !isEthScalpCell(pending)) throw new HttpError(404, 'no pending ETH scalping order');
      if (!a.paper.cancelPending(id, 'cancelled by hand')) throw new HttpError(404, 'no pending order');
      return { cancelled: id };
    });
    this.add('POST', '/api/paper/eth/manual-order', async (_r, _s, _p, _url, body) => {
      const side = body?.side,
        tf = String(body?.tf ?? '');
      if (side !== 'long' && side !== 'short') throw new HttpError(400, 'side must be long or short');
      if (!ETH_SCANNER_PAPER_FRAMES.includes(tf)) throw new HttpError(400, 'not an ETH Paper timeframe');
      const tp = Array.isArray(body.tp) ? body.tp.map(Number) : [];
      const decision = await a.paper.manualEntry({
        symbol: 'ETHUSD',
        tf,
        side,
        sl: Number(body.sl),
        tp,
        market: await a.scanners.marketInfo('ETHUSD'),
      });
      if (decision.action === 'rejected' || decision.action === 'ignored')
        throw new HttpError(409, decision.reason ?? 'order refused');
      return {
        action: decision.action,
        positionId: decision.position?.id ?? decision.pendingId ?? null,
      };
    });
    // the path a trade took, for the forensic view: samples plus level events (decision 35)
    this.add('GET', '/api/positions/:id/path', (_r, _s, p) => {
      const id = Number(p.id);
      const row = a.db.get<any>('SELECT * FROM positions WHERE id=?', id);
      if (!row) throw new HttpError(404, 'no such position');
      // A full-size price level cannot represent the P&L path after partial exits or add-ons.
      const fixedExposure = fixedPathExposure(row.fills, row.policy_adopted_at);
      // the levels the path is read against: break even, the stop it opened with, and the targets
      const levels = {
        id,
        symbol: row.symbol,
        side: row.side,
        entryPrice: row.entry_price,
        entryAt: row.entry_at,
        slOriginal: row.sl_original ?? row.sl,
        sl: row.sl,
        tp: JSON.parse(row.tp || '[]') as number[],
        tpHit: JSON.parse(row.tp_hit || '[]') as number[],
        peakR: row.peak_r ?? null,
        peakAt: row.peak_at ?? null,
        worstR: row.worst_r ?? null,
        exitAt: row.exit_at ?? null,
        exitPrice: row.exit_price ?? null,
        exitReason: row.exit_reason ?? null,
        // decision 156: what the replay page shows beside the chart
        tf: row.tf,
        scannerId: row.scanner_id,
        scannerName: row.scanner_name,
        book: [0, -1].includes(row.bt) ? 'paper' : [2, -3].includes(row.bt) ? 'shadow' : 'backtest',
        status: row.status,
        levelsSource: row.levels_source ?? null,
        realizedPnl: row.realized_pnl,
        fees: row.fees,
        riskAmount: row.risk_amount,
        qty: row.qty,
        contractValue: row.contract_value,
        fixedExposure,
        peakCapture: peakCapture(a.db, id),
      };
      const engine = [2, -3].includes(row.bt) ? a.shadow : a.paper;
      const execution = engine.exitExecution.view(id);
      const reports = a.db.all(
        'SELECT r.at,r.qty,r.price,i.reason,i.trigger_at,i.ready_at FROM paper_exit_reports r JOIN paper_exit_intents i ON i.id=r.intent_id WHERE i.position_id=? ORDER BY r.at,r.id',
        id,
      );
      return {
        position: { ...levels, execution, executionReports: reports },
        path: a.db.all(
          'SELECT at, price, r, sl, event, note FROM position_path WHERE position_id=? ORDER BY at',
          id,
        ),
      };
    });
    this.add('POST', '/api/paper/close-all', () => {
      const before = a.paper.openPositions().length,
        requested = a.paper.closeAll();
      return {
        requested,
        closed: before - a.paper.openPositions().length,
        pending: a.paper.pendingExits().length,
      };
    });
    this.add('POST', '/api/paper/reset', () => {
      // an exchange-backed book is not reset while the exchange holds anything for it (review finding 3)
      if (a.executor && !a.executor.transport.dryRun && a.executor.hasExposure())
        throw new HttpError(
          409,
          'the exchange still holds positions or resting orders for this book: flatten the exchange account first (Exchange page), then reset',
        );
      a.paper.reset();
      return a.paper.stats();
    });
    const tradeFilter = (url: URL) => {
      const g = (k: string) => url.searchParams.get(k) || undefined,
        n = (k: string) => (url.searchParams.get(k) ? Number(url.searchParams.get(k)) : undefined);
      const group = g('group'),
        sector = g('sector');
      if (group && !isAssetGroup(group)) throw new HttpError(400, 'Invalid asset group.');
      if (sector && !isAssetSector(sector)) throw new HttpError(400, 'Invalid asset sector.');
      return {
        scanner: g('scanner'),
        symbol: g('symbol'),
        reason: g('reason'),
        tf: g('tf'),
        side: g('side'),
        from: n('from'),
        to: n('to'),
        group,
        sector,
      };
    };
    this.add('GET', '/api/trades', (_r, _s, _p, url) =>
      a.paper.trades({ limit: Number(url.searchParams.get('limit') ?? 200), ...tradeFilter(url) }),
    );
    this.add('GET', '/api/trades/page', (_r, _s, _p, url) =>
      a.paper.tradesPage({
        limit: Number(url.searchParams.get('limit') ?? 300),
        offset: Number(url.searchParams.get('offset') ?? 0),
        ...tradeFilter(url),
      }),
    );
    const ethEntryCell = (scannerId: unknown, tf: unknown) => {
      if (!a.ethScalpingOnly) throw new HttpError(409, 'ETH scalping profile is required');
      if (typeof scannerId !== 'string' || typeof tf !== 'string')
        throw new HttpError(400, 'scannerId and timeframe are required');
      const allocation = a.config.get().scanners[scannerId];
      if (
        !allocation?.enabled ||
        !ETH_SCANNER_PAPER_FRAMES.includes(tf) ||
        !allocation.pairs?.some((cell) => cell.symbol === 'ETHUSD' && cell.tf === tf)
      )
        throw new HttpError(404, 'scanner has no Paper allocation for this ETH timeframe');
      return { scannerId, tf };
    };
    this.add('GET', '/api/paper/eth/scanner-entry', (_r, _s, _p, url) => {
      const { scannerId, tf } = ethEntryCell(url.searchParams.get('scannerId'), url.searchParams.get('tf'));
      return { paused: a.risk.ethScannerEntriesPaused(scannerId, tf) };
    });
    this.add('POST', '/api/paper/eth/scanner-entry', (_r, _s, _p, _url, body) => {
      const { scannerId, tf } = ethEntryCell(body?.scannerId, body?.tf);
      if (typeof body.paused !== 'boolean') throw new HttpError(400, 'paused must be boolean');
      a.risk.setEthScannerEntriesPaused(scannerId, tf, body.paused);
      return { paused: body.paused };
    });
    const journal = new Journal(a.db);
    this.add('GET', '/api/paper/fleet', () => {
      const now = Date.now(),
        days = 14;
      const entries = a.db
        .all<{ scannerId: string; symbol: string; tf: string; fills: string; origin_receipt: string | null }>(
          `SELECT p.scanner_id scannerId, p.symbol, p.tf, p.fills, ${entryOriginSql} origin_receipt
        FROM positions p WHERE p.bt=0 AND p.status IN ('open','closed') AND p.qty>0 AND p.scanner_id NOT LIKE 'plan:%' AND p.entry_at>=? AND p.entry_at<=?`,
          now - days * 86_400_000,
          now,
        )
        .map((p) => ({ ...p, ...entryOrigin(p.fills, p.origin_receipt) }));
      return paperFleet(a.config.get(), entries, now, days);
    });
    this.add('GET', '/api/evidence/gated-signals', (_r, _s, _p, url) =>
      gatedSignalPage(a.db, url.searchParams),
    );
    this.add('GET', '/api/journal', (_r, _s, _p, url) => journal.page(journalFilter(url.searchParams)));
    this.add('GET', '/api/journal/export', (_r, res, _p, url) => {
      const filter = journalFilter(url.searchParams),
        fills = url.searchParams.get('kind') === 'fills';
      const csv = journal.csv(filter, fills);
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Disposition': `attachment; filename="vn-edge-${filter.book}-${fills ? 'fills' : 'journal'}-${new Date().toISOString().slice(0, 10)}.csv"`,
      });
      res.end(csv);
    });
    this.add('GET', '/api/journal/:id', (_r, _s, p, url) =>
      journal.detail(journalFilter(url.searchParams).book, Number(p.id)),
    );
    this.add('GET', '/api/orders', (_r, _s, _p, url) =>
      a.paper.orders(Number(url.searchParams.get('limit') ?? 200)),
    );
    this.add('GET', '/api/stats', () => a.paper.stats());
    this.add('GET', '/api/equity', (_r, _s, _p, url) =>
      a.paper.equityCurve(url.searchParams.get('scanner'), Number(url.searchParams.get('limit') ?? 2000)),
    );
    this.add('GET', '/api/backtest', (_r, _s, _p, url) => {
      const id = url.searchParams.get('scanner') ?? '';
      const symbol = url.searchParams.get('symbol') ?? a.scanners.symbolsFor(id)[0];
      const tf = url.searchParams.get('tf') ?? a.scanners.timeframesFor(id)[0];
      return a.scanners.describeBacktest(id, symbol, tf) ?? { at: null, trades: [], stats: null, equity: [] };
    });
    this.add('POST', '/api/backtest/run', async (_r, _s, _p, _u, body) => {
      const id = String(body?.scanner ?? '');
      const symbol = String(body?.symbol ?? a.scanners.symbolsFor(id)[0]);
      const tf = String(body?.tf ?? a.scanners.timeframesFor(id)[0]);
      if (!(tf in TF_SECONDS)) throw new HttpError(400, 'bad tf');
      const r = await a.scanners.runBacktestNow(id, symbol, tf);
      if (!r) throw new HttpError(400, 'scanner not runnable');
      return r;
    });
    // dev helper: the browser (any origin) can drop a script list here for the importer CLI
    this.add('POST', '/api/dev/script-list', (_r, _s, _p, _u, body) => {
      const author = String(body?.author ?? '').replace(/[^\w-]/g, '');
      if (!author || !Array.isArray(body?.list)) throw new HttpError(400, 'author and list required');
      const dir = path.join(DATA_DIR, 'imports');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${author}.json`);
      fs.writeFileSync(file, JSON.stringify(body.list, null, 1));
      return { file, n: body.list.length };
    });
    this.add('GET', '/api/analytics/allocations', () =>
      allocationAudit(
        a.db,
        a.registry
          .all()
          .filter((s) => a.scanners.isActive(s))
          .flatMap((s) =>
            a.scanners.pairsFor(s.id).map((p) => ({ scannerId: s.id, scannerName: s.name, ...p })),
          ),
      ),
    );
    this.add('GET', '/api/analytics', () => a.analytics());
    this.add('GET', '/api/analytics/performance', (_r, _s, _p, url) => {
      const filter = tradeFilter(url);
      try {
        validatePerformanceFilter(filter);
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
      return performanceReport(a.db, filter);
    });
    // decision 321: the market at each entry, with the outcome once the trade has closed (research read; observation only)
    this.add('GET', '/api/entry-state', (_r, _s, _p, url) => {
      const n = (k: string): number | undefined => {
        const v = url.searchParams.get(k);
        if (v === null || v === '') return undefined;
        const x = Number(v);
        if (!Number.isSafeInteger(x) || x < 0)
          throw new HttpError(400, `${k} must be a non-negative integer`);
        return x;
      };
      const book = n('book') ?? 2;
      if (book !== 0 && book !== 2) throw new HttpError(400, 'book must be 0 (account) or 2 (shadow)');
      const side = url.searchParams.get('side') ?? undefined;
      if (side && side !== 'long' && side !== 'short') throw new HttpError(400, 'side must be long or short');
      return {
        at: Date.now(),
        rows: a.entryState.list({
          book,
          from: n('from'),
          to: n('to'),
          symbol: url.searchParams.get('symbol') || undefined,
          side,
          limit: n('limit'),
        }),
      };
    });
    this.add('GET', '/api/entry-state/status', () => a.entryState.status());
    this.add('GET', '/api/trackers', () => a.trackers());
    this.add('GET', '/api/incubator/agents', async () => {
      const { due, ...view } = await a.pairAgents.view();
      return { ...view, dueCells: due.length };
    });
    this.add('GET', '/api/reclaim-trials', () => reclaimStatus(a.db, a.config.get(), a.paper));
    this.add('POST', '/api/trackers', (_r, _s, _p, _u, body) => {
      try {
        return a.saveTracker(body ?? {});
      } catch (e: any) {
        throw new HttpError(400, String(e?.message ?? e));
      }
    });
    this.add('DELETE', '/api/trackers/:id', (_r, _s, p) => a.removeTracker(p.id));
    this.add('GET', '/api/reports/daily', (_r, _s, _p, url) =>
      a.dailyReport(Number(url.searchParams.get('days')) || 30),
    );
    this.add('GET', '/api/policy-health', () => a.policyHealth());
    this.add('GET', '/api/learning', () => (a.db.readOnly ? a.reportingLearning() : a.learning()));
    this.add('GET', '/api/gates', () => a.gates());
    this.add('GET', '/api/context', () => a.context.latest());
    this.add('GET', '/api/context/history', (_r, _s, _p, url) => ({
      symbol: url.searchParams.get('symbol') ?? '',
      rows: a.context.history(
        url.searchParams.get('symbol') ?? '',
        Number(url.searchParams.get('hours') ?? 168),
      ),
    }));
    this.add('POST', '/api/context/refresh', async () => {
      await a.context.runOnce();
      return a.context.latest();
    });
    this.add('GET', '/api/ml', () => ({
      ...(a.ml.insights() ?? {
        trainedAt: null,
        samples: 0,
        liveSamples: 0,
        scannersWithModel: 0,
        global: null,
        scanners: [],
      }),
      counts: a.ml.count(),
      config: a.config.get().ml,
    }));
    this.add('POST', '/api/ml/train', () => a.ml.trainAsync());
    this.add('GET', '/api/ml/yardstick', (_r, _s, _p, url) =>
      a.mlYardstick(Math.min(180, Math.max(7, Number(url.searchParams.get('days') ?? 60) || 60))),
    );
    this.add(
      'GET',
      '/api/ml/scanner/:id',
      (_r, _s, p) => a.ml.insightFor(p.id) ?? { scannerId: p.id, samples: 0, rules: [], model: null },
    );
    this.add('GET', '/api/ml/samples', (_r, _s, _p, url) =>
      a.ml.samples(
        url.searchParams.get('scanner') ?? undefined,
        Number(url.searchParams.get('limit') ?? 500),
      ),
    );
    // Fill quality: what the cost assumption was worth against the book actually quoted.
    // incubator: reading is open to every account; deciding needs trade access (default-deny POST)
    const incubatorReport = singleFlightView(() => a.incubatorView());
    this.add('GET', '/api/incubator', () => incubatorReport());
    // decision 194: one strategy under several ids, and shadow pairs that trade the same moves
    this.add('GET', '/api/incubator/overlap', (_r, _s, _p, url) =>
      overlapClusters(a.db, {
        since:
          Date.now() - Math.min(180, Math.max(1, Number(url.searchParams.get('days') ?? 30))) * 86_400_000,
      }),
    );
    // decision 197: the early profit lock, measured on the books' own trades while it stays off
    const lockCache = new Map<string, { at: number; v: unknown }>();
    this.add('GET', '/api/research/lock', (_r, _s, _p, url) => {
      const days = Math.min(90, Math.max(1, Number(url.searchParams.get('days') ?? 14)));
      const atR = Number(url.searchParams.get('at') ?? 0.3),
        keepR = Number(url.searchParams.get('keep') ?? 0.1);
      if (!(atR > 0 && keepR >= 0 && keepR < atR)) throw new HttpError(400, 'need 0 ≤ keep < at');
      const k = `${days}|${atR}|${keepR}`,
        hit = lockCache.get(k);
      if (hit && Date.now() - hit.at < 10 * 60_000) return hit.v;
      const v = lockStudy(a.db, a.config.get().paper, { since: Date.now() - days * 86_400_000, atR, keepR });
      lockCache.set(k, { at: Date.now(), v });
      return v;
    });
    this.add('GET', '/api/execution-quality', () => ({
      at: Date.now(),
      mode: a.config.get().execution.mode,
      fillSource: a.config.get().paper.fillSource,
      quotes: a.marks.quoteSummary(a.config.get().paper.quoteMaxAgeMs),
      funding: a.fundingJournal.summary(),
      depth: a.depthRecorder.summary(),
      replay: a.replayArchive.status(),
      timing: a.executionTiming?.view(),
      account: a.accountAudit.summary(),
      observer: a.accountObserver.summary(),
    }));
    this.add('GET', '/api/tape-audit', (_r, _s, _p, url) =>
      a.tapeAudit.summary(
        Date.now() - Math.min(90, Math.max(1, Number(url.searchParams.get('days') ?? 14))) * 86_400_000,
      ),
    );
    for (const route of ['/api/order-flow', '/api/footprints'])
      this.add('GET', route, (_r, _s, _p, url) => {
        let q;
        try {
          q = flowQuery(url.searchParams);
        } catch (e: any) {
          throw new HttpError(400, e.message);
        }
        const view = a.orderFlow.view(q.symbol, q.duration, q.from, q.to);
        if (route === '/api/footprints')
          return view.bars
            .filter((b) => b.covered)
            .slice(-q.limit)
            .map(({ openTime, levels }) => ({ openTime, levels }));
        // The table needs only the latest bar's largest 15 rows. Full footprints use
        // the dedicated endpoint; don't transfer days of price levels every 10 seconds.
        return {
          ...view,
          bars: view.bars.slice(-q.limit).map((bar, i, all) => ({
            ...bar,
            levels:
              i === all.length - 1
                ? [...bar.levels]
                    .sort((a, b) => b.buyVolume + b.sellVolume - a.buyVolume - a.sellVolume)
                    .slice(0, 15)
                : [],
          })),
        };
      });
    this.add('GET', '/api/radar', (_r, _s, _p, url) =>
      a.radarView(Math.min(168, Math.max(1, Number(url.searchParams.get('hours') ?? 24)))),
    );
    this.add('POST', '/api/incubator/evaluate', (r) =>
      a.incubatorEvaluate(this.userFor(r)?.username ?? 'unknown'),
    );
    // decision 174: screening on demand
    this.add('GET', '/api/incubator/screen', () => a.screenQueue.list());
    this.add('POST', '/api/incubator/screen', (r, _s, _p, _u, body) =>
      a.screenNow(body ?? {}, this.userFor(r)?.username ?? 'unknown'),
    );
    this.add('DELETE', '/api/incubator/screen/:id', (r, _s, p) =>
      a.screenQueue.cancel(p.id, this.userFor(r)?.username ?? 'unknown'),
    );
    this.add('POST', '/api/incubator/:id/:action', async (r, _s, p, _u, body) => {
      if (p.action !== 'approve' && p.action !== 'reject' && p.action !== 'demote')
        throw new HttpError(404, 'unknown action');
      const id = Number(p.id);
      if (!Number.isInteger(id)) throw new HttpError(400, 'bad id');
      const note = typeof body?.note === 'string' ? body.note.slice(0, 500) : null;
      return a.incubatorDecide(id, p.action, this.userFor(r)?.username ?? 'unknown', note);
    });
    this.add('GET', '/api/fills/quality', (_r, _s, _p, url) =>
      a.fillQuality(Number(url.searchParams.get('limit') ?? 500)),
    );
    this.add('GET', '/api/logs', (_r, _s, _p, url) =>
      (this.options.logView ?? logger.tail.bind(logger))(
        Number(url.searchParams.get('limit') ?? 200),
        (url.searchParams.get('level') as any) ?? undefined,
      ),
    );
  }
}

/** Smallest body worth compressing; below this the header overhead and CPU are not repaid. */
const COMPRESS_MIN_BYTES = 1024;

/** gzip when the client asked for it and the body is big enough. Never used for SSE. */
function compressible(req: http.IncomingMessage | undefined, bytes: number): boolean {
  if (!req || bytes < COMPRESS_MIN_BYTES) return false;
  return /\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? ''));
}

export function json(res: http.ServerResponse, status: number, data: unknown, req?: http.IncomingMessage) {
  const body = Buffer.from(
    JSON.stringify(data, (_k, v) => (typeof v === 'number' && !Number.isFinite(v) ? null : v)),
  );
  const head: Record<string, string> = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    Vary: 'Accept-Encoding',
  };
  if (compressible(req, body.length)) {
    // Compression of multi-megabyte reports must not block price/exit callbacks.
    return new Promise<void>((resolve) => {
      zlib.gzip(body, (error, gz) => {
        try {
          if (res.destroyed || res.writableEnded) return;
          if (!error) head['Content-Encoding'] = 'gzip';
          res.writeHead(status, head);
          res.end(error ? body : gz);
        } catch {
          res.destroy();
        } finally {
          resolve();
        }
      });
    });
  }
  res.writeHead(status, head);
  res.end(body);
}

/** True when `file` is `dir` itself or lies under it: a prefix test alone lets `dist-backup` pass for `dist`. */
export function insideDir(file: string, dir: string): boolean {
  const d = dir.endsWith(path.sep) ? dir : dir + path.sep;
  return file === dir || file.startsWith(d);
}

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    if (req.method === 'GET' || req.method === 'HEAD') return resolve(undefined);
    const chunks: Buffer[] = [];
    let received = 0;
    req.on('data', (c) => {
      received += c.length;
      if (received > 5_000_000) {
        reject(new HttpError(413, 'body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve(undefined);
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new HttpError(400, 'invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}
