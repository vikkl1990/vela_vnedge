import { DatabaseSync } from 'node:sqlite';
import { readFileSync, statSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ReplayArchive } from '../research/replayArchive.ts';

const source = 'diagnostic-depth-tape';
const PAGE = 128;
interface Row {
  id: number;
  symbol: string;
  kind: string;
  received_at: number;
  payload: string;
}

/** Temporary retention during a no-restart rollout. Preserve raw rows and their
 * clocks separately. This source lacks candle, mark and connection provenance
 * and is never a substitute for execution receipts or the active replay. */
export async function captureTape(
  file: string,
  dir: string,
  running: () => boolean,
  intervalMs = 5000,
  freeBytes?: () => Promise<number>,
) {
  const db = new DatabaseSync(file, { readOnly: true });
  const archive = new ReplayArchive({
    dir,
    maxBytes: 2 * 1024 ** 3,
    minFreeBytes: 20 * 1024 ** 3,
    maxSegmentBytes: 2 * 1024 ** 2,
    freeBytes,
  });
  let cursor = 0,
    seq: number | undefined;
  const gap = (reason: string, at: number) => {
    seq = undefined;
    archive.record('ETHUSD', 'gap', { reason, afterId: cursor }, at, source);
  };
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=150');
    // Select the other symbols' IDs too so a pruned prefix cannot masquerade as continuity.
    const query = db.prepare(
      "SELECT id,symbol,kind,received_at,CASE WHEN symbol IN ('ETHUSD','*') THEN payload ELSE '' END payload FROM depth_tape WHERE id>? ORDER BY id LIMIT ?",
    );
    archive.setSymbols(['ETHUSD']);
    gap('Diagnostic capture starts at the retained prefix. No execution provenance.', Date.now());
    while (running()) {
      const rows = query.all(cursor, PAGE) as unknown as Row[];
      for (const r of rows) {
        if (cursor && r.id !== cursor + 1) gap('missing tape rows', r.received_at);
        cursor = r.id;
        if (r.symbol !== 'ETHUSD' && r.symbol !== '*') continue;
        if (r.kind === 'gap') seq = undefined;
        if (r.kind === 'snapshot' || r.kind === 'update') {
          const next = JSON.parse(r.payload).seq;
          if (r.kind === 'update' && (seq === undefined || next !== seq + 1)) {
            if (seq !== undefined) gap('depth sequence discontinuity', r.received_at);
            // Keep disconnected deltas raw, without calling them verified books.
            seq = undefined;
          } else seq = Number.isSafeInteger(next) ? next : undefined;
        }
        archive.record(r.symbol, r.kind, { rowId: r.id, raw: r.payload }, r.received_at, source);
      }
      await archive.flush();
      const status = archive.runtimeStatus();
      if (status.failures || status.dropped) throw Error(status.lastError ?? 'diagnostic capture overflow');
      await delay(rows.length === PAGE ? 10 : intervalMs);
    }
  } finally {
    db.close();
    await archive.close();
  }
  return { cursor, dir };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [data, pid] = process.argv.slice(2);
  if (!data || !/^\d+$/.test(pid ?? '')) throw Error('Expected data directory and running engine PID');
  const file = join(data, 'vnedge.db');
  const inode = statSync(file).ino;
  const birth = () =>
    readFileSync('/proc/' + pid + '/stat', 'utf8')
      .split(') ')
      .at(-1)!
      .split(' ')[19];
  const owner = birth();
  if (!owner) throw Error('Engine identity unavailable');
  let stopping = false;
  for (const sig of ['SIGINT', 'SIGTERM'] as const)
    process.once(sig, () => {
      stopping = true;
    });
  const dir = mkdtempSync(join(data, 'eth-tape-' + pid + '-'));
  console.log('Diagnostic tape directory', dir);
  await captureTape(file, dir, () => {
    if (stopping) return false;
    try {
      return birth() === owner && statSync(file).ino === inode;
    } catch {
      return false;
    }
  });
}
