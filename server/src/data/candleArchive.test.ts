import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CandleArchive, type SourceCandle } from './candleArchive.ts';

const M5 = 300_000, DAY = 86_400_000, NOW = Date.UTC(2026, 10, 29, 12);
/** A market listed at `listedAt`: one 5m candle per bar from then on. Calls are recorded. */
function source(listedAt: number) {
  const calls: Array<[number, number]> = [];
  const fetch = async (_s: string, _tf: string, a: number, b: number): Promise<SourceCandle[]> => {
    calls.push([a * 1000, b * 1000]);
    const out: SourceCandle[] = [];
    for (let t = Math.ceil(Math.max(a * 1000, listedAt) / M5) * M5; t <= b * 1000 && t < NOW; t += M5) out.push({ time: t / 1000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 });
    return out;
  };
  return { fetch, calls };
}

test('backfill extends a market backwards from its oldest bar to the requested depth (decision 350)', async t => {
  const src = source(0);
  const a = new CandleArchive(':memory:', { fetch: src.fetch, now: () => NOW });
  t.after(() => a.close());
  await a.sync(['X'], ['5m']);
  const first = a.earliest('X', '5m')!;
  assert.ok(NOW - first <= 60 * DAY + M5, 'the first sync reaches 60 days');
  const before = a.bars('X', '5m').length;
  const [r] = await a.backfill(['X'], '5m', 100);
  assert.equal(r.error, undefined);
  assert.equal(r.added, 40 * 288, 'forty more days of 5m bars');
  assert.equal(a.earliest('X', '5m'), NOW - 100 * DAY);
  assert.equal(r.to, first - M5, 'it ends just before the oldest bar it had');
  assert.equal(a.bars('X', '5m').length, before + 40 * 288);
  const bars = a.bars('X', '5m');
  assert.ok(bars.every((b, i) => i === 0 || b.time - bars[i - 1].time === M5), 'no gap and no duplicate at the join');
  assert.equal((await a.backfill(['X'], '5m', 100))[0].added, 0, 'a re-run adds nothing');
});

test('backfill stops at a market\'s listing instead of asking for every window back to the depth', async t => {
  const listed = NOW - 75 * DAY;
  const src = source(listed);
  const a = new CandleArchive(':memory:', { fetch: src.fetch, now: () => NOW });
  t.after(() => a.close());
  await a.sync(['Y'], ['5m']);
  src.calls.length = 0;
  const [r] = await a.backfill(['Y'], '5m', 2000);
  assert.equal(a.earliest('Y', '5m'), listed);
  assert.equal(r.added, 15 * 288);
  assert.ok(src.calls.length <= 3, `one window with bars, two empty ones, then it stops (${src.calls.length} calls)`);
});

test('backfill of a market the archive has never seen starts from now; a failing source is reported, not thrown', async t => {
  const src = source(0);
  const a = new CandleArchive(':memory:', { fetch: src.fetch, now: () => NOW });
  t.after(() => a.close());
  const seen: string[] = [];
  const [r] = await a.backfill(['Z'], '5m', 10, x => seen.push(x.symbol));
  assert.equal(r.added, 10 * 288); assert.deepEqual(seen, ['Z']);
  const bad = new CandleArchive(':memory:', { fetch: async () => { throw new Error('HTTP 429'); }, now: () => NOW });
  t.after(() => bad.close());
  assert.match((await bad.backfill(['Z'], '5m', 10))[0].error ?? '', /429/);
});
