import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { serialize } from 'node:v8';
import { TF_SECONDS } from '../config.ts';
import { reconciled } from './ethRefresh.ts';
import { eligible, preparePrefix } from './ethPrefix.ts';
import { build, readPacket, socketPath, secondarySocket, seedable } from './ethPrefixClient.ts';
import { runJob, type WorkerJob } from './worker.ts';

type Resume = NonNullable<Awaited<ReturnType<typeof preparePrefix>>>;
type Slot = { due: number; job: WorkerJob; resume?: Resume };

/** One rolling window per eligible scanner and timeframe, memory only. Never
 * accepts an order, reads the book, writes receipts or fetches exchange data. */
const maxWindows = 65; // 13 programs per lane, each with at most five frames
export class PrefixQueue {
  private slots = new Map<string, Slot>();
  private busy = false;
  seed(job: WorkerJob, now = Date.now()) {
    if (!seedable(job, now)) return false;
    const key = job.scannerId + '/' + job.tf;
    const due = job.bars.at(-1)!.time + 2 * TF_SECONDS[job.tf] * 1000;
    const existing = this.slots.get(key);
    if (existing && existing.due >= due) return existing.due === due;
    if (!existing && this.slots.size >= maxWindows) return false;
    this.slots.set(key, { job, due });
    console.log('seeded', key, due);
    return true;
  }

  async receive(job: WorkerJob, now = Date.now()) {
    if (!eligible(job, now)) return null;
    const key = job.scannerId + '/' + job.tf;
    const span = TF_SECONDS[job.tf] * 1000;
    const close = job.bars.at(-1)!.time + span;
    const prior = this.slots.get(key);
    if (prior && prior.due > close) return null;
    if (prior || this.slots.size < maxWindows) this.slots.set(key, { job, due: close + span });
    if (prior?.due !== close || !prior.resume) return null;
    const out = await prior.resume(job);
    console.log(out ? 'matched' : 'fallback', key, close);
    return out;
  }

  async prepare(now = Date.now()) {
    if (this.busy) return;
    const phase = now % 60000;
    if (phase < 12000 || phase > 51500) return;
    let candidate: Slot | undefined;
    for (const [key, slot] of this.slots) {
      if (slot.due <= now) {
        this.slots.delete(key);
        continue;
      }
      // For long frames wait until the engine has reconciled the previous
      // candles and the independent snapshot reader has had time to finish.
      if ((slot.job.tf === '15m' || slot.job.tf === '30m') && slot.due - now > 150000) continue;
      if (!slot.resume && (!candidate || slot.due < candidate.due)) candidate = slot;
    }
    if (!candidate) return;
    this.busy = true;
    const { job } = candidate;
    const key = job.scannerId + '/' + job.tf;
    const start = Date.now();
    try {
      const fresh = reconciled(job, candidate.due, now);
      const seed = fresh !== job && eligible(fresh, candidate.due - TF_SECONDS[job.tf] * 1000) ? fresh : job;
      if (seed !== job) console.log('reconciled', key, candidate.due);
      const prepared = await preparePrefix(seed, runJob);
      if (prepared) {
        candidate.resume = prepared;
        console.log('prepared', key, candidate.due, Date.now() - start);
      }
    } finally {
      if (!candidate.resume && this.slots.get(key) === candidate) {
        this.slots.delete(key);
        console.warn('skipped', key, candidate.due);
      }
      this.busy = false;
    }
  }
}

export function serve(queue: PrefixQueue) {
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    const timer = setTimeout(() => socket.destroy(), 500);
    socket.once('error', () => socket.destroy());
    socket.once('close', () => clearTimeout(timer));
    readPacket(socket, true, (request) => {
      const packet = request as { build: string; job: WorkerJob; seed?: WorkerJob };
      if (!build || packet?.build !== build) {
        socket.end();
        return;
      }
      if (packet.seed) {
        socket.end(serialize(queue.seed(packet.seed)));
        return;
      }
      void queue
        .receive(packet.job)
        .then((out) => {
          if (socket.destroyed) return;
          if (out) socket.end(serialize(out));
          else socket.end();
        })
        .catch(() => socket.destroy());
    });
  });
  server.maxConnections = 32;
  return server;
}

if (import.meta.main) {
  if (!build) throw Error('Unsupported prefix worker build');
  // Isolate both Pine heaps and keep a shared service lifetime. A lane
  // failure resets the socket generation and restarts cold seeding.
  const secondary = process.argv[2] === '--secondary';
  if (!secondary) {
    const child = spawn(
      process.execPath,
      [...process.execArgv, fileURLToPath(import.meta.url), '--secondary'],
      { stdio: 'inherit' },
    );
    child.once('exit', () => process.exit(1));
    child.once('error', () => process.exit(1));
  }
  const path = secondary ? secondarySocket : socketPath;
  const queue = new PrefixQueue();
  rmSync(path, { force: true });
  serve(queue).listen(path, () => console.log('ETH prefix ready', build, path));
  setInterval(() => void queue.prepare().catch(() => console.warn('Preparation failed')), 250);
}
