// Isolated Solana observer. Its only outputs are a private event journal
// and an atomic read-only view. A successful sample is committed before publication.
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { discover, sample, inspect, launches, type Pool, type Diligence } from './solanaFeed.ts';
import { SpotLab, type Event } from './solanaLab.ts';

export function journal(dir: string) {
  const db = new DatabaseSync(join(dir, 'solana-paper-v1.db'));
  db.exec(
    'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA max_page_count=131072; CREATE TABLE IF NOT EXISTS observations(slot INTEGER PRIMARY KEY,payload TEXT NOT NULL);',
  );
  const lab = new SpotLab();
  for (const row of db.prepare('SELECT payload FROM observations ORDER BY slot').iterate())
    lab.apply(JSON.parse(String(row.payload)));
  const insert = db.prepare('INSERT INTO observations VALUES(?,?)');
  return {
    lab,
    close: () => db.close(),
    append(event: Event) {
      assert(event.batch.slot > lab.slot);
      const bytes = JSON.stringify(event);
      lab.apply(event);
      insert.run(event.batch.slot, bytes);
    },
  };
}
export async function observeDesk(dir: string, cycles = Infinity) {
  const { lab, append, close } = journal(dir);
  let list: Pool[] = [],
    lastList = 0,
    errors = 0,
    seq = 0,
    details: Diligence[] = [],
    nextHolders = 0;
  let newPools: Awaited<ReturnType<typeof launches>> | null = null;
  try {
    while (seq < cycles) {
      let event: Event;
      try {
        if (Date.now() - lastList > 120000) {
          lastList = Date.now();
          // An unavailable discovery endpoint must not interrupt observations of held assets.
          const next = await discover().catch(() => []);
          if (next.length) list = next;
          newPools = await launches().catch(() => null);
        }
        const watch = new Map<string, Pool>();
        for (const t of [lab.baseline, lab.candidate]) {
          const item = t.pending?.row ?? t.held;
          if (item)
            watch.set(item.id, {
              id: item.id,
              name: list.find((p) => p.id === item.id)?.name ?? item.id.slice(0, 7),
            });
        }
        const rotation = Math.floor(seq / 12);
        for (const p of [
          ...list.slice(0, 7),
          ...list.slice(7 + ((rotation * 5) % Math.max(1, list.length - 7))),
          ...list,
        ]) {
          if (watch.size >= 12) break;
          watch.set(p.id, p);
        }
        const batch = await sample([...watch.values()], lab.slot + 1);
        batch.discovered = list.length;
        event = { batch, details: details.filter((x) => x.at <= batch.at && x.slot <= batch.slot) };
      } catch (e) {
        console.warn('Solana discovery paused', String((e as Error).message).slice(0, 100));
        if (!list.length) lastList = 0;
        if (++seq >= cycles) break;
        await sleep(Math.min(90000, 10000 * 2 ** Math.min(++errors, 4)));
        continue;
      }
      // Any persistence failure terminates the process. Rebuild from committed rows.
      append(event);
      const view = { ...lab.view(), newPools };
      const path = join(process.env.SOLANA_VIEW_DIR ?? dir, 'solana.json');
      writeFileSync(path + '.next', JSON.stringify(view), { mode: 0o640 });
      renameSync(path + '.next', path);
      if (seq % 6 === 0)
        console.info('Solana pools', lab.slot, lab.rows.length, lab.baseline.closed, lab.candidate.closed);
      errors = 0;
      if (++seq >= cycles) break;
      details = [];
      const available = lab.rows.filter((x) => !x.reason);
      const focus = available.find((x) => x.pressure) ?? available[seq % available.length];
      if (focus) {
        const holders = Date.now() >= nextHolders;
        const review = await inspect(focus, holders).catch(() => null);
        if (review) details = [review];
        if (holders) nextHolders = Date.now() + (review?.sampleOwners != null ? 15000 : 120000);
      }
      await sleep(9000);
    }
  } finally {
    close();
  }
}
if (import.meta.main) {
  process.umask(0o027);
  const dir = process.env.SOLANA_PAPER_DIR;
  assert(dir && dir.startsWith('/') && !process.env.VNEDGE_DATA_DIR, 'Separate Solana directory required');
  await observeDesk(dir);
}
