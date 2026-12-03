import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewEntry } from './entryRevalidation.ts';
const M = 60000,
  H = 60 * M,
  T = 1800000000000;
const candle = (time: number, close = 100) => ({
  time,
  open: 100,
  high: Math.max(101, close),
  low: Math.min(99, close),
  close,
  volume: 1,
});
const input = () => ({
  side: 'long' as 'long' | 'short',
  tf: '1h',
  signalAt: T + 5000,
  at: T + 6 * M,
  signalBar: { time: T - H, high: 105, low: 95, close: 100 },
  bars: Array.from({ length: 6 }, (_, i) => candle(T + i * M)),
});
test('wait hypotheses expose stale fills without changing their input or activating a rule', () => {
  const x = input(),
    before = JSON.stringify(x),
    r = reviewEntry(x);
  assert.deepEqual(
    r.waits.map((w) => w.status),
    ['skip', 'keep', 'keep'],
  );
  assert.equal(r.signalExtreme.status, 'keep');
  assert.equal(r.promotionEligible, false);
  assert.equal(JSON.stringify(x), before);
  assert.equal(reviewEntry({ ...x, at: x.signalAt + 300000 }).waits[0].status, 'keep');
});
test('only completed causal minute closes invalidate the frozen signal extreme', () => {
  const x = input();
  x.bars[0] = candle(T, 94);
  assert.equal(reviewEntry(x).signalExtreme.status, 'skip');
  x.side = 'short';
  assert.equal(reviewEntry(x).signalExtreme.status, 'keep');
  x.bars[0] = candle(T, 106);
  assert.equal(reviewEntry(x).signalExtreme.status, 'skip');
  x.side = 'long';
  x.bars[0] = { ...candle(T), low: 90 }; // predecision/intraminute wick is not a timed invalidation
  assert.equal(reviewEntry(x).signalExtreme.status, 'keep');
  assert.equal(reviewEntry({ ...x, bars: [...x.bars, candle(x.at, 1)] }).signalExtreme.status, 'keep');
});
test('missing, malformed, duplicate and gapped context is unknown, never a verified keep', () => {
  const x = input();
  for (const y of [
    { ...x, signalBar: undefined },
    { ...x, signalBar: { ...x.signalBar, time: T } },
    { ...x, bars: x.bars.slice(1) },
    { ...x, bars: [...x.bars.slice(1), x.bars[1]] },
    { ...x, bars: x.bars.map((b, i) => (i ? b : { ...b, close: NaN })) },
  ])
    assert.equal(reviewEntry(y).signalExtreme.status, 'unknown');
  assert.ok(reviewEntry({ ...x, signalAt: x.at + 1 }).waits.every((w) => w.status === 'unknown'));
});
