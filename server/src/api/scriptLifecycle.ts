/**
 * Read-only replay of a Willy script's own alert lifecycle (entry, stop, three targets, stop moves, exit)
 * for the chart. It runs the contract's validated author profile over closed candles and folds what the
 * script reported. It never writes the journal, creates a signal, position or order, or changes config.
 */
import type http from 'node:http';
import type { App } from '../app.ts';
import { TF_SECONDS, type ScannerConfig } from '../config.ts';
import type { Bar } from '../data/candleStore.ts';
import { marketSpec } from '../delta/rest.ts';
import { PinePool, processWorker } from '../pine/pool.ts';
import type { WorkerJob, WorkerResult } from '../pine/worker.ts';
import { extractEvents } from '../scanners/extractor.ts';
import { readingOf } from '../scanners/reading.ts';
import { willyNativeProfileId } from '../../../shared/willyContracts.ts';
import { foldScriptLifecycle, type ScriptTrade } from '../../../shared/willyLifecycle.ts';

export interface ScriptLifecycleBody {
  scannerId: string;
  sourceScannerId: string | null;
  symbol: string;
  tf: string;
  status: 'ok' | 'unsupported';
  reason: string | null;
  from: number | null;
  through: number | null;
  bars: number;
  trades: ScriptTrade[];
}
export interface ScriptLifecycleDeps {
  scanner(
    id: string,
  ): { patched: string; status: string; reason?: string | null; variantOf?: string } | undefined;
  /** A comparison cohort id (`plan:…`) to the scanner whose source it runs. */
  cohortSource?(id: string): string | undefined;
  config(): { historyBars?: number; scanners: Record<string, Partial<ScannerConfig> | undefined> };
  /** Undefined: the exchange does not list the symbol. */
  tickSize(symbol: string): Promise<number | undefined>;
  /** Ascending bars; the forming bar may be included and is dropped here. */
  candles(symbol: string, tf: string, limit: number): Promise<Bar[]>;
  run(job: Omit<WorkerJob, 'id'>): Promise<WorkerResult>;
  /** Releases whatever `run` holds (a worker process); called once from `close`. */
  stop?(): void | Promise<void>;
  now?: () => number;
}

type Core = Omit<ScriptLifecycleBody, 'scannerId'>;
interface Cached {
  signature: string;
  source: string;
  through: number;
  checkedAt: number;
  core?: Core;
  failure?: { status: number; message: string; until: number };
}

const MAX_CACHED = 24;
/** A late exchange candle is looked for again after this long, without another script run. */
const RECHECK_MS = 5_000;
/** A script that failed or timed out is not run again for this long: one hung run costs up to 45 s. */
const FAILURE_MS = 300_000;
/** A window with too few candles, or a symbol the exchange does not list, is not asked for again for this long. */
const REFUSAL_MS = 60_000;
const MAX_REFUSED_SYMBOLS = 64;
/** Replays waiting behind the running one; past this a request is refused instead of queued. */
const MAX_WAITING = 12;
const MIN_BARS = 50;
const fail = (status: number, message: string) => Object.assign(Error(message), { status });

export class ScriptLifecycle {
  private deps: ScriptLifecycleDeps;
  private cache = new Map<string, Cached>();
  private inFlight = new Map<string, Promise<Core>>();
  private unknownSymbols = new Map<string, number>();
  private tail: Promise<unknown> = Promise.resolve();
  private waiting = 0;
  private closed = false;
  constructor(deps: ScriptLifecycleDeps) {
    this.deps = deps;
  }

  /**
   * One replay at a time, in arrival order, in a queue of its own: a chart asking for many scripts and
   * frames never takes a slot from the dashboard's report queue, and never runs two scripts at once.
   */
  private serial<T>(read: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(fail(503, 'Script replay stopped'));
    if (this.waiting >= MAX_WAITING)
      return Promise.reject(fail(503, 'Script replay queue is full; retry shortly'));
    this.waiting++;
    const run = this.tail.then(() => {
      this.waiting--;
      if (this.closed) throw fail(503, 'Script replay stopped');
      return read();
    });
    this.tail = run.catch(() => {});
    return run;
  }

  /** Refuses what is waiting and releases the worker. The running replay, if any, ends on its own. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.deps.stop?.();
  }

  async read(scannerId: string, symbol: string, tf: string): Promise<ScriptLifecycleBody> {
    if (!/^[A-Z0-9][A-Z0-9_.-]{1,31}$/.test(symbol)) throw fail(400, 'Invalid symbol');
    if (!Object.hasOwn(TF_SECONDS, tf)) throw fail(400, 'Invalid timeframe');
    const base = scannerId.startsWith('plan:') ? this.deps.cohortSource?.(scannerId) : scannerId;
    if (!base || !this.deps.scanner(base)) throw fail(400, 'Unknown scanner');
    const unsupported = (reason: string): ScriptLifecycleBody => ({
      scannerId,
      sourceScannerId: null,
      symbol,
      tf,
      status: 'unsupported',
      reason,
      from: null,
      through: null,
      bars: 0,
      trades: [],
    });
    const profile = willyNativeProfileId(base);
    if (!profile) return unsupported('This script has no validated author lifecycle adapter.');
    // The profile is disabled for trading; a read-only replay does not need it enabled.
    const loaded = this.deps.scanner(profile);
    if (!loaded) return unsupported('The author lifecycle profile is not installed.');
    if (loaded.status !== 'ok')
      return unsupported(`The author lifecycle profile cannot run: ${loaded.reason ?? loaded.status}.`);
    const cfg = this.deps.config(),
      sc = cfg.scanners[profile];
    if (sc?.reader !== 3)
      return unsupported('The author lifecycle profile is not configured for its reviewed reader.');
    const limit = Math.min(4000, Math.max(200, Math.floor(Number(cfg.historyBars) || 1000)));
    const tfMs = TF_SECONDS[tf] * 1000,
      now = this.deps.now ?? Date.now;
    const reading = readingOf(sc, profile, tfMs, loaded.patched, loaded.variantOf).extract;
    const inputs = sc.inputs && Object.keys(sc.inputs).length ? sc.inputs : undefined;
    const signature = JSON.stringify([
      inputs ?? null,
      sc.timezone ?? null,
      reading.sources ?? null,
      reading.labels ?? null,
      reading.sides ?? null,
      reading.invert ?? null,
      limit,
    ]);
    const key = JSON.stringify([profile, symbol, tf]);
    const current = (at: number) => {
      const c = this.cache.get(key);
      if (!c || c.signature !== signature || c.source !== loaded.patched) return undefined;
      if (c.failure && at >= c.failure.until) return undefined;
      return c;
    };
    const settle = (c: Cached): Core => {
      if (c.failure) throw fail(c.failure.status, c.failure.message);
      return c.core!;
    };
    const refuse = (through: number, message: string, at: number, ms: number): never => {
      const failure = { status: 503, message, until: at + ms };
      remember({ signature, source: loaded.patched, through, checkedAt: at, failure });
      throw fail(503, message);
    };
    const remember = (c: Cached) => {
      this.cache.delete(key);
      this.cache.set(key, c);
      while (this.cache.size > MAX_CACHED) this.cache.delete(this.cache.keys().next().value!);
    };
    const at = now(),
      expected = Math.floor(at / tfMs) * tfMs - tfMs;
    if (at < (this.unknownSymbols.get(symbol) ?? 0)) throw fail(400, 'Unknown symbol');
    const hit = current(at);
    // A remembered refusal or failure answers until it expires, without candles, a worker or a queue slot.
    if (hit && (hit.failure || hit.through === expected || at - hit.checkedAt < RECHECK_MS))
      return { scannerId, ...settle(hit) };
    const flight = key + signature;
    let task = this.inFlight.get(flight);
    if (!task) {
      task = this.serial(async () => {
        const tickSize = await this.deps.tickSize(symbol);
        if (!(Number(tickSize) > 0)) {
          this.unknownSymbols.delete(symbol);
          this.unknownSymbols.set(symbol, now() + REFUSAL_MS);
          while (this.unknownSymbols.size > MAX_REFUSED_SYMBOLS)
            this.unknownSymbols.delete(this.unknownSymbols.keys().next().value!);
          throw fail(400, 'Unknown symbol');
        }
        const fetched = await this.deps.candles(symbol, tf, limit + 1);
        const started = now();
        const bars = fetched.filter((b) => b.time + tfMs <= started).slice(-limit);
        if (bars.length < MIN_BARS)
          refuse(-1, 'Not enough closed candles to replay this script yet', started, REFUSAL_MS);
        const through = bars.at(-1)!.time;
        const same = current(started);
        if (same && same.through === through) {
          same.checkedAt = started;
          return settle(same);
        }
        const entry: Cached = { signature, source: loaded.patched, through, checkedAt: started };
        const result = await this.deps.run({
          scannerId: profile,
          source: loaded.patched,
          symbol,
          tf,
          tickSize: tickSize!,
          bars,
          tailBars: 'all',
          // Plots are never read here. 0 would return every plot's whole series (`slice(-0)`).
          plotTail: 1,
          inputs,
          timezone: sc.timezone,
        });
        if (!result.ok)
          refuse(
            through,
            `Script replay failed: ${String(result.error ?? 'unknown error').slice(0, 200)}`,
            now(),
            // Dropped while queued (the pool reports 0 ms): the script itself did not fail.
            result.ms > 0 ? FAILURE_MS : REFUSAL_MS,
          );
        const events = extractEvents(result.alerts, result.shapes, reading).filter(
          (e) => e.barTime >= bars[0].time && e.barTime <= through,
        );
        entry.core = {
          sourceScannerId: profile,
          symbol,
          tf,
          status: 'ok',
          reason: null,
          from: bars[0].time,
          through,
          bars: bars.length,
          trades: foldScriptLifecycle(events),
        };
        remember(entry);
        return entry.core;
      }).finally(() => {
        if (this.inFlight.get(flight) === task) this.inFlight.delete(flight);
      });
      this.inFlight.set(flight, task);
    }
    return { scannerId, ...(await task) };
  }
}

export function scriptLifecycleRoute(service: Pick<ScriptLifecycle, 'read'>) {
  return (_req: http.IncomingMessage, _res: http.ServerResponse, _params: Record<string, string>, url: URL) =>
    service.read(
      url.searchParams.get('scanner') ?? '',
      url.searchParams.get('symbol') ?? '',
      url.searchParams.get('tf') ?? '',
    );
}

const IDLE_POOL_MS = 120_000;
/**
 * Heap cap of the reporting process's replay worker. The API unit's memory limit is sized for the API
 * alone (its own heap is capped at 1024 MB under MemoryMax 1536 MB), so the worker must stay well below
 * the general 1024 MB worker default.
 */
export const LIFECYCLE_WORKER_HEAP_MB = 384;
/**
 * Wires the replay to the application. The reporting process has no running script workers, so it keeps
 * one disposable worker process of its own while a chart is asking and releases it when idle; a combined
 * process queues the run behind every live, mirror and shadow scan.
 */
export function appScriptLifecycle(app: App): ScriptLifecycle {
  let own: PinePool | null = null,
    idle: ReturnType<typeof setTimeout> | undefined;
  const run = async (job: Omit<WorkerJob, 'id'>) => {
    if (!app.db.readOnly) return app.pool.run(job, { priority: 'background', deadlineMs: 30_000 });
    clearTimeout(idle);
    own ??= new PinePool(1, 45_000, (index) => processWorker(index, LIFECYCLE_WORKER_HEAP_MB));
    try {
      return await own.run(job, { priority: 'background', deadlineMs: 30_000 });
    } finally {
      idle = setTimeout(() => {
        const pool = own;
        own = null;
        void pool?.stop();
      }, IDLE_POOL_MS);
      idle.unref();
    }
  };
  return new ScriptLifecycle({
    scanner: (id) => app.registry.get(id),
    cohortSource: (id) => {
      try {
        const row = app.db.get<{ snapshot: string }>(
          'SELECT snapshot FROM execution_plan_cohorts WHERE scanner_id=?',
          id,
        );
        const source = row && JSON.parse(row.snapshot)?.sourceScannerId;
        return typeof source === 'string' ? source : undefined;
      } catch {
        return undefined;
      }
    },
    config: () => app.config.get(),
    tickSize: async (symbol) => {
      const product = await app.rest.product(symbol);
      return product ? marketSpec(product).tickSize : undefined;
    },
    candles: async (symbol, tf, limit) => {
      if (app.candles.has(symbol, tf)) return app.candles.get(symbol, tf, { limit });
      // Not tracked: fetched on demand like /api/candles, never subscribed.
      const list = await app.rest.recentCandles(symbol, tf, limit, TF_SECONDS[tf]);
      return list.map((c) => ({
        time: c.time * 1000,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
      }));
    },
    run,
    stop: async () => {
      clearTimeout(idle);
      const pool = own;
      own = null;
      await pool?.stop();
    },
  });
}
