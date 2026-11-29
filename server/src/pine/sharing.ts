import { createHash } from 'node:crypto';
import type { WorkerJob, WorkerResult } from './worker.ts';

type Job = Omit<WorkerJob, 'id'>;
type Options = { priority?: 'live' | 'mirror' | 'shadow' | 'background'; deadlineMs?: number; rank?: number };
export interface SharePending {
  job: WorkerJob;
  startedAt?: number;
  deadline?: number;
  onDispatch?: () => void;
}
type Run = (
  job: Job,
  opts: Options,
  at: number,
  observe?: (p: SharePending) => void,
) => Promise<WorkerResult>;
const tiers = { live: 0, mirror: 1, shadow: 2, background: 3 };

/** Only bounded, closed-input scans share; external series and ledgers require independent observations. */
export function scanShareKey(job: Job, opts: Options): string | null {
  if (
    !opts.priority ||
    opts.priority === 'background' ||
    job.tailBars === 'all' ||
    job.ledger ||
    job.footprints !== undefined ||
    /\bimport\s+/.test(job.source) ||
    /\brequest\s*(?:\.|_)\s*\w+\s*\(/.test(job.source)
  )
    return null;
  const ordered = {
    ...job,
    inputs: job.inputs
      ? Object.fromEntries(Object.entries(job.inputs).sort(([a], [b]) => a.localeCompare(b, 'en')))
      : undefined,
  };
  // Explicitly include every worker field, including future fields; object insertion order is normalized.
  try {
    const text = JSON.stringify(
      Object.fromEntries(Object.entries(ordered).sort(([a], [b]) => a.localeCompare(b, 'en'))),
      (_k, v) => {
        if (typeof v === 'number' && !Number.isFinite(v)) throw Error('nonfinite');
        return v;
      },
    );
    return createHash('sha256').update(text).digest('hex');
  } catch {
    return null;
  }
}
interface Shared {
  result: Promise<WorkerResult>;
  pending?: SharePending;
  tier: number;
  rank: number;
  consumers: number;
  started: Set<() => void>;
}

/** In-flight sharing only. The original job retains its queue, budget and reserved-worker ownership. */
export class ScanSharing {
  private inflight = new Map<string, Shared>();
  readonly stats = { unique: 0, joined: 0, expiredConsumers: 0 };
  private run: Run;
  private liveDeadline: number;
  constructor(run: Run, liveDeadline: number) {
    this.run = run;
    this.liveDeadline = liveDeadline;
  }
  execute(job: Job, opts: Options): Promise<WorkerResult> {
    const at = Date.now(),
      ttl = opts.deadlineMs ?? (opts.priority === 'live' ? this.liveDeadline : undefined);
    const deadline = ttl === undefined ? undefined : at + ttl;
    const key = scanShareKey(job, opts);
    if (!key) {
      this.stats.unique++;
      return this.run(job, opts, at);
    }
    // Bind dispatch and any retry to the inputs just hashed, not the caller's mutable arrays.
    job = structuredClone(job);
    const tier = tiers[opts.priority!],
      rank = opts.rank ?? -Infinity,
      old = this.inflight.get(key);
    // A caller never lends its reserved lane to lower priority work or extends another job's queue lifetime.
    if (old && old.tier <= tier && (old.tier < tier || old.rank >= rank)) {
      old.consumers++;
      this.stats.joined++;
      return this.join(old, job, opts, at, deadline);
    }
    this.stats.unique++;
    const entry: Shared = {
      result: undefined as unknown as Promise<WorkerResult>,
      tier,
      rank,
      consumers: 1,
      started: new Set(),
    };
    entry.result = this.run(job, opts, at, (p) => {
      entry.pending = p;
      p.onDispatch = () => {
        for (const notify of [...entry.started]) notify();
      };
    });
    this.inflight.set(key, entry);
    const clear = () => {
      if (this.inflight.get(key) === entry) this.inflight.delete(key);
    };
    void entry.result.then(clear, clear);
    return entry.result.then((r) => (entry.consumers > 1 ? structuredClone(r) : r));
  }
  private join(entry: Shared, job: Job, opts: Options, at: number, deadline?: number): Promise<WorkerResult> {
    return new Promise((resolve, reject) => {
      let done = false,
        timer: ReturnType<typeof setTimeout> | undefined;
      const clean = () => {
        if (timer) clearTimeout(timer);
        entry.started.delete(started);
      };
      const finish = (r: WorkerResult) => {
        if (!done) {
          done = true;
          clean();
          resolve(structuredClone(r));
        }
      };
      const expired = () => {
        if (
          done ||
          (entry.pending?.startedAt !== undefined &&
            (deadline === undefined || entry.pending.startedAt <= deadline))
        )
          return;
        this.stats.expiredConsumers++;
        finish({
          id: entry.pending?.job.id ?? 0,
          ok: false,
          error: 'expired: shared caller queue deadline',
          ms: 0,
          bars: job.bars.length,
          lastBarTime: job.bars.at(-1)?.time ?? 0,
          warnings: 0,
          alerts: [],
          shapes: [],
          labels: [],
          plots: [],
        });
      };
      const started = () => {
        if (
          deadline !== undefined &&
          entry.pending?.startedAt !== undefined &&
          entry.pending.startedAt > deadline
        )
          expired();
        if (timer) clearTimeout(timer);
        entry.started.delete(started);
      };
      if (deadline !== undefined && entry.pending?.startedAt === undefined) {
        entry.started.add(started);
        timer = setTimeout(expired, Math.max(0, deadline - Date.now()));
        timer.unref?.();
      }
      void entry.result.then(
        async (r) => {
          if (done) return;
          if (!r.ok && (deadline === undefined || Date.now() < deadline)) {
            // A shared crash gets one independent retry using the original absolute queue budget.
            clean();
            try {
              finish(await this.run(job, opts, at));
            } catch (e) {
              done = true;
              clean();
              reject(e);
            }
          } else finish(r);
        },
        (e) => {
          if (!done) {
            done = true;
            clean();
            reject(e);
          }
        },
      );
    });
  }
}
