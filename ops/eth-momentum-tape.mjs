// Private, chronological inputs for ETH Paper exit experiments. Streamed, no application DB.
import assert from 'node:assert/strict';
import { createReadStream, readFileSync } from 'node:fs';
import { createGunzip, gunzipSync } from 'node:zlib';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { DepthRecorder } from '../server/src/execution/depthRecorder.ts';
import { Db } from '../server/src/db.ts';
import { depthBookKey } from '../server/src/paper/depthLiquidity.ts';
import { isExecutableTrade } from '../server/src/execution/tradeFreshness.ts';
import { reserveDepth } from './eth-exit-study.mjs';

export const identity = (bytes) => createHash('sha256').update(bytes).digest('hex');
export async function* observations(bytes, source, fromWindow = false, throughCutoff = false) {
  const data = JSON.parse(gunzipSync(bytes));
  const earliest = Math.min(...data.positions.map((p) => p.entry_at));
  const first = fromWindow ? data.start : earliest;
  assert(Number.isSafeInteger(first) && first > 0 && first <= earliest);
  const lastExit = Math.max(...data.positions.map((p) => p.exit_at ?? 0));
  const through = throughCutoff ? data.cutoff - 1 : lastExit;
  assert(Number.isSafeInteger(through) && through >= lastExit);
  const reserved = reserveDepth(data);
  const times = new Set(
    [...data.entry_fill_evidence, ...data.paper_exit_reports]
      .filter((x) => x.depth)
      .map((x) => JSON.parse(x.depth).exchangeAt),
  );
  const receipts = new Map(data.paper_target_volume.map((x) => [x.print_key, x]));
  const stats = { ticks: 0, books: 0, gaps: 0, stale: 0, duplicates: 0, matched: 0, skipped: 0 };
  const db = new Db(':memory:'),
    recorder = new DepthRecorder(db, ['ETHUSD'], () => {}, false);
  let quote = null,
    last = 0,
    clock = 0,
    prev = null,
    at = Math.floor(first / 1000) * 1000,
    broken = false;
  const seen = new Set();
  recorder.addCapture((_, kind) => {
    if (kind === 'gap') broken = true;
  });
  try {
    yield { kind: 'start', first, through, controls: identity(bytes) };
    for await (const line of createInterface({ input: source, crlfDelay: Infinity })) {
      const e = JSON.parse(line),
        now = e.receivedAt,
        t = e.payload;
      assert(e.symbol === 'ETHUSD' && Number.isSafeInteger(now));
      if (now < last) {
        if (e.kind === 'quote') {
          stats.skipped++;
          continue;
        }
        recorder.disconnect(last);
        quote = null;
        stats.gaps++;
        broken = false;
        yield { kind: 'gap', at: last };
        continue;
      }
      while (at < now && at <= through + 1000) {
        let b = recorder.bookAt('ETHUSD', at, 1000);
        if (
          b &&
          prev &&
          (b.exchangeAt < prev.exchangeAt || (b.exchangeAt === prev.exchangeAt && b.seq < prev.seq))
        )
          b = null;
        if (b) {
          prev = { exchangeAt: b.exchangeAt, seq: b.seq };
          const key = times.has(b.exchangeAt) ? depthBookKey(b) : null;
          const used = (side) => (key ? (reserved.get(side + '/' + key) ?? 0) : 0);
          // Insufficient visible levels cause an abstention. Never extrapolate depth.
          yield {
            kind: 'book',
            at,
            book: { ...b, bids: b.bids.slice(0, 12), asks: b.asks.slice(0, 12) },
            askUsed: used('short'),
            bidUsed: used('long'),
            quote,
          };
          stats.books++;
        }
        at += 1000;
      }
      if (now > through + 1000) {
        last = now;
        break;
      }
      last = now;
      if (e.kind === 'quote') {
        assert(e.source === 'execution-feed');
        if (
          t.receivedAt === now &&
          t.timeMs <= now &&
          t.bestBid > 0 &&
          t.bestAsk > t.bestBid &&
          (!quote || t.timeMs >= quote.timeMs)
        )
          quote = t;
        continue;
      }
      assert(e.source === 'maker-execution-depth');
      if (e.kind === 'trade') {
        if (
          !isExecutableTrade(t, now) ||
          !Number.isSafeInteger(t.qty) ||
          t.timeMs > now ||
          t.timeMs < clock
        ) {
          stats.stale++;
          continue;
        }
        if (t.timeMs > clock) {
          seen.clear();
          clock = t.timeMs;
        }
        const key = t.id ? 'id:' + t.id : JSON.stringify([t.timeMs, t.price, t.qty]);
        if (seen.has(key)) {
          stats.duplicates++;
          continue;
        }
        seen.add(key);
        const v = receipts.get(key);
        if (v) {
          assert(
            v.aggressor === t.aggressor &&
              v.price === t.price &&
              v.available === t.qty &&
              v.exchange_at === t.timeMs &&
              v.used <= t.qty,
          );
          stats.matched++;
          receipts.delete(key);
        }
        if (now >= first) {
          yield { kind: 'trade', at: now, trade: t, reserved: v?.used ?? 0 };
          stats.ticks++;
        }
      } else {
        if (['checkpoint', 'snapshot', 'update'].includes(e.kind)) recorder.onDepth(t, now);
        else recorder.disconnect(now);
        if (broken) {
          if (now >= first) {
            stats.gaps++;
            yield { kind: 'gap', at: now };
          }
          quote = null;
          broken = false;
        }
      }
    }
    assert(last >= through && stats.books > 0 && stats.ticks > 0, 'Missing tape');
    assert(
      ![...receipts.values()].some((v) => v.received_at >= first && v.received_at <= through),
      'Original resting print missing',
    );
    yield { kind: 'end', at: last, stats };
  } finally {
    db.db.close();
  }
}
if (import.meta.main) {
  const [, , controls, tape] = process.argv;
  const bytes = readFileSync(controls),
    src = createReadStream(tape),
    unzip = createGunzip();
  src.on('error', (e) => unzip.destroy(e));
  for await (const row of observations(
    bytes,
    src.pipe(unzip),
    process.argv.includes('--from-window'),
    process.argv.includes('--through-cutoff'),
  )) {
    if (!process.stdout.write(JSON.stringify(row) + '\n')) await once(process.stdout, 'drain');
  }
}
