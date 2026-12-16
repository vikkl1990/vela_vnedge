import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { WorkerJob } from './worker.ts';
import type { ProviderBar } from './provider.ts';

const directory = '/run/vnedge-eth-prefix';
const intervals = { '15m': 900000, '30m': 1800000 } as const;
type Frame = keyof typeof intervals;
type Snapshot = { tf: Frame; at: number; due: number; bars: ProviderBar[] };
type WindowData = {
  meta: {
    symbol: string;
    tf: string;
    loaded: boolean;
    dormant: boolean;
    recovering: boolean;
    lastClosedBarTime: number;
  };
  bars: ProviderBar[];
};

export function dueAt(tf: Frame, now: number) {
  const span = intervals[tf];
  const due = (Math.floor(now / span) + 1) * span;
  return due - now <= 180000 && due - now >= 150000 ? due : null;
}

export function snapshot(tf: Frame, now: number, data: WindowData): Snapshot | null {
  const span = intervals[tf],
    due = dueAt(tf, now);
  const { meta, bars } = data;
  if (
    !due ||
    meta.tf !== tf ||
    meta.symbol !== 'ETHUSD' ||
    meta.loaded !== true ||
    meta.recovering !== false ||
    meta.dormant !== false ||
    meta.lastClosedBarTime !== due - 2 * span ||
    !Array.isArray(bars)
  )
    return null;
  const closed = bars.filter((b) => b.time < due - span).slice(-1000);
  if (
    closed.length !== 1000 ||
    !closed.every(
      (b, i) =>
        b.time === due - (1001 - i) * span &&
        [b.open, b.high, b.low, b.close, b.volume].every(Number.isFinite) &&
        b.volume >= 0 &&
        b.low > 0 &&
        b.high >= Math.max(b.open, b.close) &&
        b.low <= Math.min(b.open, b.close),
    )
  )
    return null;
  return { tf, at: now, due, bars: closed };
}

// No authority to issue a job. A snapshot can only update a known historical
// window. The final worker request still has to match every prepared bar.
export function reconciled(
  job: WorkerJob,
  due: number,
  now: number,
  read = (tf: Frame): Snapshot => JSON.parse(readFileSync(directory + '/' + tf + '.json', 'utf8')),
): WorkerJob {
  if (job.tf !== '15m' && job.tf !== '30m') return job;
  try {
    const data = read(job.tf);
    if (
      data.tf !== job.tf ||
      data.due !== due ||
      dueAt(job.tf, data.at) !== due ||
      data.at > now ||
      now >= due ||
      data.bars.length !== job.bars.length ||
      !data.bars.every((b, i) => b.time === job.bars[i].time) ||
      isDeepStrictEqual(data.bars, job.bars)
    )
      return job;
    return { ...job, bars: data.bars };
  } catch {
    return job;
  }
}

// Run separately from the sandboxed Pine process. Only these two read-only
// bridge requests are possible. A busy engine can refuse them immediately.
async function windowData(tf: Frame): Promise<WindowData> {
  return new Promise((resolve, reject) => {
    const req = get(
      {
        socketPath: '/opt/vnedge/data/engine-control.sock',
        path: '/internal/window?symbol=ETHUSD&tf=' + tf,
        agent: false,
        signal: AbortSignal.timeout(1200),
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(Error('Window unavailable ' + res.statusCode));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (part: Buffer) => {
          size += part.length;
          if (size > 1024 * 1024) res.destroy(Error('Oversize window'));
          else chunks.push(part);
        });
        res.once('error', reject);
        res.once('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString()));
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.once('error', reject);
  });
}

if (import.meta.main) {
  for (const tf of ['15m', '30m'] as const) {
    if (!dueAt(tf, Date.now())) continue;
    try {
      const data = await windowData(tf);
      const view = snapshot(tf, Date.now(), data);
      if (!view) throw Error('Incomplete or stale history');
      const path = directory + '/' + tf + '.json';
      const tmp = path + '.' + process.pid;
      writeFileSync(tmp, JSON.stringify(view), { flag: 'wx', mode: 0o600 });
      renameSync(tmp, path);
      console.log('refreshed', tf, view.due, view.bars.length);
    } catch (e) {
      console.warn('refresh skipped', tf, (e as Error).message);
    }
    await delay(240);
  }
}
