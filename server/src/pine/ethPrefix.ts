import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { PineTS } from 'pinets';
import type { WorkerJob, WorkerResult } from './worker.ts';
import { TF_SECONDS } from '../config.ts';
import { toKlines } from './provider.ts';

// Reviewed indicators only. No randomness, imports, strategies, footprint or
// foreign data. HTF Sweep's realtime countdown is display-only and never
// runs for a historical bar. A real provider
// read beyond the primary series rejects a preparation even for a listed revision.
const revisions = new Map([
  ['htf-sweep-cisd-market', '8fc37d68737a75431feaee7a5c001a35a0e5b647cf5baa451087b3970d6f180a'],
  ['abcd-harmonic-projection', '0f00ca6421e9feb85cc0ea88ab4e7ad98670267bc32dc49dc09117778af9eec3'],
  ['pulse-trend-radar', 'efaad72aaf67726f04d74274c78b68e44f2f851ba348c8b13c2fd591a1820de8'],
  ['breakout-pattern-setup', 'e787086ba226649bcfa7537a9cbaa270b957f3ae26332c48d9f132814d105888'],
  ['precision-sniper', 'deb7f198f4e9a18ec297277549f4c8f64d90e708d01477c7165bd8d78a465ceb'],
  ['stealthtrail-supertrend', '6283d327b9af35e6161220551edfd77d81f949e94a88c33417fc64320220a649'],
  ['adaptive-momentum-classifier', 'df658b00dbb828181da8f47f09a90e778e805d91c35a5229b7b7f08f2fded68e'],
  ['adaptive-volatility-trend', '491214b28de5cd5f59387d8cca9db7f89a0a3b45a5492d57e71d93b673f098e0'],
  [
    'structure-anchored-vwap-upstream-2-0',
    'd4f1854ade0e0dd4f36f27c8e929f40134ddf10d726ee9be1aa88cd1c729b082',
  ],
  ['liquidity-trail-matrix-atr-maker', 'f0cb4eaa98a1099ce479179f4743a77b00a8224e57b31a6ef8420b94b24151df'],
  ['reaction-level-matrix-author-native', 'b5851a0cd3d782f53165ead66e5f6b1283b0d09916327d4e55555748e8934219'],
  [
    'liquidity-trail-matrix-author-native',
    'f0cb4eaa98a1099ce479179f4743a77b00a8224e57b31a6ef8420b94b24151df',
  ],
]);

function gate<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const size = 1000;
export function eligible(job: WorkerJob, now = Date.now()) {
  if (
    job.symbol !== 'ETHUSD' ||
    job.ledger ||
    job.footprints ||
    job.tailBars === 'all' ||
    job.bars.length !== size ||
    !['1m', '3m', '5m', '15m', '30m'].includes(job.tf) ||
    !revisions.has(job.scannerId)
  )
    return false;
  const span = TF_SECONDS[job.tf] * 1000;
  const end = job.bars[size - 1].time + span;
  return (
    end <= now &&
    now - end < 25000 &&
    end % span === 0 &&
    job.bars.every(
      (b, i) =>
        b.time === end - (size - i) * span &&
        [b.open, b.high, b.low, b.close, b.volume].every(Number.isFinite),
    ) &&
    createHash('sha256').update(job.source).digest('hex') === revisions.get(job.scannerId)
  );
}

type Iteration = (
  ctx: { marketData: unknown[]; length: number },
  fn: unknown,
  from: number,
  to: number,
) => Promise<void>;
type Runtime = { _executeIterations: Iteration; data: unknown[]; [k: string]: unknown };
export type PrefixRun = (job: WorkerJob, prepare: (pine: PineTS) => Promise<void>) => Promise<WorkerResult>;

/** Pin to the 0.13.1 two-pass full run. The engine is the only source of the
 * last bar. No updateTail, no shifting an old indicator state and no synthetic bar. */
export async function preparePrefix(previous: WorkerJob, run: PrefixRun) {
  const seed = { ...previous, bars: previous.bars.slice(1) };
  const ready = gate<boolean>();
  const final = gate<WorkerJob>();
  let used = false;
  const result = run(seed, async (pine) => {
    await pine.ready();
    const runtime = pine as unknown as Runtime;
    const execute = runtime._executeIterations.bind(runtime);
    const last = size - 1;
    if (runtime.data.length !== last) throw Error('Invalid primary window');
    // Reserve the slot so barstate.islast uses the true window length. Any
    // premature access fails closed instead of returning a placeholder price.
    Object.defineProperty(runtime.data, last, {
      configurable: true,
      get() {
        throw Error('Unobserved tail');
      },
    });
    let prefix = false;
    runtime._executeIterations = async (context, fn, from, to) => {
      if (context.length !== size || context.marketData !== runtime.data)
        throw Error('Changed PineTS context');
      if (!prefix && from === 0 && to === last) {
        await execute(context, fn, from, to);
        prefix = true;
        return;
      }
      if (!prefix || from !== last || to !== size) throw Error('Unexpected PineTS iteration range');
      ready.resolve(true);
      const live = await final.promise;
      const bar = live.bars[last];
      const [k] = toKlines([bar], TF_SECONDS[live.tf]);
      const { open, high, low, close, volume, openTime, closeTime } = k;
      const values = {
        open,
        high,
        low,
        close,
        volume,
        openTime,
        closeTime,
        hl2: (high + low) / 2,
        hlc3: (high + low + close) / 3,
        ohlc4: (high + low + open + close) / 4,
        hlcc4: (high + low + close + close) / 4,
      };
      for (const [field, value] of Object.entries(values)) {
        const arr = runtime[field];
        if (!Array.isArray(arr) || arr.length !== last) throw Error('Unexpected PineTS series');
        arr.push(value);
      }
      Object.defineProperty(runtime.data, last, {
        value: k,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      seed.bars.push(bar);
      await execute(context, fn, from, to);
    };
  })
    .catch(() => null)
    .finally(() => ready.resolve(false));
  if (!(await ready.promise)) return null;
  return async (job: WorkerJob) => {
    if (used) return null;
    used = true;
    const { id: _a, bars: prior, ...old } = seed;
    const { id: _b, bars: current, ...next } = job;
    if (
      !isDeepStrictEqual(old, next) ||
      current.length !== size ||
      !isDeepStrictEqual(prior, current.slice(0, -1)) ||
      current[size - 1].time !== prior[size - 2].time + TF_SECONDS[job.tf] * 1000
    )
      return null;
    final.resolve(job);
    const out = await result;
    return out?.ok && out.bars === size && out.lastBarTime === current[size - 1].time
      ? { ...out, id: job.id }
      : null;
  };
}
