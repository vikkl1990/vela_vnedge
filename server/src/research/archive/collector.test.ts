import test from 'node:test';
import assert from 'node:assert/strict';
import { FiveMinuteArchive } from './collector.ts';
import type { ArchivedBar } from './store.ts';
const now = Math.floor(Date.now() / 300000) * 300000,
  start = now - 300000;
const minute = (i: number): ArchivedBar => ({
  symbol: 'BTCUSD',
  tf: '1m',
  source: 'runtime-closed',
  observedAt: now,
  bar: { time: start + i * 60000, open: 100 + i, high: 102 + i, low: 99 + i, close: 101 + i, volume: 10 },
});
test('long archive rolls up exactly five closed minutes, including out-of-order receipt and revisions', () => {
  const c = new FiveMinuteArchive();
  for (const i of [2, 0, 4, 1]) assert.deepEqual(c.push(minute(i), now), []);
  const bar = c.push(minute(3), now)[0];
  assert.deepEqual(bar.bar, { time: start, open: 100, high: 106, low: 99, close: 105, volume: 50 });
  const revised = minute(4);
  revised.bar.close = 104;
  assert.equal(c.push(revised, now)[0].bar.close, 104);
});
test('gaps, restart fragments and coarser candles cannot fabricate a complete five-minute window', () => {
  const c = new FiveMinuteArchive();
  for (const i of [0, 1, 3, 4]) assert.deepEqual(c.push(minute(i), now), []);
  assert.deepEqual(new FiveMinuteArchive().push(minute(2), now), []);
  assert.deepEqual(c.push({ ...minute(0), tf: '15m' }, now), []);
});
