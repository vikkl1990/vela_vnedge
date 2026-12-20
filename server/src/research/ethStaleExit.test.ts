import test from 'node:test';
import assert from 'node:assert/strict';
import { StaleMonitor } from './ethStaleExit.ts';

const start = 1_790_000_000_000,
  hour = 3_600_000;
const mark = (dt: number, net = -0.5) => ({
  at: start + dt,
  exchange: start + dt - 100,
  received: start + dt - 50,
  net,
});

test('ages run from the entry fill, require confirmation and never re-fire on resume', () => {
  const m = new StaleMonitor(start, '15m', 1);
  for (const dt of [hour - 1000, hour]) assert.deepEqual(m.observe(mark(dt)), []);
  assert.deepEqual(m.observe(mark(hour + 1000)), ['1h']);
  m.interrupt();
  for (const [n, rule] of [
    [3, '12-bars'],
    [4, '4h'],
    [12, '12h'],
  ] as const) {
    assert.deepEqual(m.observe(mark(n * hour)), []);
    assert.deepEqual(m.observe(mark(n * hour + 1000)), [rule]);
    assert.deepEqual(m.observe(mark(n * hour + 2000)), []);
  }
});

test('reject invalid inputs, stale or repeated receipts and gaps between confirmations', () => {
  for (const tf of ['0m', '1h', '5']) assert.throws(() => new StaleMonitor(start, tf, 1));
  assert.throws(() => new StaleMonitor(start, '1m', 0));
  for (const bad of [
    { ...mark(hour + 1000), exchange: start + hour - 1 },
    { ...mark(hour + 1000), received: start + hour + 1001 },
    { ...mark(hour + 1000), net: NaN },
    mark(hour),
    mark(hour + 4000),
  ]) {
    const m = new StaleMonitor(start, '3m', 2);
    m.observe(mark(hour));
    assert.deepEqual(m.observe(bad), []);
    m.interrupt();
    const x = mark(hour + 5000);
    m.observe(x);
    assert.deepEqual(m.observe({ ...x, at: x.at + 500 }), []);
    assert.deepEqual(m.observe(mark(hour + 6000)), ['1h', '12-bars']);
  }
});

test('stall and giveback require 30 minutes without a new executable high and two matching signs', () => {
  const m = new StaleMonitor(start, '1m', 4);
  m.observe(mark(hour / 2, 1));
  for (let i = hour / 2 + 1000; i < hour; i += 1000) assert.deepEqual(m.observe(mark(i, 0.6)), []);
  assert.deepEqual(m.observe(mark(hour, 0.5)), []);
  assert.deepEqual(m.observe(mark(hour + 1000, -0.1)), ['1h', '12-bars']);
  assert.deepEqual(m.observe(mark(hour + 2000, 0.45)), []);
  assert.deepEqual(m.observe(mark(hour + 3000, 0.49)), ['giveback']);
  m.observe(mark(hour + 4000, -0.1));
  assert.deepEqual(m.observe(mark(hour + 5000, -0.1)), ['stalled-loss']);
});

test('a new high or lost depth resets the progress timer and discards old peaks', () => {
  for (const gap of [true, false]) {
    const m = new StaleMonitor(start, '30m', 1);
    for (let i = hour / 2; i <= hour; i += 1000) m.observe(mark(i, 1));
    if (gap) m.interrupt();
    else m.observe(mark(hour + 1000, 2));
    for (let i = hour + 2000; i <= hour * 1.5; i += 1000) {
      const cues = m.observe(mark(i, 0.1));
      assert(!cues.includes('giveback') && !cues.includes('12-bars'));
    }
  }
});
