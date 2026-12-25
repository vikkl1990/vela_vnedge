import { Worker } from 'node:worker_threads';
import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from '../log.ts';
import { SCRIPTS_DIR, TF_SECONDS } from '../config.ts';

/**
 * The close-time burst is budgeted for the five scalping frames, which close together every quarter hour.
 * 1h and 4h (decision 367) are few and slow: their jobs run as ordinary live work outside that budget, so an
 * hourly close neither waits for frames with no jobs nor takes capacity the scalping frames were promised.
 */
const ETH_BURST_FRAMES = ['1m', '3m', '5m', '15m', '30m'];
import type { WorkerJob, WorkerResult } from './worker.ts';
import type { FlowMinute } from '../orderflow/store.ts';

const log = logger.scoped('pool');

/** Exchange and alert credentials stay in the parent. A Pine worker only needs the job. */
const WORKER_SECRET_ENV = [
  'DELTA_API_KEY',
  'DELTA_API_SECRET',
  'DELTA_LIVE',
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_CHAT_ID',
];
export function workerEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const key of WORKER_SECRET_ENV) delete env[key];
  return env;
}
/** Decision 184: how long a terminated worker may take to exit before its slot is replaced regardless. */
const RETIRE_GRACE_MS = 30_000;
const WORKER_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'worker.ts');
/** Heap ceiling per worker thread (MB); override with VNEDGE_WORKER_HEAP_MB. */
export const WORKER_HEAP_MB = Number(process.env.VNEDGE_WORKER_HEAP_MB) || 1024;
/**
 * A worker is replaced after this many jobs (decision 68). PineTS 0.10.0 keeps about 25 MB per run
 * inside a long-lived worker and every run gets slower (measured: 310 → 907 ms and 300 → 1,500 MB
 * over 48 runs; 0.9.34 is flat). Left alone a worker reaches the heap cap, crashes mid-job, and the
 * fleet's runs time out — no signals. Recycling bounds the leak; a fresh worker costs under a second.
 *
 * Decision 166: six fleet scripts run 108 times in one process stay flat under PineTS 0.12.0, so 500 was tried. On the VM,
 * with some 150 different scripts passing through each worker, it made the 15m wave slower, not faster: script runs
 * 0.48 → 0.62 s at the median and the wave 39 → 52 s. Twelve stays.
 */
export const WORKER_MAX_RUNS = Number(process.env.VNEDGE_WORKER_MAX_RUNS) || 12;

/** The memory this process may use: its cgroup limit when one is set (systemd MemoryMax), else the machine's RAM. */
export function memoryLimitBytes(): number {
  try {
    const own = fs
      .readFileSync('/proc/self/cgroup', 'utf8')
      .split('\n')
      .find((l) => l.startsWith('0::'))
      ?.slice(3)
      .trim();
    for (const f of [own ? `/sys/fs/cgroup${own}/memory.max` : null, '/sys/fs/cgroup/memory.max']) {
      if (!f) continue;
      try {
        const v = fs.readFileSync(f, 'utf8').trim();
        if (v !== 'max' && Number(v) > 0) return Number(v);
      } catch {
        /* next */
      }
    }
  } catch {
    /* no cgroup */
  }
  return os.totalmem();
}

/** What this process and its children use now: the cgroup's figure when one exists (it counts forked workers), else this process's resident size. */
export function memoryUsedBytes(): number {
  try {
    const own = fs
      .readFileSync('/proc/self/cgroup', 'utf8')
      .split('\n')
      .find((l) => l.startsWith('0::'))
      ?.slice(3)
      .trim();
    if (own) {
      // decision 184: `memory.current` counts the page cache; the guard means the heaps, so anonymous memory is read first
      try {
        const anon = /^anon (\d+)/m.exec(fs.readFileSync(`/sys/fs/cgroup${own}/memory.stat`, 'utf8'))?.[1];
        if (anon && Number(anon) > 0) return Number(anon);
      } catch {
        /* fall through */
      }
      const v = Number(fs.readFileSync(`/sys/fs/cgroup${own}/memory.current`, 'utf8').trim());
      if (v > 0) return v;
    }
  } catch {
    /* no cgroup */
  }
  return process.memoryUsage().rss;
}

/**
 * A worker as its own process (decision 98). Threads share the allocator, so a recycled thread
 * leaves its memory behind and a runaway one cannot be stopped mid-loop; a process gives it all
 * back on exit and dies on SIGKILL at once. Research (the screen, diagnose) runs on these.
 */
export function processWorker(index: number, heapMb = WORKER_HEAP_MB): PoolWorker {
  const child = fork(WORKER_FILE, [], {
    execArgv: ['--no-warnings=ExperimentalWarning', `--max-old-space-size=${heapMb}`],
    env: workerEnv({ WORKER_INDEX: String(index) }),
    serialization: 'advanced',
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  return {
    on: (event, listener) => child.on(event, listener),
    postMessage: (job) => {
      child.send(job);
    },
    terminate: () => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      return Promise.resolve(0);
    },
  };
}

/**
 * How many workers fit: 60% of the memory limit at `heapMb` each, never fewer than 2 nor more than the
 * cores (capped at 12). Decision 78: eight workers at 1,536 MB summed to 12 GB against a 10 GB cgroup, and
 * the kernel killed the whole process three times in one night.
 */
export function workerBudget(
  limitBytes = memoryLimitBytes(),
  heapMb = WORKER_HEAP_MB,
  cpus = os.cpus()?.length ?? 4,
): { workers: number; heapMb: number; limitMb: number } {
  const limitMb = Math.floor(limitBytes / 1_048_576);
  const fit = Math.floor((limitMb * 0.6) / heapMb);
  return { workers: Math.max(2, Math.min(12, cpus, fit)), heapMb, limitMb };
}

export interface PoolWorker {
  on(event: string, listener: (...args: any[]) => void): unknown;
  postMessage(job: WorkerJob): void;
  terminate(): Promise<number>;
}
export { readingLegacy as legacyConditionTitles } from '../scanners/legacy.ts';
import { readingLegacy } from '../scanners/legacy.ts';
import { ScanSharing } from './sharing.ts';
import { eligible as prefixEligible, prefixLane } from './ethPrefix.ts';

interface Pending {
  prefixCandidate?: boolean;
  job: WorkerJob;
  resolve: (r: WorkerResult) => void;
  startedAt?: number;
  onDispatch?: () => void;
  queuedAt: number;
  ethClose?: EthClose;
  dispatched?: (delayMs: number, queuedAt: number, startedAt: number) => void;
  deadline?: number;
  live: boolean;
  /** Dispatch order inside the live or mirror queue: higher rank first, equal ranks normally retain arrival order. */ rank?: number;
  /** Decision 201: the tier it was queued in, so the memory guard can spare the account's own runs. */ priority?: JobPriority;
}
/**
 * `live` is a current bar's evaluation, which can open or close a trade; `background` is
 * everything that can wait: backtests, warm-ups, the incubator's shadow runs and research.
 */
/**
 * `mirror` (decision 165): a shadow pair the account may copy. It runs after every queued live job and before any
 * background job, and it is not counted by the live backlog guard, so a bar close's wave of shadow scans can never
 * hold up or crowd out the account's own scans.
 */
export type JobPriority = 'live' | 'mirror' | 'shadow' | 'background';
// Only the ETH execution process can opt in. Share its existing aggregate
// heap budget across extra slots at the quarter-hour burst. HTF network
// waits can overlap without admitting more background work.
export function ethBurstBudget(
  base: number,
  heap = WORKER_HEAP_MB,
  cpus = os.availableParallelism(),
  limit = memoryLimitBytes(),
) {
  if (base !== 8 || cpus < 8 || limit < 10 * 1024 ** 3 || heap !== 1024) return;
  return { size: 12, base, heapMb: Math.floor((base * heap) / 12) };
}
export type EthBurst = NonNullable<ReturnType<typeof ethBurstBudget>> & {
  programs: () => WorkerSource[];
  prepared?: (job: WorkerJob) => Promise<WorkerResult | null>;
};
// Up to 31 full jobs share twelve slots on the five-frame close. Keep
// room for a fourth on a fast lane without recycling every warm thread.
const ETH_BURST_RUNS = 4;
const ETH_PRE_CLOSE_RUNS = 5;
const ETH_LONG_JOB_MS = 2000;
// Shared closes have arrived up to 320 ms apart. Reserve only missing frames' slots.
const ETH_FRAME_GRACE_MS = 400;
const ETH_SMALL_POOL_WINDOW_MS = 120;
interface EthClose {
  at: number;
  exposed: boolean;
}
interface RunOptions {
  priority?: JobPriority;
  deadlineMs?: number;
  rank?: number;
  ethClose?: EthClose;
  dispatched?: (delayMs: number, queuedAt: number, startedAt: number) => void;
}
/** A live job still waiting after this long would act on a signal too old to trade: drop it. */
export const LIVE_QUEUE_DEADLINE_MS = 240_000;
export type WorkerSource = Pick<WorkerJob, 'scannerId' | 'source' | 'symbol' | 'inputs'>;
interface Slot {
  nextWarmup?: WorkerSource[];
  w: PoolWorker;
  busy: Pending | null;
  index: number;
  ready: boolean;
  retiring: boolean; /** Jobs completed by this worker; it is recycled after `WORKER_MAX_RUNS` (decision 68). */
  runs: number;
  preparedRuns?: number;
  /** Hint only. The worker checks exact source and inputs before reusing code. */
  programs?: string[];
}

/**
 * Fixed-size worker pool. Only the exit handler owns worker replacement. Two queues: live
 * evaluations always dispatch before background work, so research can delay itself but never a
 * trading decision.
 */
export class PinePool {
  private sharing = new ScanSharing(
    (job, opts, at, observe) => this.runFresh(job, opts, at, observe),
    LIVE_QUEUE_DEADLINE_MS,
  );
  /** Attach recorded data only for footprint scripts; ordinary scans do no extra DB work. */
  footprintLoader?: (job: Omit<WorkerJob, 'id'>) => FlowMinute[] | Promise<FlowMinute[]>;
  private workers: Slot[] = [];
  private live: Pending[] = [];
  private mirror: Pending[] = [];
  private shadow: Pending[] = [];
  private expiredShadow = 0;
  private queue: Pending[] = [];
  private nextId = 1;
  // Successful live worker time only. Bound the cache as the scanned universe changes.
  private liveCost = new Map<string, number>();
  private costKey(j: Pick<WorkerJob, 'scannerId' | 'symbol' | 'tf'>) {
    return JSON.stringify([j.scannerId, j.symbol, j.tf]);
  }
  readonly size: number;
  /**
   * Workers background work may never occupy, so a bar close always finds one free. A pool of fewer
   * than four workers reserves none: research tooling runs a pool of one or two and has no live work.
   */
  readonly reserved: number;
  private expiredBackground = 0;
  readonly timeoutMs: number;
  private stopped = false;
  private livePeriods: (() => number[]) | undefined;
  private cachedPeriods: number[] = [];
  private periodsCheckedAt = -Infinity;
  private quietWake: ReturnType<typeof setTimeout> | undefined;
  private quietUntil = 0;
  private collectingUntil = 0;
  private collectedClose = 0;
  private closeTimer?: ReturnType<typeof setTimeout>;
  private dueFrames: string[] = [];
  private dispatchedByFrame = new Map<string, number>();
  private dispatchQueued = false;
  /** Drain lower-tier work before an account close, without preemption or more workers. */
  setLivePeriods(provider?: () => number[]) {
    this.livePeriods = provider;
    this.periodsCheckedAt = -Infinity;
    this.pump();
  }
  private lowerTierQuiet(now: number): boolean {
    if (!this.livePeriods) return false;
    if (now - this.periodsCheckedAt >= 1000) {
      this.periodsCheckedAt = now;
      try {
        this.cachedPeriods = this.livePeriods().filter((p) => Number.isFinite(p) && p >= 60000);
      } catch {
        this.cachedPeriods = [];
      }
    }
    let until = 0;
    for (const period of this.cachedPeriods) {
      const phase = ((now % period) + period) % period;
      if (phase < 5000) until = Math.max(until, now - phase + 5000);
      else if (phase >= period - 15000) until = Math.max(until, now - phase + period + 5000);
    }
    if (until > now && (!this.quietWake || this.quietUntil !== until)) {
      clearTimeout(this.quietWake);
      this.quietUntil = until;
      this.quietWake = setTimeout(
        () => {
          this.quietWake = undefined;
          this.quietUntil = 0;
          this.pump();
        },
        until - now + 1,
      );
      this.quietWake.unref();
    }
    return until > now;
  }
  private timeoutTimer: ReturnType<typeof setInterval>;
  private createWorker: (index: number, heapMb?: number, warmup?: WorkerSource[]) => PoolWorker;
  private recentMinute = new Map<string, { at: number; program: WorkerSource }>();
  private warmingUntil = 0;
  private burst?: EthBurst;
  private reading = new Set<Pending>();
  private direct: Pending[] = [];
  // Each socket has an independent failure budget. A stalled engine turn
  // can deliver both timeout callbacks late, but does not create additional
  // failed reads on either helper.
  private readonly helperHealth = [0, 1].map(() => ({ missMs: 0, hit: false }));
  private preparedHits = 0;
  private preparedFallbacks = 0;
  private warmedFor = new Map<number, number>();

  // Before a busy close compile only, with no bar data or network request.
  // Spread the work over idle seconds. Every live request must still pass
  // the worker's exact source/input check and run against its final window.
  private prepareBurst(now: number, burst: EthBurst) {
    const due = Math.floor(now / 900000) * 900000 + 900000;
    // In the last five minutes, five 1m closes plus one 3m and one 5m
    // normally require 35 full runs. Budget five runs per base worker.
    // Recycle nearly spent base workers during the last idle period
    // before those runs, so the real jobs warm the replacements.
    const early = !!burst.prepared && this.collectedClose === due - 360000;
    const next = early ? due - 300000 : due;
    if (
      this.stopped ||
      this.collectedClose !== next - 60000 ||
      next - now < 16000 ||
      next - now > 44000 ||
      now < this.warmingUntil ||
      this.live.length ||
      this.reading.size ||
      this.direct.length ||
      this.queue.length ||
      this.shadow.length ||
      this.mirror.length ||
      this.workers.some((w) => w.busy || w.retiring || !w.ready) ||
      !(this.rssReader() < this.memoryGuardBytes * 0.8)
    )
      return;
    // Account for the actual number of full readers instead of assuming
    // the original four jobs per lane. Only consider the last completed
    // one-minute wave. Extra lanes remain reserved for a quarter close.
    const fullReaders = [...this.recentMinute.values()].filter((r) => r.at === this.collectedClose).length;
    const dueFrames = next % 1800000 === 0 ? 5 : 4;
    const needed = early
      ? ETH_BURST_RUNS
      : Math.max(ETH_BURST_RUNS, Math.ceil((fullReaders * dueFrames) / this.size));
    const candidate = this.workers
      // Compiling source on a replacement thread still discards its optimized
      // Pine runtime. Keep a healthy worker with room for the next wave. A
      // worker that has only forwarded prepared results is still cold.
      .filter(
        (w) =>
          this.warmedFor.get(w.index) !== next &&
          (early
            ? w.index < burst.base &&
              w.runs > 0 &&
              w.runs + ETH_PRE_CLOSE_RUNS + ETH_BURST_RUNS > this.maxRuns
            : w.runs === (w.preparedRuns ?? 0) || w.runs + needed > this.maxRuns),
      )
      .sort((a, b) => b.runs - a.runs)[0];
    if (!candidate) return;
    const unique = new Map<string, WorkerSource>();
    for (const s of burst.programs())
      if (s.symbol === 'ETHUSD' && s.source.length < 180000 && !/^\s*import\s/m.test(s.source))
        unique.set(s.scannerId, s);
    for (const { at, program } of this.recentMinute.values())
      if (at === this.collectedClose) unique.set(program.scannerId, program);
    // Assign different long programs to successive workers. Leave space for
    // compiled copies of the most frequent (multi-frame) readers.
    const cost = (s: WorkerSource) => Math.max(...this.dueCosts(s));
    const all = [...unique.values()].sort((a, b) => cost(b) - cost(a));
    if (!all.length) return;
    const hot = all.filter((s) => this.recentMinute.has(s.scannerId)).slice(0, 4);
    const warm = new Set<WorkerSource>();
    for (let i = candidate.index; i < all.length && warm.size < 3; i += this.size) warm.add(all[i]);
    for (let i = 0; i < hot.length && warm.size < 4; i++) warm.add(hot[(i + candidate.index) % hot.length]);
    if (!warm.size) return;
    candidate.nextWarmup = [...warm];
    this.warmedFor.set(candidate.index, next);
    this.warmingUntil = now + 1000;
    this.recycled++;
    this.recycleTimes.push(now);
    if (this.recycleTimes.length > 1000) this.recycleTimes.shift();
    log.info('ETH idle compile', { due, early, slot: candidate.index, programs: warm.size });
    this.retire(candidate, 'recycled');
  }
  // Timings are advisory only, including on the first large close after boot.
  seedEthCosts(rows: { scannerId: string; tf: string; ms: number }[]) {
    if (!this.burst) return;
    for (const row of rows.slice(0, 256)) {
      if (
        !ETH_BURST_FRAMES.includes(row.tf) ||
        !Number.isFinite(row.ms) ||
        row.ms <= 0 ||
        row.ms > this.timeoutMs
      )
        continue;
      const k = this.costKey({ scannerId: row.scannerId, symbol: 'ETHUSD', tf: row.tf });
      if (!this.liveCost.has(k)) this.liveCost.set(k, row.ms);
    }
  }
  private dueCosts(s: WorkerSource) {
    return ETH_BURST_FRAMES.map((tf) => this.liveCost.get(this.costKey({ ...s, tf })) ?? 0);
  }

  /** Only a real ETH minute immediately before the 48-reader half-hour burst may
   * trigger early recycling. Rotate one idle slot at a time, away from closes.
   * No bars, tapes or executions cross runs. The hard run cap still applies. */
  private prepareHalfHour() {
    const now = Date.now();
    if (this.burst) {
      try {
        this.prepareBurst(now, this.burst);
      } catch {
        this.warmingUntil = now + 30000;
      }
      return;
    }
    const remaining = 1800000 - (now % 1800000);
    if (
      this.stopped ||
      this.size < 4 ||
      this.maxRuns < 12 ||
      remaining < 18000 ||
      remaining > 42000 ||
      this.collectedClose !== now + remaining - 60000 ||
      now < this.warmingUntil ||
      this.live.length ||
      this.queue.length ||
      this.shadow.length ||
      this.mirror.length ||
      this.workers.some((w) => w.busy || w.retiring || !w.ready)
    )
      return;
    const candidate = this.workers.reduce((a, b) => (a.runs > b.runs ? a : b));
    if (candidate.runs < this.maxRuns - 6) return;
    const programs = [...this.recentMinute.values()]
      .filter((x) => x.at === this.collectedClose)
      .sort(
        (a, b) =>
          (this.liveCost.get(this.costKey({ ...b.program, tf: '1m' })) ?? 0) -
          (this.liveCost.get(this.costKey({ ...a.program, tf: '1m' })) ?? 0),
      )
      .slice(0, 4)
      .map((x) => x.program);
    if (!programs.length || !(this.rssReader() < this.memoryGuardBytes * 0.9)) return;
    candidate.nextWarmup = programs;
    this.warmingUntil = now + 2000;
    this.recycled++;
    this.recycleTimes.push(now);
    if (this.recycleTimes.length > 1000) this.recycleTimes.shift();
    this.retire(candidate, 'recycled');
  }

  /**
   * Workers default to one per core, capped at 12. Measured on an 8-core VM with live-shaped runs:
   * 4 workers 4.4 runs/s, 6 → 6.5, 8 → 7.5, 12 → 8.2, 16 → 7.6. Past the core count the gain turns
   * into queueing (p95 latency doubles from 8 to 16 workers), so oversubscribing is not free.
   */
  readonly maxRuns: number;
  constructor(
    size = workerBudget().workers,
    timeoutMs = 90_000,
    createWorker: (index: number, heapMb?: number, warmup?: WorkerSource[]) => PoolWorker = (
      index,
      _heapMb,
      warmup,
    ) =>
      new Worker(WORKER_FILE, {
        workerData: { index, ethWarmup: warmup },
        execArgv: ['--no-warnings=ExperimentalWarning'],
        // A script that runs away with memory must fail its own job, not take the machine down:
        // one did, filling 22 GB until the VM stopped answering. V8 ends the worker at this heap
        // size, the pool fails the job and replaces the worker.
        resourceLimits: { maxOldGenerationSizeMb: _heapMb ?? WORKER_HEAP_MB },
      }),
    maxRuns = WORKER_MAX_RUNS,
    burst?: EthBurst,
  ) {
    this.burst = burst;
    this.maxRuns = maxRuns;
    this.size = size;
    const base = burst?.base ?? size;
    this.reserved = size - base + (base >= 4 ? Math.round(base / 4) : 0);
    this.timeoutMs = timeoutMs;
    this.createWorker = createWorker;
    const b = workerBudget();
    log.info(
      `worker pool: ${size} workers × ${this.burst?.heapMb ?? WORKER_HEAP_MB} MB heap, recycled after ${maxRuns} runs (memory limit ${b.limitMb} MB fits ${b.workers})`,
    );
    for (let i = 0; i < size; i++) this.spawn(i);
    this.timeoutTimer = setInterval(() => this.reapTimeouts(), 5_000);
    this.timeoutTimer.unref();
    this.memoryTimer = setInterval(() => {
      this.reapMemory();
      if (this.recentMinute.size) this.prepareHalfHour();
    }, 1_000);
    this.memoryTimer.unref();
  }

  /**
   * The memory watchdog (decision 98). A worker's heap cap bounds V8 objects only; a script that
   * fills typed arrays grows the process outside every cap until the kernel kills it, and one did
   * at 8 GB with nothing logged. While any job runs, the process's resident size is sampled every
   * second; past `memoryGuardBytes` the lowest-priority busy workers are retired.
   * Aggregate pressure is transient, not a permanent verdict against a scanner.
   */
  // decision 140: 72% of the limit (7.2 GB of the service's 10 GB), under its 8 GB throttle; 60% tripped on a busy bar close
  memoryGuardBytes = Math.round(memoryLimitBytes() * 0.72);
  /** Replaceable in tests. */
  rssReader: () => number = memoryUsedBytes;
  private memoryTimer: ReturnType<typeof setInterval>;
  memoryRetirements = 0;
  reapMemory(): void {
    if (!this.workers.some((w) => w.busy)) return;
    const rss = this.rssReader();
    if (!(rss > this.memoryGuardBytes)) return;
    const mb = Math.round(rss / 1048576);
    // This is aggregate service memory, including idle workers and retained allocations.
    // Even one busy worker is not evidence that its script caused the pressure.
    // Retire work for safety, but reserve permanent memory verdicts for attributable failures.
    const busy = this.workers.filter((w) => w.busy).length;
    // decision 201: the guard takes the least urgent work first — background (screens, shadow scans), then the mirror
    // tier (the shadow book's positions), and only then the account's own live runs. It used to retire every busy worker
    // at once, so a burst of shadow work cost the account its bar-close scans (46 memory-shared aborts in one log).
    const tier = (s: (typeof this.workers)[number]) =>
      s.busy?.priority === 'live'
        ? 3
        : s.busy?.priority === 'mirror'
          ? 2
          : s.busy?.priority === 'shadow'
            ? 1
            : 0;
    const lowest = Math.min(...this.workers.filter((w) => w.busy).map(tier));
    for (const slot of this.workers) {
      const p = slot.busy;
      if (!p || tier(slot) !== lowest) continue;
      this.memoryRetirements++;
      log.warn(
        `job ${p.job.scannerId} on ${p.job.symbol}: resident ${mb} MB over the ${Math.round(this.memoryGuardBytes / 1048576)} MB guard while it ran with ${busy} busy; terminating worker ${slot.index}`,
      );
      this.retire(slot, `memory-shared: resident ${mb} MB over the guard with ${busy} runs in progress`);
    }
  }

  /** Jobs completed since start (the ops monitor turns the delta into runs per hour). */
  completed = 0;
  get stats() {
    return {
      size: this.size,
      reserved: this.reserved,
      lowerTierQuietUntil: this.quietUntil,
      queued:
        this.queue.length + this.live.length + this.mirror.length + this.shadow.length + this.direct.length,
      queuedLive: this.live.length + this.direct.length,
      preparedInFlight: this.reading.size,
      preparedHits: this.preparedHits,
      preparedFallbacks: this.preparedFallbacks,
      queuedMirror: this.mirror.length,
      queuedShadow: this.shadow.length,
      expiredShadow: this.expiredShadow,
      completed: this.completed,
      busy: this.workers.filter((w) => w.busy).length,
      expiredLive: this.expiredLive,
      expiredMirror: this.expiredMirror,
      expiredBackground: this.expiredBackground,
      recycled: this.recycled,
      maxRuns: this.maxRuns,
      sharing: { ...this.sharing.stats },
    };
  }
  private expiredLive = 0;
  private expiredMirror = 0;
  /** Workers replaced after `WORKER_MAX_RUNS` jobs, for the status page. */
  recycled = 0;
  private recycleTimes: number[] = [];
  /** Planned recycles within the trailing window, so a crash-loop monitor can leave them out of its respawn count. */
  recyclesWithin(windowMs: number, now = Date.now()): number {
    const cut = now - windowMs;
    let i = this.recycleTimes.length - 1,
      n = 0;
    while (i >= 0 && this.recycleTimes[i] >= cut) {
      n++;
      i--;
    }
    return n;
  }

  private fail(p: Pending, error: string) {
    p.resolve({
      id: p.job.id,
      ok: false,
      error,
      ms: p.startedAt === undefined ? 0 : Date.now() - p.startedAt,
      bars: p.job.bars.length,
      lastBarTime: p.job.bars.at(-1)?.time ?? 0,
      warnings: 0,
      alerts: [],
      shapes: [],
      labels: [],
      plots: [],
    });
  }

  /**
   * Replace every worker: idle ones now, busy ones as soon as their job completes. The ops monitor
   * calls this when resident memory nears the cgroup limit, so the leak (decision 68) is returned
   * before the kernel takes the whole process.
   */
  recycleAll(): number {
    let n = 0;
    for (const slot of this.workers) {
      if (!slot || slot.retiring) continue;
      if (slot.busy) {
        slot.runs = Math.max(slot.runs, this.maxRuns - 1);
        continue;
      }
      this.recycled++;
      this.recycleTimes.push(Date.now());
      this.retire(slot, 'recycled');
      n++;
    }
    return n;
  }

  private retire(slot: Slot, error: string) {
    if (slot.retiring) return;
    slot.retiring = true;
    slot.ready = false;
    if (slot.busy) {
      this.fail(slot.busy, error);
      slot.busy = null;
    }
    // The eventual exit event replaces this slot exactly once.
    void slot.w.terminate().catch((e) => log.error(`worker ${slot.index} termination failed: ${String(e)}`));
    // decision 184: a worker wedged in native code may never exit; after a grace the slot is replaced anyway
    const t = setTimeout(() => {
      if (this.stopped || this.workers[slot.index] !== slot) return;
      log.error(
        `worker ${slot.index} did not exit ${RETIRE_GRACE_MS / 1000}s after termination; replacing it`,
      );
      this.spawn(slot.index);
    }, RETIRE_GRACE_MS);
    t.unref?.();
  }

  private spawn(index: number, warmup?: WorkerSource[]) {
    if (this.stopped) return;
    const w = this.createWorker(index, this.burst?.heapMb, warmup);
    const slot: Slot = {
      w,
      programs: warmup?.map((p) => p.scannerId),
      busy: null,
      index,
      ready: false,
      retiring: false,
      runs: 0,
    };
    this.workers[index] = slot;
    if (warmup?.length) {
      // A compiler stall must not take a slot into the next close. Retry cold.
      const watchdog = setTimeout(() => {
        if (!this.stopped && this.workers[index] === slot && !slot.ready && !slot.retiring)
          this.retire(slot, 'idle preparation timeout');
      }, 5000);
      watchdog.unref();
    }
    w.on('message', (msg: WorkerResult & { ready?: boolean; prefixHit?: boolean }) => {
      if (this.stopped || slot.retiring || this.workers[index] !== slot) return;
      if (msg.ready) {
        slot.ready = true;
        this.pump();
        return;
      }
      const p = slot.busy;
      if (p && p.job.id === msg.id) {
        slot.busy = null;
        slot.runs++;
        this.completed++;
        // A validated prefix ran outside this worker. Its program did not
        // enter the local six-program cache. Count every job for recycling.
        const prepared = msg.prefixHit === true;
        if (prepared) {
          slot.preparedRuns = (slot.preparedRuns ?? 0) + 1;
          delete msg.prefixHit;
        }
        if (msg.ok && !prepared && p.job.symbol === 'ETHUSD') {
          slot.programs = [
            p.job.scannerId,
            ...(slot.programs ?? []).filter((id) => id !== p.job.scannerId),
          ].slice(0, 6);
        }
        if (p.priority === 'live' && msg.ok && Number.isFinite(msg.ms) && msg.ms > 0) {
          if (
            p.ethClose &&
            p.job.tf === '1m' &&
            p.job.symbol === 'ETHUSD' &&
            p.job.source.length < 180000 &&
            !/^\s*import\s/m.test(p.job.source)
          ) {
            const { scannerId, source, symbol, inputs } = p.job;
            this.recentMinute.set(scannerId, {
              at: p.ethClose.at,
              program: { scannerId, source, symbol, inputs: inputs && { ...inputs } },
            });
            if (this.recentMinute.size > 32) this.recentMinute.delete(this.recentMinute.keys().next().value!);
          }
          const key = this.costKey(p.job);
          const old = this.liveCost.get(key) ?? msg.ms;
          this.liveCost.delete(key);
          this.liveCost.set(key, (old + msg.ms) / 2);
          if (this.liveCost.size > 2048) this.liveCost.delete(this.liveCost.keys().next().value!);
        }
        p.resolve(msg);
        if (slot.runs >= this.maxRuns) {
          this.recycled++;
          this.recycleTimes.push(Date.now());
          if (this.recycleTimes.length > 1000) this.recycleTimes.splice(0, this.recycleTimes.length - 1000);
          this.retire(slot, 'recycled');
        }
        this.pump();
      }
    });
    w.on('error', (err: Error & { code?: string }) => {
      // name the job that exhausted its heap, so a runaway script identifies itself in the log
      if (err.code === 'ERR_WORKER_OUT_OF_MEMORY')
        log.error(
          `worker ${index} ran out of memory (cap ${this.burst?.heapMb ?? WORKER_HEAP_MB} MB) on ${slot.busy?.job.scannerId ?? '?'} ${slot.busy?.job.symbol ?? ''}`,
        );
      log.error(`worker ${index} crashed: ${err.message}`);
      this.retire(slot, 'worker crashed: ' + err.message);
    });
    w.on('exit', (code: number) => {
      if (this.workers[index] !== slot) return;
      slot.ready = false;
      slot.retiring = true;
      if (slot.busy) {
        this.fail(slot.busy, `worker exited with ${code}`);
        slot.busy = null;
      }
      if (!this.stopped) {
        // decision 184: a spawn that fails (EAGAIN, ENOMEM) is retried rather than thrown out of the exit listener
        try {
          // A slow exit or new demand cancels optional preparation.
          const period = this.burst ? 900000 : 1800000;
          const delay = period - (Date.now() % period);
          this.spawn(
            index,
            slot.nextWarmup && delay >= 15000 && delay <= (this.burst ? 44000 : 42000) && !this.live.length
              ? slot.nextWarmup
              : undefined,
          );
        } catch (e) {
          log.error(
            `worker ${index} could not be respawned: ${String(e)}; retrying in ${RETIRE_GRACE_MS / 1000}s`,
          );
          const t = setTimeout(() => {
            if (!this.stopped && this.workers[index] === slot) {
              try {
                this.spawn(index);
              } catch (e2) {
                log.error(`worker ${index} respawn failed again: ${String(e2)}`);
              }
            }
          }, RETIRE_GRACE_MS);
          t.unref?.();
        }
      }
    });
  }

  /**
   * `deadlineMs` gives a background job the same protection live jobs have: if it is still queued
   * when the deadline passes it is dropped rather than run. A shadow scan whose bar is already too
   * old to trade costs a worker and produces a signal the engine will reject as stale — the worst of
   * both, and the reason 48% of signals were being discarded on the VM.
   */
  async run(job: Omit<WorkerJob, 'id'>, opts: RunOptions = {}): Promise<WorkerResult> {
    if (opts.ethClose && !ETH_BURST_FRAMES.includes(job.tf)) opts = { ...opts, ethClose: undefined };
    const close = opts.ethClose;
    if (close && opts.priority === 'live' && job.symbol === 'ETHUSD') {
      // Rank still orders closes, exposure within a frame, and ties across frames.
      const urgency = (close.exposed ? 4 : 0) + (job.tf === '1m' ? 2 : job.tf === '30m' ? 1 : 0);
      opts = { ...opts, rank: Number.MAX_SAFE_INTEGER - close.at + urgency };
      if (close.at > this.collectedClose) {
        this.collectedClose = close.at;
        for (const h of this.helperHealth) {
          h.missMs = 0;
          h.hit = false;
        }
        this.preparedHits = 0;
        this.preparedFallbacks = 0;
        this.dispatchedByFrame.clear();
        this.dueFrames = ETH_BURST_FRAMES.filter((tf) => close.at % (TF_SECONDS[tf] * 1000) === 0);
        clearTimeout(this.closeTimer);
        this.collectingUntil = 0;
        if (this.dueFrames.length > 1) {
          const grace = this.size >= this.dueFrames.length ? ETH_FRAME_GRACE_MS : ETH_SMALL_POOL_WINDOW_MS;
          this.collectingUntil = Date.now() + grace;
          this.closeTimer = setTimeout(() => {
            this.collectingUntil = 0;
            this.pump();
          }, grace);
          this.closeTimer.unref();
        }
      }
    }
    return this.sharing.execute({ legacyConditionTitles: readingLegacy().has(job.scannerId), ...job }, opts);
  }

  private async runFresh(
    job: Omit<WorkerJob, 'id'>,
    opts: RunOptions,
    now: number,
    observe?: (pending: Pending) => void,
  ): Promise<WorkerResult> {
    if (job.footprints === undefined && /\brequest\.footprint\s*\(/.test(job.source)) {
      try {
        job = { ...job, footprints: (await this.footprintLoader?.(job)) ?? [] };
      } catch {
        job = { ...job, footprints: [] };
      }
    }
    return new Promise((resolve) => {
      const live = (opts.priority ?? 'background') === 'live';
      const ttl = opts.deadlineMs ?? (live ? LIVE_QUEUE_DEADLINE_MS : undefined);
      const p: Pending = {
        job: { legacyConditionTitles: readingLegacy().has(job.scannerId), ...job, id: this.nextId++ },
        resolve,
        queuedAt: now,
        ethClose: opts.ethClose,
        dispatched: opts.dispatched,
        deadline: ttl === undefined ? undefined : now + ttl,
        live: live || opts.priority === 'mirror',
        priority: opts.priority ?? 'background',
        rank: opts.rank,
      };
      if (this.stopped) {
        this.fail(p, 'worker pool stopped');
        return;
      }
      // A scheduling hint only. The worker still requires a complete match
      // against the live request and falls back to a full run on every miss.
      if (this.burst && live && p.ethClose && (this.burst.prepared || p.ethClose.at % 900000 === 0))
        p.prefixCandidate = prefixEligible(p.job, now);
      observe?.(p);
      if ((live || opts.priority === 'mirror') && p.rank !== undefined) {
        // Decision 268: every bar close of a longer timeframe lands with the closes of the shorter ones (a 4h close is also a
        // 1h and a 15m close), and a plain first-in-first-out queue made the 4h scan wait behind two dozen shorter ones.
        // A ranked job goes ahead of queued jobs of lower rank and behind higher ranks.
        // Mirror ranking serves account exits and qualified copy candidates before
        // shadow-only positions, without moving any job above the live tier.
        const queue = live
          ? p.prefixCandidate &&
            this.burst?.prepared &&
            this.helperHealth[prefixLane(p.job.scannerId)].missMs < 4 * 180
            ? this.direct
            : this.live
          : this.mirror;
        // Give expensive jobs a head start only within the same ranked live close.
        // Keep FIFO for short or unknown jobs, mirrors and previous closes.
        const cost = live ? (this.liveCost.get(this.costKey(p.job)) ?? 0) : 0;
        const bar = p.job.bars.at(-1)?.time;
        const at = queue.findIndex((q) => {
          if (q.rank !== p.rank) return (q.rank ?? -Infinity) < p.rank!;
          if (p.ethClose && q.ethClose) {
            const other = this.liveCost.get(this.costKey(q.job)) ?? 0;
            // Start expensive work early, then favor fast completions on the remaining lanes.
            return cost >= ETH_LONG_JOB_MS || other >= ETH_LONG_JOB_MS ? cost > other : cost < other;
          }
          if (cost < 2500 || bar === undefined || q.job.tf !== p.job.tf || q.job.bars.at(-1)?.time !== bar)
            return false;
          return cost > (this.liveCost.get(this.costKey(q.job)) ?? 0);
        });
        if (at < 0) queue.push(p);
        else queue.splice(at, 0, p);
      } else
        (live
          ? this.live
          : opts.priority === 'mirror'
            ? this.mirror
            : opts.priority === 'shadow'
              ? this.shadow
              : this.queue
        ).push(p);
      // Let the synchronous burst from one candle enqueue its exit readers
      // before giving that frame a worker. No wait for another exchange tick.
      if (
        p.ethClose?.at === this.collectedClose &&
        this.dueFrames.length > 1 &&
        this.size >= this.dueFrames.length
      ) {
        if (!this.dispatchQueued) {
          this.dispatchQueued = true;
          queueMicrotask(() => {
            this.dispatchQueued = false;
            this.pump();
          });
        }
      } else this.pump();
    });
  }

  /** Only the current ETH close competes for these slots. Older closes retain precedence. */
  private framePick(idle: number, now: number): number {
    const collecting = now < this.collectingUntil;
    const narrow = this.size < this.dueFrames.length;
    const starts = this.dispatchedByFrame;
    const reserve = collecting && !narrow ? this.dueFrames.filter((tf) => !starts.has(tf)).length : 0;
    const active = new Map<string, number>();
    for (const { busy } of this.workers) {
      if (busy?.ethClose?.at !== this.collectedClose) continue;
      active.set(busy.job.tf, (active.get(busy.job.tf) ?? 0) + 1);
    }

    // One first pick per due frame. Share spare workers between queued exits,
    // then the least occupied frames. Counts break ties even with one worker.
    let pick = -1;
    // Once every due frame and exposed reader has had priority, give a
    // frame with many outstanding full runs a proportional share of lanes.
    const backlog = new Map<string, number>();
    if (this.burst && this.collectedClose % 900000 === 0)
      for (const p of this.live) {
        if (p.ethClose?.at !== this.collectedClose) break;
        const tf = p.job.tf;
        backlog.set(tf, (backlog.get(tf) ?? 0) + 1);
      }
    const load = (tf: string) => (active.get(tf) ?? 0) / Math.sqrt(backlog.get(tf) ?? 1);
    // Each helper serves all frames. Stagger its clients to keep its 180ms
    // deadline during a shared close. Give short checks another slot as
    // they finish, even while long HTF jobs are running on the other cores.
    // Never withhold a worker or let a lower priority pass an exposed job.
    const burst = backlog.size > 0;
    const preferPrefix =
      burst &&
      this.workers.filter(
        ({ busy }) =>
          busy?.prefixCandidate &&
          busy.ethClose?.at === this.collectedClose &&
          busy.startedAt !== undefined &&
          now - busy.startedAt <= 180,
      ).length < 3;
    const preferred = (i: number) => burst && !!this.live[i].prefixCandidate === preferPrefix;
    const seen = new Map<string, number>();
    for (let i = 0; i < this.live.length; i++) {
      const {
        job: { tf },
        ethClose,
      } = this.live[i];
      if (ethClose?.at !== this.collectedClose) break;
      const first = seen.get(tf);
      if (
        first !== undefined &&
        (!burst || this.live[first].rank !== this.live[i].rank || preferred(first) || !preferred(i))
      )
        continue;
      seen.set(tf, i);
      if (collecting && narrow && !ethClose.exposed && (tf !== '1m' || starts.has(tf))) continue;
      if (idle <= reserve && starts.has(tf)) continue;
      if (pick !== -1) {
        const best = this.live[pick];
        const other = best.job.tf;
        const order =
          Number(starts.has(tf)) - Number(starts.has(other)) ||
          Number(best.ethClose!.exposed) - Number(ethClose.exposed) ||
          Number(preferred(pick)) - Number(preferred(i)) ||
          load(tf) - load(other) ||
          (starts.get(tf) ?? 0) - (starts.get(other) ?? 0);
        if (order >= 0) continue;
      }
      pick = i;
    }
    return pick;
  }

  /**
   * Next job to dispatch: live first, then background, dropping anything that waited past its
   * deadline. Background work never takes the last `reserved` workers, so a warm-up sweep of
   * 4,000-bar backtests cannot leave a bar close waiting for a free worker.
   */
  private pullLive(index: number): Pending {
    const head = this.live[index];

    const long = (p: Pending) =>
      (this.liveCost.get(this.costKey(p.job)) ?? 0) >= (head.ethClose ? ETH_LONG_JOB_MS : 2500);
    if (this.live.length > 1 && long(head) && !head.prefixCandidate) {
      const occupied = this.workers.filter((w) => w.busy?.priority === 'live' && long(w.busy)).length;
      if (head.ethClose && occupied >= Math.ceil(this.size / 4)) {
        const next = this.live.findIndex(
          (p) =>
            p.rank === head.rank &&
            p.job.tf === head.job.tf &&
            p.prefixCandidate === head.prefixCandidate &&
            !long(p),
        );
        // A busy 15m frame can repeatedly skip its longest reader. Once
        // STRAT has waited a long job's worth, honor its existing turn.
        // framePick has already selected the frame and exposure rank.
        const waited =
          this.burst &&
          head.ethClose.at % 900000 === 0 &&
          head.job.scannerId === 'strat-trap-vwap-engine-author-native' &&
          Date.now() - head.queuedAt >= ETH_LONG_JOB_MS;
        if (!waited && next > 0) return this.live.splice(next, 1)[0];
      } else if (!head.ethClose && occupied >= Math.ceil(this.size / 2)) {
        const bar = head.job.bars.at(-1)?.time;
        for (let i = 1; bar !== undefined && i < this.live.length; i++) {
          const candidate = this.live[i];
          if (
            candidate.rank !== head.rank ||
            candidate.job.tf !== head.job.tf ||
            candidate.job.bars.at(-1)?.time !== bar
          )
            break;
          if (!long(candidate)) return this.live.splice(i, 1)[0];
        }
      }
    }
    return this.live.splice(index, 1)[0];
  }
  private next(
    canTakeReserved: boolean,
    closeQuiet: boolean,
    idle: number,
    onlyClose?: number,
  ): Pending | undefined {
    const now = Date.now();
    const expired = (p: Pending) => p.deadline !== undefined && now > p.deadline;
    while (this.live.length) {
      const first = this.live[0];
      if (onlyClose !== undefined && first.ethClose?.at !== onlyClose) return;
      const parallel = first.ethClose?.at === this.collectedClose && this.dueFrames.length > 1;
      const index = parallel && !expired(first) ? this.framePick(idle, now) : 0;
      if (index < 0) return undefined;
      const p = this.pullLive(index);
      if (expired(p)) {
        this.expiredLive++;
        this.fail(p, `expired after ${Math.round((now - p.queuedAt) / 1000)}s in the queue`);
        continue;
      }
      return p;
    }
    if (onlyClose !== undefined) return;
    while (this.mirror.length) {
      // Account exits keep their reserved lane. A shadow-only close can arrive
      // before the clock announces the account closes for the same instant.
      if (closeQuiet && this.mirror[0].rank !== undefined && this.mirror[0].rank! < 3) return undefined;
      const p = this.mirror.shift()!;
      if (expired(p)) {
        this.expiredMirror++;
        this.fail(p, `dropped after ${Math.round((now - p.queuedAt) / 1000)}s queued: too late to be useful`);
        continue;
      }
      return p;
    }
    if (!canTakeReserved) return undefined;
    while (this.shadow.length) {
      const p = this.shadow.shift()!;
      if (expired(p)) {
        this.expiredShadow++;
        this.fail(p, `dropped after ${Math.round((now - p.queuedAt) / 1000)}s queued: too late to be useful`);
        continue;
      }
      return p;
    }
    while (this.queue.length) {
      const p = this.queue.shift()!;
      if (expired(p)) {
        this.expiredBackground++;
        this.fail(p, `dropped after ${Math.round((now - p.queuedAt) / 1000)}s queued: too late to be useful`);
        continue;
      }
      return p;
    }
    return undefined;
  }

  private enqueueFallback(p: Pending) {
    const next = this.live.findIndex((q) => (q.rank ?? -Infinity) < p.rank!);
    this.live.splice(next < 0 ? this.live.length : next, 0, p);
  }

  // The helper has one JS thread. A second simultaneous read would spend
  // its 180 ms deadline behind the first. Start each clock only when the
  // helper is available. All waiting time still counts towards the original
  // queue age and live deadline. A prepared answer already ran in
  // the isolated helper. Do not retire full Pine workers for forwarding it.
  // Misses keep their queue age, deadline, rank, exposure and original job.
  private readPrepared() {
    const lookup = this.burst?.prepared;
    if (!lookup) return;
    // The services have independent heaps and sockets. Never queue a
    // second lookup on the same socket owner or start an expiry clock
    // for work still waiting in the pool.
    while (this.reading.size < 2 && this.direct.length) {
      const busy = new Set([...this.reading].map((p) => prefixLane(p.job.scannerId)));
      const i = this.direct.findIndex((p) => !busy.has(prefixLane(p.job.scannerId)));
      if (i < 0) return;
      const [p] = this.direct.splice(i, 1);
      const at = Date.now();
      if (p.deadline !== undefined && at > p.deadline) {
        this.expiredLive++;
        this.fail(p, 'expired waiting for a prepared result');
        continue;
      }
      this.reading.add(p);
      const finish = (out: WorkerResult | null, failed = false) => {
        if (!this.reading.delete(p) || this.stopped) return;
        const now = Date.now();
        const sameClose = p.ethClose?.at === this.collectedClose;
        const lane = prefixLane(p.job.scannerId);
        const health = this.helperHealth[lane];
        if (p.deadline !== undefined && now > p.deadline) {
          this.expiredLive++;
          this.fail(p, 'expired awaiting a prepared result');
        } else if (
          out?.ok &&
          out.id === p.job.id &&
          out.lastBarTime === p.job.bars.at(-1)?.time &&
          out.bars === p.job.bars.length &&
          out.ms >= 0 &&
          out.ms <= 180 &&
          now - at <= 180
        ) {
          if (sameClose) {
            this.preparedHits++;
            health.missMs = 0;
            health.hit = true;
          }
          p.startedAt = at;
          try {
            p.dispatched?.(Math.max(0, at - p.queuedAt), p.queuedAt, at);
          } catch {
            // Timing is advisory.
          }
          p.onDispatch?.();
          this.completed++;
          p.resolve(out);
        } else {
          p.prefixCandidate = false;
          p.job = { ...p.job, prefixChecked: true };
          this.enqueueFallback(p);
          if (sameClose && this.collectedClose % 900000 === 0)
            log.info('ETH prepared job fallback', {
              close: this.collectedClose,
              scanner: p.job.scannerId,
              tf: p.job.tf,
              elapsed: now - at,
              reason: failed ? 'error' : now - at >= 180 ? 'late' : out ? 'invalid' : 'miss',
            });
          // A changed window may miss quickly. Bound each attempted read by
          // its socket deadline, even if the callback was delivered later.
          // Still trip on four consecutive timeouts or two startup errors.
          if (sameClose) {
            this.preparedFallbacks++;
            health.missMs += failed ? (health.hit ? 180 : 360) : Math.min(180, Math.max(0, now - at));
            if (health.missMs >= 4 * 180) {
              for (let i = 0; i < this.direct.length;) {
                const q = this.direct[i];
                if (q.ethClose?.at === this.collectedClose && prefixLane(q.job.scannerId) === lane) {
                  this.direct.splice(i, 1);
                  this.enqueueFallback(q);
                } else i++;
              }
              log.info('ETH preparation misses, using regular workers', { close: this.collectedClose, lane });
            }
          }
        }
        if (sameClose && this.collectedClose % 900000 === 0 && !this.direct.length && !this.reading.size)
          log.info('ETH preparation drain', {
            close: this.collectedClose,
            hits: this.preparedHits,
            fallbacks: this.preparedFallbacks,
            elapsed: now - this.collectedClose,
          });
        this.pump();
      };
      void Promise.resolve()
        .then(() => (this.stopped ? null : lookup(p.job)))
        .then(finish, () => finish(null, true));
    }
  }

  private pump() {
    if (this.stopped) return;
    this.readPrepared();
    const base = this.burst?.base ?? this.size;
    const idle = this.workers.filter((w) => w.ready && !w.retiring && !w.busy);
    // Slots beyond base can only service the matching ETH live wave.
    const freeBase = () => idle.filter((w) => w.index < base).length;
    while (
      idle.length &&
      (this.queue.length || this.live.length || this.mirror.length || this.shadow.length)
    ) {
      const burstClose = this.live[0]?.ethClose?.at;
      const expanded =
        !!this.burst && !!burstClose && burstClose === this.collectedClose && burstClose % 900000 === 0;
      // During frame collection the dispatcher and its two helpers also
      // need CPU. Leave the cap in place until all frames have started
      // and two checks succeeded without a fallback. The original drain
      // and 400 ms timer still release it independently.
      const progressing =
        this.preparedHits >= 2 &&
        !this.preparedFallbacks &&
        this.dispatchedByFrame.size === this.dueFrames.length;
      const collecting =
        expanded &&
        !progressing &&
        this.collectingUntil > Date.now() &&
        (this.direct.length > 0 || this.reading.size > 0);
      const available = collecting
        ? Math.max(0, base - 2 - (this.size - idle.length))
        : expanded
          ? idle.length
          : freeBase();
      if (!available) break;
      const busyOnBackground = this.workers.filter((w) => w.busy && !w.busy.live).length;
      const quiet = this.lowerTierQuiet(Date.now());
      // Count only eligible workers when reserving the first start for each
      // frame. Expiring the last job in a burst must not let another tier
      // borrow a burst-only slot.
      const p = this.next(
        busyOnBackground < this.size - this.reserved && !quiet,
        quiet,
        available,
        expanded && !freeBase() ? burstClose : undefined,
      );
      if (!p) return;
      // Affinity may select an idle slot, never a different job or a later start.
      const allowed = (w: Slot) => w.index < base || (expanded && p.ethClose?.at === burstClose);
      let chosen = idle.findIndex(allowed);
      if (p.ethClose) {
        const id = p.job.scannerId;
        const warm = (w: Slot) => !!w.programs?.includes(id);
        // Spread real STRAT runs across idle base workers in the five
        // minutes before a shared close. There are no speculative runs.
        // WorkerPrograms still checks the full source and current inputs.
        const rotate =
          !expanded && p.ethClose.at % 900000 >= 600000 && id === 'strat-trap-vwap-engine-author-native';
        const score = (w: Slot) => {
          if (!this.burst) return warm(w) ? 0 : 1;
          const tier = this.maxRuns + 1;
          if (rotate) return (warm(w) ? tier : 0) + w.runs;
          // Prefer a matching program, then an exercised runtime, then
          // the slot with the most room before the hard recycle limit.
          if (expanded) return (warm(w) ? 0 : 2 * tier) + (w.runs ? 0 : tier) + w.runs;
          return (warm(w) ? 0 : ETH_BURST_RUNS) + w.runs;
        };
        for (let i = chosen + 1; i < idle.length; i++)
          if (allowed(idle[i]) && score(idle[i]) < score(idle[chosen])) chosen = i;
      }
      const [slot] = idle.splice(chosen, 1);
      slot.busy = p;
      if (p.ethClose?.at === this.collectedClose) {
        const starts = this.dispatchedByFrame;
        starts.set(p.job.tf, (starts.get(p.job.tf) ?? 0) + 1);
      }
      p.startedAt = Date.now();
      try {
        p.dispatched?.(Math.max(0, p.startedAt - p.queuedAt), p.queuedAt, p.startedAt);
      } catch {
        /* timing is advisory */
      }
      p.onDispatch?.();
      try {
        // Reader optimization and burst capacity are independent. Non-quarter
        // closes still use the base lanes. Only tag a current, full live job.
        const aligned =
          this.burst &&
          p.priority === 'live' &&
          !p.prefixCandidate &&
          p.ethClose?.at === this.collectedClose &&
          p.job.symbol === 'ETHUSD' &&
          p.job.tailBars === 3 &&
          p.job.bars.length === 1000 &&
          p.job.bars.at(-1)!.time + TF_SECONDS[p.job.tf] * 1000 === this.collectedClose;
        const quarter = expanded && p.ethClose?.at === burstClose && p.live && !p.prefixCandidate;
        slot.w.postMessage(
          quarter
            ? { ...p.job, ethQuarterClose: burstClose }
            : aligned && this.collectedClose % 900000 !== 0
              ? { ...p.job, ethLiveClose: this.collectedClose }
              : p.job,
        );
      } catch (e) {
        this.retire(slot, `worker dispatch failed: ${String(e)}`);
      }
    }
  }

  private reapTimeouts() {
    const now = Date.now();
    for (const slot of this.workers) {
      const p = slot.busy;
      if (p?.startedAt !== undefined && now - p.startedAt > this.timeoutMs) {
        log.warn(`job ${p.job.scannerId} timed out; terminating worker ${slot.index}`);
        this.retire(slot, `timeout after ${this.timeoutMs}ms`);
      }
    }
    this.sweepExpired(now);
  }

  /** Decision 184: a queued job's deadline holds even when no worker is ready to pull it (every worker retiring or wedged). */
  private sweepExpired(now = Date.now()) {
    const drop = (q: Pending[], count: () => void, why: string) => {
      for (let i = q.length - 1; i >= 0; i--) {
        const p = q[i];
        if (p.deadline !== undefined && now > p.deadline) {
          q.splice(i, 1);
          count();
          this.fail(p, `${why} after ${Math.round((now - p.queuedAt) / 1000)}s in the queue`);
        }
      }
    };
    drop(this.direct, () => this.expiredLive++, 'expired');
    drop(this.live, () => this.expiredLive++, 'expired');
    drop(this.mirror, () => this.expiredMirror++, 'dropped');
    drop(this.shadow, () => this.expiredShadow++, 'dropped');
    drop(this.queue, () => this.expiredBackground++, 'dropped');
  }

  async stop() {
    clearTimeout(this.closeTimer);
    this.stopped = true;
    clearTimeout(this.quietWake);
    clearInterval(this.timeoutTimer);
    clearInterval(this.memoryTimer);
    for (const p of [
      ...this.direct.splice(0),
      ...this.reading,
      ...this.live.splice(0),
      ...this.mirror.splice(0),
      ...this.shadow.splice(0),
      ...this.queue.splice(0),
    ])
      this.fail(p, 'worker pool stopped');
    this.reading.clear();
    for (const slot of this.workers) {
      slot.retiring = true;
      slot.ready = false;
      if (slot.busy) {
        this.fail(slot.busy, 'worker pool stopped');
        slot.busy = null;
      }
    }
    // A worker wedged in native code may never acknowledge terminate(): the nightly job sat two hours on
    // this await (12 Oct). Ten seconds is all a stop waits; the process exit reaps what is left.
    await Promise.race([
      Promise.all(this.workers.map((s) => s.w.terminate().catch(() => undefined))),
      new Promise<void>((r) => setTimeout(r, 10_000).unref()),
    ]);
  }
}
