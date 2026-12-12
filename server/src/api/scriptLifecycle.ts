/**
 * Read-only replay of a Willy script on closed candles, for the chart and the ETH scanner board. A script
 * with a validated author profile is read through it and folded into trades; any other Willy trading script
 * is read exactly as its scanner is configured to be read. It never writes the journal, creates a signal,
 * position or order, or changes config, and it never needs the scanner enabled.
 */
import type http from 'node:http';
import type { App } from '../app.ts';
import { TF_SECONDS, type ScannerConfig } from '../config.ts';
import type { Bar } from '../data/candleStore.ts';
import { marketSpec } from '../delta/rest.ts';
import { logger } from '../log.ts';
import { PinePool, processWorker } from '../pine/pool.ts';
import type { WorkerJob, WorkerResult } from '../pine/worker.ts';
import { extractEvents, type ExtractOptions } from '../scanners/extractor.ts';
import { plotLifecycle } from '../scanners/plotLifecycle.ts';
import { readingOf } from '../scanners/reading.ts';
import { applyRules, RULES, type RuleContext } from '../scanners/rules.ts';
import {
  WILLY_BOARD_ORDER,
  willyContract,
  willyNativeProfileId,
  willyReplayable,
  willyScannerCandidates,
} from '../../../shared/willyContracts.ts';
import {
  foldScriptLifecycle,
  latestScriptSignal,
  SCRIPT_SIGNAL_CAP,
  scriptSignals,
  type ScriptReader,
  type ScriptSignal,
  type ScriptTrade,
  type WillyBoard,
  type WillyBoardLatest,
  type WillyBoardRow,
} from '../../../shared/willyLifecycle.ts';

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
  /** Present on status `ok`. */
  reader?: ScriptReader;
  /** Present on status `ok`: the reader's entry and exit events in time order, newest 300. */
  signals?: ScriptSignal[];
}
type Loaded = { patched: string; status: string; reason?: string | null; variantOf?: string };
export interface ScriptLifecycleDeps {
  scanner(id: string): Loaded | undefined;
  /** A comparison cohort id (`plan:…`) to the scanner whose source it runs. */
  cohortSource?(id: string): string | undefined;
  config(): { historyBars?: number; scanners: Record<string, Partial<ScannerConfig> | undefined> };
  /** Undefined: the exchange does not list the symbol. */
  tickSize(symbol: string): Promise<number | undefined>;
  /** Ascending bars; the forming bar may be included and is dropped here. */
  candles(symbol: string, tf: string, limit: number): Promise<Bar[]>;
  /** `board`: a background replay for the scanner board, never one a chart is waiting for. */
  run(job: Omit<WorkerJob, 'id'>, board: boolean): Promise<WorkerResult>;
  /** Releases whatever `run` holds (a worker process); called once from `close`. */
  stop?(): void | Promise<void>;
  now?: () => number;
  /**
   * Shortest idle time after a board replay before the next one starts (default 250 ms). The pause is
   * never shorter than the replay it follows took, so board replays use at most half of the worker's time.
   */
  boardPauseMs?: number;
  /** Monotonic milliseconds for pacing board replays (default `performance.now`). */
  pace?: () => number;
  /** Told when reading one replay's result held the main thread longer than `slowReadMs` (default 50). */
  warn?(message: string): void;
  slowReadMs?: number;
}

/** Exactly what the two endpoints return for one replay; nothing of the worker's output is kept. */
interface Core {
  sourceScannerId: string;
  reader: ScriptReader;
  from: number;
  through: number;
  bars: number;
  trades: ScriptTrade[];
  signals: ScriptSignal[];
  entries: number;
  latest: WillyBoardLatest | null;
}
interface Cached {
  signature: string;
  source: string;
  through: number;
  checkedAt: number;
  /** When the script was last run (or confirmed current for the candles available). */
  computedAt: number;
  core?: Core;
  failure?: {
    status: number;
    message: string;
    /** A chart request is answered from memory until then. */
    until: number;
    /** The board does not retry before then: `until`, doubled for every consecutive failed run. */
    boardUntil: number;
    /** Consecutive failed runs of the script itself (refusals do not count). */
    count: number;
  };
}
/** A timeout or a worker death of one script on one symbol: its other frames wait for that frame's retry. */
interface Heavy {
  source: string;
  tf: string;
  message: string;
  count: number;
  until: number;
}
/** The scanner a request replays, and how it is read. */
interface Plan {
  id: string;
  reader: ScriptReader;
  loaded: Loaded;
  sc: Partial<ScannerConfig> | undefined;
}
/** One (scanner, symbol, timeframe) replay with everything it reads from config resolved. */
interface Target {
  plan: Plan;
  symbol: string;
  tf: string;
  tfMs: number;
  limit: number;
  key: string;
  signature: string;
  extract: ExtractOptions;
  rule: Pick<RuleContext, 'rule' | 'inputs' | 'pin' | 'ruleFor'>;
  inputs: Record<string, number | string | boolean> | undefined;
}
interface Job {
  flight: string;
  board: boolean;
  /** `symbol|tf`, for a board replay: it is dropped when nobody asks for that frame's board any more. */
  frame: string;
  /** `board` is the job's lane when it starts: a chart request may have taken a board replay over. */
  start: (board: boolean) => Promise<Core>;
  promise: Promise<Core>;
  resolve: (core: Core) => void;
  reject: (e: unknown) => void;
}

/** 48 scripts on five frames of a couple of symbols. Oldest out first. */
const MAX_CACHED = 512;
/** A late exchange candle is looked for again after this long, without another script run. */
const RECHECK_MS = 5_000;
/** A script that failed or timed out is not run again for this long: one hung run costs up to 45 s. */
const FAILURE_MS = 300_000;
/** The board doubles that wait for every consecutive failure, up to 2^5 times (160 minutes). */
const MAX_BACKOFF_DOUBLINGS = 5;
/** Failures that cost a whole worker (up to the 45 s timeout, or the process): remembered per symbol too. */
const HEAVY = /timeout|timed out|memory|heap|worker exited|worker crashed/i;
const MAX_HEAVY = 128;
/** Derived readings kept per (scanner, symbol, timeframe); cleared when full. */
const MAX_TARGETS = 1024;
/** Reading one replay's result on the main thread for longer than this is logged. */
const SLOW_READ_MS = 50;
/** A window with too few candles, or a symbol the exchange does not list, is not asked for again for this long. */
const REFUSAL_MS = 60_000;
const MAX_REFUSED_SYMBOLS = 64;
/** Chart replays waiting behind the running one; past this a request is refused instead of queued. */
const MAX_WAITING = 12;
/** Board replays waiting; the excess stays `pending` and is queued by a later board request. */
const MAX_BOARD_WAITING = 64;
/** A board result is not refreshed more often than one bar or this, whichever is longer. */
const BOARD_REFRESH_MS = 300_000;
/** Without a board request for this long the queued board replays are discarded. */
const BOARD_VIEWER_MS = 120_000;
const BOARD_PAUSE_MS = 250;
/** Candle windows shared by the scripts of one board pass. */
const MAX_WINDOWS = 8;
const MIN_BARS = 50;
const fail = (status: number, message: string) => Object.assign(Error(message), { status });

/** One sentence for a board row; never a stack trace. */
function brief(message: string): string {
  const m = message.replace(/^Script replay failed:\s*/, '').split('\n')[0];
  if (/^Not enough closed candles/.test(m)) return 'Not enough closed candles to replay this script yet.';
  if (/timeout|timed out/i.test(m)) return 'The script timed out.';
  if (/memory|heap|worker exited|worker crashed/i.test(m))
    return 'The script ran out of memory or its worker stopped.';
  if (/dropped after|expired after|in the queue|pool stopped|recycled/i.test(m))
    return 'The replay was dropped before it ran; it is retried shortly.';
  return `Script error: ${m.replace(/\s+at\s.*$/, '').slice(0, 140)}`;
}

export class ScriptLifecycle {
  private deps: ScriptLifecycleDeps;
  private cache = new Map<string, Cached>();
  private inFlight = new Map<string, Job>();
  private unknownSymbols = new Map<string, number>();
  private windows = new Map<string, { limit: number; bars: Bar[]; fetchedAt: number }>();
  private heavy = new Map<string, Heavy>();
  private targets = new Map<string, { plan: Plan; config: string; historyBars: unknown; target: Target }>();
  /** Chart requests, in arrival order; always ahead of the board. */
  private front: Job[] = [];
  /** Board replays by flight key, in arrival order. */
  private back = new Map<string, Job>();
  private running = false;
  /** When each frame's board was last asked for. */
  private viewed = new Map<string, number>();
  private resumeBoardAt = 0;
  private pause: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  constructor(deps: ScriptLifecycleDeps) {
    this.deps = deps;
  }
  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
  private pace(): number {
    return this.deps.pace ? this.deps.pace() : performance.now();
  }

  /**
   * One replay at a time, in a queue of its own: a chart asking for many scripts and frames never takes a
   * slot from the dashboard's report queue, and never runs two scripts at once. A chart request goes ahead
   * of every queued board replay and takes over a board replay of the same script that has not started.
   */
  private schedule(flight: string, board: boolean, frame: string, start: Job['start']): Promise<Core> | null {
    const existing = this.inFlight.get(flight);
    if (existing) {
      if (!board && this.back.has(flight)) {
        if (this.front.length >= MAX_WAITING)
          return Promise.reject(fail(503, 'Script replay queue is full; retry shortly'));
        this.back.delete(flight);
        existing.board = false;
        this.front.push(existing);
      }
      return existing.promise;
    }
    if (this.closed) return board ? null : Promise.reject(fail(503, 'Script replay stopped'));
    if (board ? this.back.size >= MAX_BOARD_WAITING : this.front.length >= MAX_WAITING)
      return board ? null : Promise.reject(fail(503, 'Script replay queue is full; retry shortly'));
    let resolve!: Job['resolve'], reject!: Job['reject'];
    const promise = new Promise<Core>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // A board replay has no caller: its outcome is read from the cache.
    promise.catch(() => {});
    const job: Job = { flight, board, frame, start, promise, resolve, reject };
    this.inFlight.set(flight, job);
    if (board) this.back.set(flight, job);
    else this.front.push(job);
    queueMicrotask(() => this.pump());
    return promise;
  }

  private drop(job: Job, message: string) {
    if (this.inFlight.get(job.flight) === job) this.inFlight.delete(job.flight);
    job.reject(fail(503, message));
  }
  private dropBoard(message: string) {
    for (const job of this.back.values()) this.drop(job, message);
    this.back.clear();
  }

  private pump() {
    if (this.running || this.closed) return;
    let job = this.front.shift();
    if (!job) {
      // A frame nobody is looking at any more gets no background load: its queued replays are discarded.
      const at = this.now();
      for (const queued of [...this.back.values()]) {
        if (at - (this.viewed.get(queued.frame) ?? -Infinity) < BOARD_VIEWER_MS) continue;
        this.back.delete(queued.flight);
        this.drop(queued, 'No board viewer');
      }
      if (!this.back.size) return;
      const wait = this.resumeBoardAt - this.pace();
      if (wait > 0) {
        this.pause ??= setTimeout(() => {
          this.pause = undefined;
          this.pump();
        }, wait);
        this.pause.unref();
        return;
      }
      job = this.back.values().next().value!;
      this.back.delete(job.flight);
    }
    const taken = job,
      began = this.pace();
    this.running = true;
    taken
      .start(taken.board)
      .then(taken.resolve, taken.reject)
      .finally(() => {
        this.running = false;
        if (this.inFlight.get(taken.flight) === taken) this.inFlight.delete(taken.flight);
        // The worker shares one core with the API: after a board replay it rests at least as long as the
        // replay took (candle read, script run and reading), so the board's duty cycle stays under half.
        if (taken.board) {
          const ended = this.pace();
          this.resumeBoardAt = ended + Math.max(this.deps.boardPauseMs ?? BOARD_PAUSE_MS, ended - began);
        }
        this.pump();
      });
  }

  /** Refuses what is waiting and releases the worker. The running replay, if any, ends on its own. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.pause);
    for (const job of this.front.splice(0)) this.drop(job, 'Script replay stopped');
    this.dropBoard('Script replay stopped');
    await this.deps.stop?.();
  }

  /** The scanner replayed for `base` and its reading, or the reason there is none. */
  private plan(base: string): Plan | string {
    const cfg = this.deps.config();
    const profile = willyNativeProfileId(base);
    if (profile) {
      // The profile is disabled for trading; a read-only replay does not need it enabled.
      const loaded = this.deps.scanner(profile);
      if (!loaded) return 'The author lifecycle profile is not installed.';
      if (loaded.status !== 'ok')
        return `The author lifecycle profile cannot run: ${loaded.reason ?? loaded.status}.`;
      const sc = cfg.scanners[profile];
      if (sc?.reader !== 3) return 'The author lifecycle profile is not configured for its reviewed reader.';
      return { id: profile, reader: 'author', loaded, sc };
    }
    const own = this.deps.scanner(base);
    const contract = willyContract(base) ?? willyContract(own?.variantOf);
    if (!contract) return 'This scanner is not a WillyAlgoTrader script; only those are replayed.';
    if (!willyReplayable(contract.role))
      return `A "${contract.role}" script reports no trade signals to replay.`;
    const runnable = (x: Loaded | undefined): x is Loaded => !!x && x.status === 'ok' && !!x.patched;
    // The scanner asked for when it can run; otherwise the contract's first that can.
    const id = runnable(own)
      ? base
      : willyScannerCandidates(contract).find((x) => runnable(this.deps.scanner(x)));
    if (!id) return 'No registered scanner of this script has a runnable source.';
    return { id, reader: 'configured', loaded: this.deps.scanner(id)!, sc: cfg.scanners[id] };
  }

  /**
   * The reading is derived once per (scanner, symbol, timeframe) and reused while the scanner's config
   * (compared by its small JSON text, so a change made in place counts too), its source and the history
   * depth are the ones it was derived from. A board poll therefore hashes no script source.
   */
  private target(plan: Plan, symbol: string, tf: string): Target {
    const key = JSON.stringify([plan.id, symbol, tf]),
      historyBars = this.deps.config().historyBars,
      config = plan.sc ? JSON.stringify(plan.sc) : '',
      held = this.targets.get(key);
    if (
      held &&
      held.config === config &&
      held.plan.reader === plan.reader &&
      held.plan.loaded.patched === plan.loaded.patched &&
      held.plan.loaded.variantOf === plan.loaded.variantOf &&
      held.historyBars === historyBars
    )
      return held.target;
    const target = this.derive(plan, symbol, tf, key);
    if (this.targets.size >= MAX_TARGETS) this.targets.clear();
    this.targets.set(key, { plan, config, historyBars, target });
    return target;
  }
  private derive(plan: Plan, symbol: string, tf: string, key: string): Target {
    const { id, loaded, sc } = plan;
    const cfg = this.deps.config();
    const limit = Math.min(4000, Math.max(200, Math.floor(Number(cfg.historyBars) || 1000)));
    const tfMs = TF_SECONDS[tf] * 1000;
    // Decision 195: the one place a scanner's reading is derived, as the engine's scan derives it.
    const read = readingOf(sc, id, tfMs, loaded.patched, loaded.variantOf);
    const inputs = sc?.inputs && Object.keys(sc.inputs).length ? sc.inputs : undefined;
    const { declared: _declared, ...described } = read.extract;
    const signature = JSON.stringify([
      plan.reader,
      inputs ?? null,
      sc?.timezone ?? null,
      described,
      read.rule,
      limit,
    ]);
    return {
      plan,
      symbol,
      tf,
      tfMs,
      limit,
      key,
      signature,
      extract: read.extract,
      rule: read.rule,
      inputs,
    };
  }

  /** What is remembered for this exact reading and source, an expired failure included. */
  private held(t: Target): Cached | undefined {
    const c = this.cache.get(t.key);
    return c && c.signature === t.signature && c.source === t.plan.loaded.patched ? c : undefined;
  }
  private current(t: Target, at: number): Cached | undefined {
    const c = this.held(t);
    return c?.failure && at >= c.failure.until ? undefined : c;
  }
  /**
   * The timeout or worker death of this script on another frame of the symbol that a board replay of
   * this frame waits out. A frame that has a result of its own has shown it can run and is not held back.
   */
  private blocked(t: Target, at: number): Heavy | undefined {
    const wide = this.heavy.get(JSON.stringify([t.plan.id, t.symbol]));
    if (!wide || wide.source !== t.plan.loaded.patched || at >= wide.until) return undefined;
    return this.held(t)?.core ? undefined : wide;
  }
  private remember(t: Target, c: Omit<Cached, 'signature' | 'source'>) {
    this.cache.delete(t.key);
    this.cache.set(t.key, { signature: t.signature, source: t.plan.loaded.patched, ...c });
    while (this.cache.size > MAX_CACHED) this.cache.delete(this.cache.keys().next().value!);
  }
  /**
   * `refusal`: nothing ran (too few candles, a dropped job, a read that threw); asked again after a minute.
   * `failure`: the script ran and failed; a chart may ask again after five minutes, the board waits twice
   * as long after every consecutive failure, and a timeout or worker death holds the symbol's other
   * frames back as well, so one hung script costs one timeout per back-off window, not one per frame.
   */
  private refuse(t: Target, through: number, message: string, kind: 'refusal' | 'failure'): never {
    const at = this.now(),
      source = t.plan.loaded.patched,
      scope = JSON.stringify([t.plan.id, t.symbol]);
    let count = this.held(t)?.failure?.count ?? 0,
      until = at + REFUSAL_MS,
      boardUntil = until;
    if (kind === 'failure') {
      const heavy = HEAVY.test(message),
        wide = this.heavy.get(scope);
      count = Math.max(count, heavy && wide?.source === source ? wide.count : 0) + 1;
      until = at + FAILURE_MS;
      boardUntil = at + FAILURE_MS * 2 ** Math.min(count - 1, MAX_BACKOFF_DOUBLINGS);
      if (heavy) {
        this.heavy.delete(scope);
        this.heavy.set(scope, { source, tf: t.tf, message, count, until: boardUntil });
        while (this.heavy.size > MAX_HEAVY) this.heavy.delete(this.heavy.keys().next().value!);
      }
    }
    this.remember(t, {
      through,
      checkedAt: at,
      computedAt: at,
      failure: { status: 503, message, until, boardUntil, count },
    });
    throw fail(503, message);
  }

  /** Closed bars of one frame, read once for every script replayed on that frame's last closed bar. */
  private async window(t: Target): Promise<Bar[]> {
    const key = `${t.symbol}|${t.tf}`,
      at = this.now(),
      held = this.windows.get(key);
    const expected = Math.floor(at / t.tfMs) * t.tfMs - t.tfMs;
    if (
      held &&
      held.limit === t.limit &&
      (held.bars.at(-1)!.time === expected || at - held.fetchedAt < RECHECK_MS)
    )
      return held.bars;
    const fetched = await this.deps.candles(t.symbol, t.tf, t.limit + 1);
    const started = this.now();
    const bars = fetched.filter((b) => b.time + t.tfMs <= started).slice(-t.limit);
    this.windows.delete(key);
    if (bars.length >= MIN_BARS) {
      this.windows.set(key, { limit: t.limit, bars, fetchedAt: started });
      while (this.windows.size > MAX_WINDOWS) this.windows.delete(this.windows.keys().next().value!);
    }
    return bars;
  }

  private async replay(t: Target, board: boolean): Promise<Core> {
    const { plan, symbol, tf } = t;
    if (this.now() < (this.unknownSymbols.get(symbol) ?? 0)) throw fail(400, 'Unknown symbol');
    const tickSize = await this.deps.tickSize(symbol);
    if (!(Number(tickSize) > 0)) {
      this.unknownSymbols.delete(symbol);
      this.unknownSymbols.set(symbol, this.now() + REFUSAL_MS);
      while (this.unknownSymbols.size > MAX_REFUSED_SYMBOLS)
        this.unknownSymbols.delete(this.unknownSymbols.keys().next().value!);
      throw fail(400, 'Unknown symbol');
    }
    const bars = await this.window(t);
    const started = this.now();
    if (bars.length < MIN_BARS)
      this.refuse(t, -1, 'Not enough closed candles to replay this script yet', 'refusal');
    const through = bars.at(-1)!.time;
    const same = this.current(t, started);
    if (same && same.through === through) {
      // The exchange has no newer closed candle: the result stands for what is available.
      same.checkedAt = same.computedAt = started;
      if (same.failure) throw fail(same.failure.status, same.failure.message);
      return same.core!;
    }
    const author = plan.reader === 'author';
    // The engine asks for plots only where a rule reads them; without one they are never read here, and
    // 0 would return every plot's whole series (`slice(-0)`).
    const ruled =
      !author && (!!plotLifecycle(plan.id) || !!t.rule.rule || !!RULES[t.rule.ruleFor ?? plan.id]);
    const result = await this.deps.run(
      {
        scannerId: plan.id,
        source: plan.loaded.patched,
        symbol,
        tf,
        tickSize: tickSize!,
        bars,
        tailBars: 'all',
        plotTail: ruled ? (t.rule.rule ? bars.length : 400) : 1,
        inputs: t.inputs,
        timezone: plan.sc?.timezone,
      },
      board,
    );
    // From here to `remember` everything is synchronous on the API's main thread; it is timed.
    const readFrom = performance.now();
    if (!result.ok)
      this.refuse(
        t,
        through,
        `Script replay failed: ${String(result.error ?? 'unknown error').slice(0, 200)}`,
        // Dropped while queued (the pool reports 0 ms): the script itself did not fail.
        result.ms > 0 ? 'failure' : 'refusal',
      );
    // The author profile is read as before. A configured reading is read as the engine's backtest scan
    // reads it: the scanner's rule over the run's outputs, then its channels, labels, sides and inversion.
    const read = author
      ? extractEvents(result.alerts, result.shapes, t.extract)
      : extractEvents(result.alerts, result.shapes, {
          barMs: t.tfMs,
          drawn: result.labels,
          scannerId: plan.id,
          derived: ruled
            ? applyRules({
                scannerId: plan.id,
                alerts: result.alerts,
                shapes: result.shapes,
                labels: result.labels,
                plots: result.plots,
                bars,
                mode: 'backtest',
                ...t.rule,
              })
            : [],
          ...t.extract,
        });
    const events = read.filter((e) => e.barTime >= bars[0].time && e.barTime <= through);
    const trades = author ? foldScriptLifecycle(events) : [];
    const signals = scriptSignals(events);
    const core: Core = {
      sourceScannerId: plan.id,
      reader: plan.reader,
      from: bars[0].time,
      through,
      bars: bars.length,
      trades,
      signals: signals.slice(-SCRIPT_SIGNAL_CAP),
      entries: signals.reduce((n, s) => n + (s.kind === 'entry' ? 1 : 0), 0),
      latest: latestScriptSignal(signals, author ? trades : null),
    };
    const at = this.now();
    this.remember(t, { through, checkedAt: at, computedAt: at, core });
    // The frame whose timeout held the others back ran: they may be replayed again.
    const scope = JSON.stringify([plan.id, symbol]);
    if (this.heavy.get(scope)?.tf === tf) this.heavy.delete(scope);
    const readMs = performance.now() - readFrom;
    if (readMs > (this.deps.slowReadMs ?? SLOW_READ_MS))
      this.deps.warn?.(
        `reading the ${plan.id} ${symbol} ${tf} replay held the main thread for ${Math.round(readMs)} ms ` +
          `(${bars.length} bars, ${result.alerts.length} alerts, ${result.labels.length} labels, ` +
          `${result.plots.length} plots)`,
      );
    return core;
  }

  /** Queues the replay unless the same one is queued or running. Null: a board replay that did not fit. */
  private enqueue(t: Target, board: boolean): Promise<Core> | null {
    return this.schedule(t.key + t.signature, board, `${t.symbol}|${t.tf}`, async (asBoard) => {
      // Queued before another frame of the script timed out: not run, and nothing remembered for it.
      if (asBoard && this.blocked(t, this.now())) throw fail(503, 'Waiting for another frame of this script');
      return this.replay(t, asBoard).catch((e: unknown) => {
        if (typeof (e as { status?: unknown })?.status === 'number') throw e;
        // A candle read or worker call that threw: remembered briefly, so a poll does not repeat it.
        const message = String((e as Error)?.message ?? e).split('\n')[0];
        return this.refuse(t, -1, `Script replay failed: ${message.slice(0, 200)}`, 'refusal');
      });
    });
  }

  async read(scannerId: string, symbol: string, tf: string): Promise<ScriptLifecycleBody> {
    if (!/^[A-Z0-9][A-Z0-9_.-]{1,31}$/.test(symbol)) throw fail(400, 'Invalid symbol');
    if (!Object.hasOwn(TF_SECONDS, tf)) throw fail(400, 'Invalid timeframe');
    const base = scannerId.startsWith('plan:') ? this.deps.cohortSource?.(scannerId) : scannerId;
    if (!base || !this.deps.scanner(base)) throw fail(400, 'Unknown scanner');
    const plan = this.plan(base);
    if (typeof plan === 'string')
      return {
        scannerId,
        sourceScannerId: null,
        symbol,
        tf,
        status: 'unsupported',
        reason: plan,
        from: null,
        through: null,
        bars: 0,
        trades: [],
      };
    const t = this.target(plan, symbol, tf);
    const at = this.now(),
      expected = Math.floor(at / t.tfMs) * t.tfMs - t.tfMs;
    if (at < (this.unknownSymbols.get(symbol) ?? 0)) throw fail(400, 'Unknown symbol');
    const body = (core: Core): ScriptLifecycleBody => ({
      scannerId,
      sourceScannerId: core.sourceScannerId,
      symbol,
      tf,
      status: 'ok',
      reason: null,
      from: core.from,
      through: core.through,
      bars: core.bars,
      trades: core.trades,
      reader: core.reader,
      signals: core.signals,
    });
    const hit = this.current(t, at);
    // A remembered refusal or failure answers until it expires, without candles, a worker or a queue slot.
    if (hit?.failure) throw fail(hit.failure.status, hit.failure.message);
    if (hit && (hit.through === expected || at - hit.checkedAt < RECHECK_MS)) return body(hit.core!);
    return body(await this.enqueue(t, false)!);
  }

  /**
   * Every catalogued Willy script on one frame, from the cache alone: map lookups and small objects, never
   * a candle read or a script run. Rows that are missing or stale are queued behind any chart request and
   * answered `pending` (or with their older result) now.
   */
  board(symbol: string, tf: string): WillyBoard {
    if (!/^[A-Z0-9][A-Z0-9_.-]{1,31}$/.test(symbol)) throw fail(400, 'Invalid symbol');
    if (!Object.hasOwn(TF_SECONDS, tf)) throw fail(400, 'Invalid timeframe');
    const at = this.now();
    if (at < (this.unknownSymbols.get(symbol) ?? 0)) throw fail(400, 'Unknown symbol');
    for (const [frame, seen] of this.viewed) if (at - seen >= BOARD_VIEWER_MS) this.viewed.delete(frame);
    this.viewed.set(`${symbol}|${tf}`, at);
    const tfMs = TF_SECONDS[tf] * 1000,
      expected = Math.floor(at / tfMs) * tfMs - tfMs;
    const scripts = WILLY_BOARD_ORDER.map((contract): WillyBoardRow => {
      const row: WillyBoardRow = {
        publication: contract.publication,
        name: contract.name,
        role: contract.role,
        scannerId: null,
        reader: null,
        state: 'unsupported',
        reason: null,
        through: null,
        bars: 0,
        entries: 0,
        latest: null,
      };
      const plan = this.plan(contract.scannerIds[0]);
      if (typeof plan === 'string') return { ...row, reason: plan };
      row.scannerId = plan.id;
      row.reader = plan.reader;
      const t = this.target(plan, symbol, tf);
      const hit = this.held(t);
      // A failed row is not retried by the board until its back-off ends, however often it is polled.
      if (hit?.failure && at < hit.failure.boardUntil)
        return { ...row, state: 'error', reason: brief(hit.failure.message) };
      const wide = this.blocked(t, at);
      if (wide)
        return {
          ...row,
          state: 'error',
          reason: `${brief(wide.message).replace(/\.$/, '')} on ${wide.tf}; this frame waits for that retry.`,
        };
      const core = hit?.core;
      const fresh =
        !!core && (hit!.through === expected || at - hit!.computedAt < Math.max(tfMs, BOARD_REFRESH_MS));
      if (!fresh) this.enqueue(t, true);
      if (!core) return { ...row, state: 'pending' };
      return {
        ...row,
        state: 'ready',
        through: core.through,
        bars: core.bars,
        entries: core.entries,
        latest: core.latest,
      };
    });
    return {
      symbol,
      tf,
      at,
      queue: { running: this.running, waiting: this.front.length + this.back.size },
      scripts,
    };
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

export function willyBoardRoute(service: Pick<ScriptLifecycle, 'board'>) {
  return async (
    _req: http.IncomingMessage,
    _res: http.ServerResponse,
    _params: Record<string, string>,
    url: URL,
  ) => service.board(url.searchParams.get('symbol') ?? '', url.searchParams.get('tf') ?? '');
}

const IDLE_POOL_MS = 120_000;
/**
 * Heap cap of the replay worker. The API unit's memory limit is sized for the API alone (its own heap is
 * capped at 1024 MB under MemoryMax 2560 MB, decision 364), so the worker must stay well below the general
 * 1024 MB worker default.
 */
export const LIFECYCLE_WORKER_HEAP_MB = 384;
type ReplayPool = Pick<PinePool, 'run' | 'stop'>;
/**
 * Where a replay runs. The reporting process has no script workers, so it keeps one disposable worker
 * process while something is asking and releases it when idle. A combined process queues a chart's replay
 * behind every live, mirror and shadow scan in the engine's pool, as before; board replays never enter
 * that pool (a board pass is up to 32 jobs per frame) and use the same disposable capped worker instead.
 */
export function lifecycleRunner(o: {
  combined: boolean;
  engine: (job: Omit<WorkerJob, 'id'>) => Promise<WorkerResult>;
  pool?: () => ReplayPool;
  idleMs?: number;
}) {
  const make =
    o.pool ?? (() => new PinePool(1, 45_000, (index) => processWorker(index, LIFECYCLE_WORKER_HEAP_MB)));
  let own: ReplayPool | null = null,
    idle: ReturnType<typeof setTimeout> | undefined;
  return {
    run: async (job: Omit<WorkerJob, 'id'>, board: boolean): Promise<WorkerResult> => {
      if (o.combined && !board) return o.engine(job);
      clearTimeout(idle);
      own ??= make();
      try {
        return await own.run(job, { priority: 'background', deadlineMs: 30_000 });
      } finally {
        clearTimeout(idle);
        idle = setTimeout(() => {
          const pool = own;
          own = null;
          void pool?.stop();
        }, o.idleMs ?? IDLE_POOL_MS);
        idle.unref();
      }
    },
    stop: async () => {
      clearTimeout(idle);
      const pool = own;
      own = null;
      await pool?.stop();
    },
  };
}
const log = logger.scoped('script-replay');
/** Wires the replay to the application. */
export function appScriptLifecycle(app: App): ScriptLifecycle {
  const runner = lifecycleRunner({
    combined: !app.db.readOnly,
    engine: (job) => app.pool.run(job, { priority: 'background', deadlineMs: 30_000 }),
  });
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
    run: runner.run,
    stop: runner.stop,
    warn: (message) => log.warn(message),
  });
}
