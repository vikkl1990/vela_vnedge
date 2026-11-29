import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CandleArchiveStore,
  validArchiveBar,
  archiveWindow,
  archiveQuiet,
  backfillWindow,
  type ArchivedBar,
} from './store.ts';
const now = Math.floor(Date.now() / 300000) * 300000;
const x: ArchivedBar = {
  symbol: 'BTCUSD',
  tf: '5m',
  source: 'runtime-closed',
  observedAt: now,
  bar: { time: now - 300000, open: 100, high: 102, low: 99, close: 101, volume: 10 },
};
test('archive rejects forming, unaligned, malformed and out-of-retention candles', () => {
  assert.ok(validArchiveBar(x, now));
  for (const patch of [
    { time: now },
    { time: now - 1 },
    { low: 103 },
    { high: 98 },
    { open: NaN },
    { volume: -1 },
    { time: now - 366 * 86400000 },
  ])
    assert.equal(validArchiveBar({ ...x, bar: { ...x.bar, ...patch } }, now), false);
  assert.equal(validArchiveBar({ ...x, observedAt: now + 1 }, now), false);
});
test('archive is idempotent, correction-aware, bounded and durable through restart; source permissions are private', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'candles.db');
  let s = new CandleArchiveStore(file);
  assert.deepEqual(s.write([x], now), { accepted: 1, rejected: 0, corrected: 0 });
  assert.deepEqual(s.write([x], now), { accepted: 0, rejected: 0, corrected: 0 });
  assert.equal(s.write([{ ...x, bar: { ...x.bar, close: 100.5 } }], now).corrected, 1);
  s.advance('BTCUSD', now - 300000);
  s.close();
  assert.equal(statSync(file).mode & 0o777, 0o600);
  s = new CandleArchiveStore(file);
  assert.equal(s.read('BTCUSD', '5m', now - 300000, now)[0].close, 100.5);
  assert.equal(s.before('BTCUSD', now), now - 300000);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM corrections').get()!.n, 1);
  s.maintain(now + 366 * 86400000);
  assert.equal(s.status()!.bars, 0);
  s.close();
});
test('archive never resamples across gaps; backfill and quiet windows are strictly bounded', () => {
  const start = now - (now % 900000) - 900000;
  const bars = Array.from({ length: 3 }, (_, i) => ({ ...x.bar, time: start + i * 300000 }));
  assert.equal(archiveWindow(bars, '15m', start, start + 900000).length, 1);
  assert.throws(() => archiveWindow(bars.slice(1), '15m', start, start + 900000), /incomplete/);
  assert.throws(() => archiveWindow(bars, '1m', start, start + 900000), /invalid/);
  const w = backfillWindow(now, now)!;
  assert.equal(w.to - w.from, 1000 * 300000);
  assert.equal(backfillWindow(now - 366 * 86400000, now), null);
  const quiet = now - (now % 900000) + 120000;
  assert.ok(archiveQuiet(quiet, false, quiet));
  assert.ok(!archiveQuiet(quiet, true, quiet));
  assert.ok(!archiveQuiet(quiet, false, quiet - 60000));
  assert.ok(!archiveQuiet(quiet - 120000, false, quiet - 120000));
});
