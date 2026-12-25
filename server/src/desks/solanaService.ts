// One writer commits observations, Paper state and receipts before publication.
import { SolanaPaper, serveControls } from './solanaPaper.ts';
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { discover, sample, inspect, launches, type Pool, type Diligence } from './solanaFeed.ts';
import { expandUniverse, Reviews, watchPools, type Universe } from './solanaDiscovery.ts';
import { SpotLab, type Event } from './solanaLab.ts';
import type { BookDay, BookTrade, DeskHistory } from '../../../shared/platformBook.ts';

const istDate = (ms: number) => new Date(ms + 19_800_000).toISOString().slice(0, 10);

export function journal(dir: string, now = Date.now) {
  const db = new DatabaseSync(join(dir, 'solana-paper-v1.db'));
  db.exec(
    'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA max_page_count=131072; CREATE TABLE IF NOT EXISTS observations(slot INTEGER PRIMARY KEY,payload TEXT NOT NULL);',
  );
  db.exec(`
    CREATE TABLE IF NOT EXISTS paper_account (id INTEGER PRIMARY KEY CHECK(id=1), slot INTEGER NOT NULL, state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS paper_receipts (slot INTEGER PRIMARY KEY, evidence TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS paper_commands (at INTEGER NOT NULL, action TEXT NOT NULL, position TEXT NOT NULL);
  `);
  // Closed trades and IST-day totals for the shared book, folded from committed receipts only.
  const days = new Map<string, BookDay>();
  let trades: BookTrade[] = [];
  let open:
    { at: number; usdc: number; legs: number; slot: number; name: string; strategy: string } | undefined;
  const fold = (e: { receipt: any; fill?: { name?: string } }) => {
    const r = e.receipt;
    if (r.side === 'buy') {
      open = {
        at: r.at,
        usdc: r.usdc,
        legs: 1,
        slot: r.slot,
        name: e.fill?.name || String(r.mint).slice(0, 8),
        strategy: r.reason,
      };
      return;
    }
    if (!open) return;
    open.legs++;
    if (r.net === null) return;
    const net = r.net / 1e6,
      fees = (open.legs * r.network) / 1e6,
      date = istDate(r.at);
    const day = days.get(date) ?? { date, closed: 0, wins: 0, net: 0, fees: 0 };
    day.closed++;
    if (net > 0) day.wins++;
    day.net += net;
    day.fees += fees;
    days.set(date, day);
    trades.push({
      desk: 'solana',
      id: String(open.slot),
      market: open.name,
      strategy: open.strategy,
      tf: null,
      side: 'long',
      entryAt: open.at,
      exitAt: r.at,
      entryPrice: null,
      exitPrice: null,
      fees,
      net,
      // The desk exits at a 3% loss of the ticket; that is the risk planned at entry.
      r: open.usdc > 0 ? r.net / (open.usdc * 0.03) : null,
      reason: r.reason,
    });
    open = undefined;
  };
  const lab = new SpotLab();
  for (const row of db.prepare('SELECT payload FROM observations ORDER BY slot').iterate())
    lab.apply(JSON.parse(String(row.payload)));
  const insert = db.prepare('INSERT INTO observations VALUES(?,?)');
  const saved = db.prepare('SELECT * FROM paper_account WHERE id=1').get();
  if (saved) assert.equal(saved.slot, lab.slot);
  const paper = new SolanaPaper(now(), saved && String(saved.state));
  const store = db.prepare('INSERT OR REPLACE INTO paper_account VALUES(1,?,?)');
  if (!saved) store.run(lab.slot, paper.serialize());
  for (const row of db.prepare('SELECT evidence FROM paper_receipts ORDER BY slot').iterate())
    fold(JSON.parse(String(row.evidence)));
  const receipt = db.prepare('INSERT INTO paper_receipts VALUES(?,?)');
  const audit = db.prepare('INSERT INTO paper_commands VALUES(?,?,?)');
  function commit(write: () => void) {
    db.exec('BEGIN IMMEDIATE');
    try {
      write();
      store.run(lab.slot, paper.serialize());
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e; // Fatal. The supervisor reloads only committed state.
    }
  }
  return {
    lab,
    paper,
    control(action: string, id: string) {
      const at = now();
      if (!lab.slot || at < lab.at || at - lab.at > 45000 || !paper.control(action, id, at, lab.rows))
        return false;
      commit(() => {
        audit.run(at, action, id);
      });
      return true;
    },
    close: () => db.close(),
    history(at: number, keep = 31 * 86_400_000): DeskHistory {
      trades = trades.filter((t) => t.exitAt >= at - keep);
      return {
        version: 1,
        desk: 'solana',
        at,
        currency: 'USDC',
        since: at - keep,
        days: [...days.values()].map((d) => ({ ...d })),
        trades,
      };
    },
    append(event: Event) {
      assert(event.batch.slot > lab.slot);
      const bytes = JSON.stringify(event);
      lab.apply(event);
      const evidence = paper.apply(lab.rows, lab.at);
      commit(() => {
        insert.run(lab.slot, bytes);
        if (evidence) receipt.run(lab.slot, JSON.stringify(evidence));
      });
      if (evidence) fold(evidence);
    },
  };
}
export async function observeDesk(dir: string, cycles = Infinity) {
  const { lab, paper, control, append, close, history } = journal(dir);
  let universe: Universe = { list: [], priority: [] },
    refreshing = false,
    expanding = false,
    lastExpansion = 0,
    reviewing = false,
    lastList = 0,
    errors = 0,
    seq = 0,
    details: Diligence[] = [];
  const reviews = new Reviews();
  let newPools: Awaited<ReturnType<typeof launches>> | null = null;
  const runtime = process.env.SOLANA_VIEW_DIR ?? dir;
  const publish = () => {
    const view = {
      ...lab.view(),
      mode: 'paper',
      paper: paper.snapshot(lab.rows),
      newPools: newPools && newPools.at <= lab.at ? newPools : null,
    };
    const path = join(runtime, 'solana.json');
    writeFileSync(path + '.next', JSON.stringify(view), { mode: 0o640 });
    renameSync(path + '.next', path);
    // Closed trades and day totals for the shared book.
    const book = join(runtime, 'solana-history.json');
    writeFileSync(book + '.next', JSON.stringify(history(Date.now())), { mode: 0o640 });
    renameSync(book + '.next', book);
  };
  const server = serveControls(runtime, (action, id) => {
    if (!control(action, id)) return false;
    publish();
    return true;
  });
  try {
    while (seq < cycles) {
      let event: Event;
      try {
        if (!refreshing && Date.now() - lastList > 120000) {
          lastList = Date.now();
          refreshing = true;
          const refresh = discover()
            .then((seed) => {
              if (!seed.length) return;
              const ids = new Set(seed.map((p) => p.id));
              universe = {
                ...universe,
                list: [
                  ...seed.map(({ id, name }) => ({ id, name })),
                  ...universe.list.filter((p) => !ids.has(p.id)),
                ].slice(0, 700),
              };
              if (!expanding && Date.now() - lastExpansion > 600000 && cycles === Infinity) {
                lastExpansion = Date.now();
                expanding = true;
                void expandUniverse(seed)
                  .then((next) => {
                    if (next.list.length) universe = next;
                    console.info(
                      'Solana discovery',
                      next.list.length,
                      'direct burn and reserve verified',
                      next.priority.length,
                    );
                  })
                  .catch(() => {
                    console.warn('Solana discovery sweep incomplete, retaining previous selection');
                    lastExpansion = Date.now() - 360000;
                  })
                  .finally(() => {
                    expanding = false;
                  });
              }
            })
            .catch(() => {})
            .finally(() => {
              refreshing = false;
            });
          void launches()
            .then((p) => {
              newPools = p;
            })
            .catch(() => {
              newPools = null;
            });
          if (!universe.list.length && !paper.held && !paper.pending) await refresh;
        }
        const watch = new Map<string, Pool>();
        for (const t of [paper, lab.baseline, lab.candidate]) {
          const item = t.pending?.row ?? t.held;
          if (item)
            watch.set(item.id, {
              id: item.id,
              name: universe.list.find((p) => p.id === item.id)?.name ?? item.id.slice(0, 7),
            });
        }
        const watched = watchPools(universe, [...watch.values()], Math.floor(seq / 12));
        const batch = await sample(watched, lab.slot + 1);
        batch.discovered = universe.list.length;
        const ready = details.filter((x) => x.at <= batch.at && x.slot <= batch.slot);
        event = { batch, details: ready };
        details = details.filter((x) => !ready.includes(x) && x.at >= batch.at - 180000);
      } catch (e) {
        console.warn('Solana discovery paused', String((e as Error).message).slice(0, 100));
        if (!universe.list.length) lastList = 0;
        if (++seq >= cycles) break;
        await sleep(Math.min(90000, 10000 * 2 ** Math.min(++errors, 4)));
        continue;
      }
      // Any persistence failure terminates the process. Rebuild from committed rows.
      append(event);
      publish();
      if (seq % 6 === 0)
        console.info('Solana pools', lab.slot, lab.rows.length, lab.baseline.closed, lab.candidate.closed);
      errors = 0;
      if (++seq >= cycles) break;
      if (!reviewing) {
        const { focus, holder } = reviews.choose(lab.rows, universe.priority, Date.now());
        const jobs: Promise<Diligence>[] = [];
        if (holder) jobs.push(inspect(holder, true));
        if (focus && focus.id !== holder?.id) jobs.push(inspect(focus, false));
        // A slow indexer cannot stall pool observations, stops or exits.
        reviewing = true;
        void Promise.allSettled(jobs)
          .then((results) => {
            for (const result of results)
              if (result.status === 'fulfilled') {
                const d = result.value;
                if (d.holderError) console.warn('Solana holder check', d.pool, d.holderError);
                details.push(d);
              }
          })
          .finally(() => {
            reviewing = false;
          });
      }
      await sleep(9000);
    }
  } finally {
    server.close();
    close();
  }
}
if (import.meta.main) {
  process.umask(0o027);
  const dir = process.env.SOLANA_PAPER_DIR;
  assert(dir && dir.startsWith('/') && !process.env.VNEDGE_DATA_DIR, 'Separate Solana directory required');
  await observeDesk(dir);
}
