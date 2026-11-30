import { parentPort } from 'node:worker_threads';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import type { ReplayEvent } from './replayArchive.ts';

parentPort!.on('message', (input: Array<ReplayEvent | string>) => {
  try {
    const lines = input.map((r) => (typeof r === 'string' ? r : JSON.stringify(r) + '\n'));
    const raw = Buffer.from(lines.join(''));
    const data = gzipSync(raw);
    const checkpoints: Record<string, number> = {};
    const symbols = new Set<string>();
    let from = Infinity,
      to = 0,
      gaps = 0;
    for (const line of lines) {
      const r = JSON.parse(line) as ReplayEvent;
      from = Math.min(from, r.receivedAt);
      to = Math.max(to, r.receivedAt);
      symbols.add(r.symbol);
      if (['snapshot', 'checkpoint'].includes(r.kind))
        checkpoints[r.symbol] = (checkpoints[r.symbol] ?? 0) + 1;
      if (r.kind === 'gap') gaps++;
    }
    parentPort!.postMessage({
      ok: true,
      result: {
        data,
        rawBytes: raw.length,
        sha256: createHash('sha256').update(data).digest('hex'),
        from,
        to,
        symbols: [...symbols].sort(),
        checkpoints,
        gaps,
      },
    });
  } catch (e) {
    parentPort!.postMessage({ ok: false, error: String(e) });
  }
});
