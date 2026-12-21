import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { IndicatorTape, type Observation } from './ethIndicators.ts';

const version = 'execution-candles/closed-v1';
const digest = (payload: string) => createHash('sha256').update(payload).digest('hex');

// A rolling copy of original live close receipts for indicator initialization.
// Keep the sealed replay and the supplied warmup untouched. Historical candles,
// missing intervals and late corrections never acquire live provenance.
export function closeJournal(
  dir: string | undefined,
  now: number,
  seed: Observation[],
  warn: (e: unknown) => void,
) {
  const file = dir && join(dir, 'eth-agent-closed-v1.json');
  let saved: Observation[] = [];
  if (file) {
    try {
      const stat = statSync(file, { throwIfNoEntry: false });
      if (stat) {
        if (stat.size > 160000) throw Error('Oversize close checkpoint');
        const x = JSON.parse(readFileSync(file, 'utf8'));
        if (
          x.version !== version ||
          !Array.isArray(x.rows) ||
          x.rows.length > 200 ||
          x.digest !== digest(JSON.stringify(x.rows))
        )
          throw Error('Invalid close checkpoint');
        const check = new IndicatorTape();
        for (const o of x.rows)
          if (!(o.receivedAt < now && check.push(o))) throw Error('Invalid live close receipt');
        saved = x.rows;
      }
    } catch (e) {
      warn(e);
    }
  }
  const frames = new Map<string, Observation[]>();
  const accepted = new IndicatorTape();
  function retain(o: Observation) {
    if (!accepted.push(o)) return false;
    const rows = frames.get(o.tf) ?? [];
    rows.push({ ...o, bar: { ...o.bar } });
    if (rows.length > 40) rows.shift();
    frames.set(o.tf, rows);
    return true;
  }
  // First live receipt wins, exactly as in the on-close callback.
  for (const o of [...saved, ...seed]
    .filter((o) => o.receivedAt < now && now - o.receivedAt <= 86400000)
    .sort((a, b) => a.receivedAt - b.receivedAt))
    retain(o);
  const receipts = () => [...frames.values()].flat().sort((a, b) => a.receivedAt - b.receivedAt);
  let pending: Promise<void> | undefined,
    dirty = false;
  async function save(path: string) {
    do {
      await new Promise<void>((done) => setImmediate(done));
      dirty = false;
      const rows = receipts();
      const temp = path + '.' + process.pid + '.tmp';
      await writeFile(temp, JSON.stringify({ version, rows, digest: digest(JSON.stringify(rows)) }), {
        mode: 0o600,
        flush: true,
      });
      await rename(temp, path);
    } while (dirty);
  }
  return {
    initial: receipts(),
    append(o: Observation) {
      if (!file || !retain(o)) return;
      dirty = true;
      pending ??= save(file)
        .catch(warn)
        .finally(() => {
          pending = undefined;
        });
    },
    flush: () => pending,
  };
}
