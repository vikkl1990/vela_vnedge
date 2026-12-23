import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import type { WorkerJob, WorkerResult } from './worker.ts';
import { canPrepare, eligible, prefixLane } from './ethPrefix.ts';

export const socketPath = '/run/vnedge-eth-prefix/worker.sock';
export const secondarySocket = '/run/vnedge-eth-prefix/worker-1.sock';
export function jobSocket(job: WorkerJob) {
  return prefixLane(job.scannerId) ? secondarySocket : socketPath;
}
const maxRequest = 1024 * 1024;
const maxResponse = 4 * maxRequest;

// Bind both processes to the same loaded code and pinned Pine implementation.
// If an install is incomplete, the normal worker remains fully functional.
function revision() {
  try {
    const entry = new URL(import.meta.resolve('pinets'));
    if (JSON.parse(readFileSync(new URL('../package.json', entry), 'utf8')).version !== '0.13.1') return null;
    const hash = createHash('sha256').update(process.version).update(readFileSync(entry));
    for (const file of [
      'worker.ts',
      'ethWorker.ts',
      'ethSecondary.ts',
      'ethPrefix.ts',
      'ethPrefixClient.ts',
      'ethPrefixService.ts',
      'ethRefresh.ts',
      '../../../shared/ethSynapse.ts',
      'provider.ts',
      '../config.ts',
      '../../../shared/signalMetadata.ts',
    ])
      hash.update(readFileSync(new URL(file, import.meta.url)));
    return hash.digest('hex');
  } catch {
    return null;
  }
}
export const build = revision();

export function readPacket(socket: Socket, request: boolean, receive: (value: unknown) => void) {
  const chunks: Buffer[] = [];
  let size = 0;
  socket.on('data', (buf: Buffer) => {
    size += buf.length;
    if (size > (request ? maxRequest : maxResponse)) {
      socket.destroy();
      return;
    }
    chunks.push(buf);
  });
  socket.once('end', () => {
    if (!size || socket.destroyed) {
      socket.end();
      return;
    }
    try {
      receive(deserialize(Buffer.concat(chunks)));
    } catch {
      socket.destroy();
    }
  });
}

/** Private, same-uid Unix socket. A miss, timeout or upgrade falls back to the
 * ordinary full worker. One connection per request, never an unbounded retry. */
export async function tryPrefix(job: WorkerJob, path = jobSocket(job)): Promise<WorkerResult | null> {
  const start = performance.now();
  try {
    if (!build || !eligible(job)) return null;
    const dir = lstatSync(dirname(path), { throwIfNoEntry: false });
    if (!dir?.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0) return null;
    const data = serialize({ build, job });
    if (data.length > maxRequest) return null;
    return await new Promise<WorkerResult | null>((resolve) => {
      const socket = createConnection(path);
      const deadline = setTimeout(() => socket.destroy(), 180);
      socket.once('error', () => socket.destroy());
      socket.once('close', () => {
        clearTimeout(deadline);
        resolve(null);
      });
      readPacket(socket, false, (value) => {
        const result = value as WorkerResult;
        const ms = Math.ceil(performance.now() - start);
        if (
          ms <= 180 &&
          result?.ok === true &&
          result.id === job.id &&
          result.bars === job.bars.length &&
          result.lastBarTime === job.bars.at(-1)?.time &&
          Array.isArray(result.alerts) &&
          Array.isArray(result.plots) &&
          Array.isArray(result.shapes) &&
          Array.isArray(result.labels)
        )
          resolve({ ...result, ms });
        socket.destroy();
      });
      socket.end(data);
    });
  } catch {
    return null;
  }
}

// A restarted helper has no previous long-frame jobs. Key startup work to
// the socket lifetime, never to a trade, scanner result or stored watermark.
export function prefixGeneration(path = socketPath) {
  try {
    const dir = lstatSync(dirname(path), { throwIfNoEntry: false });
    const socket = lstatSync(path, { throwIfNoEntry: false });
    if (
      !build ||
      !dir?.isDirectory() ||
      dir.uid !== process.getuid?.() ||
      (dir.mode & 0o077) !== 0 ||
      !socket?.isSocket() ||
      socket.uid !== dir.uid
    )
      return null;
    return [socket.dev, socket.ino, socket.ctimeMs].join('/');
  } catch {
    return null;
  }
}

export function seedable(job: WorkerJob, now: number) {
  const span = ({ '3m': 180000, '5m': 300000, '15m': 900000, '30m': 1800000 } as Record<string, number>)[
    job.tf
  ];
  if (!span || !Number.isSafeInteger(now)) return false;
  // Check the validated closed prefix at its actual close. Only
  // the immediately preceding window can prepare the upcoming final bar.
  return canPrepare(job, Math.floor(now / span) * span);
}

/** A seed can receive only an acknowledgement, never a signal or a result. */
export async function seedPrefix(job: WorkerJob, path = jobSocket(job)): Promise<boolean> {
  try {
    if (!prefixGeneration(path) || !seedable(job, Date.now())) return false;
    const data = serialize({ build, seed: job });
    if (data.length > maxRequest) return false;
    return await new Promise<boolean>((resolve) => {
      const socket = createConnection(path);
      const deadline = setTimeout(() => socket.destroy(), 500);
      socket.once('error', () => socket.destroy());
      socket.once('close', () => {
        clearTimeout(deadline);
        resolve(false);
      });
      readPacket(socket, false, (value) => {
        resolve(value === true);
        socket.destroy();
      });
      socket.end(data);
    });
  } catch {
    return false;
  }
}
