import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconstruct, compare } from './eth-capital-study.mjs';
import { measure } from './paper-desk-study.mjs';
const now = 1797867000000;
const events = ['1m', '5m'].flatMap((tf) =>
  Array.from({ length: 40 }, (_, i) => {
    const time = now - (40 - i) * parseInt(tf) * 60000;
    const receivedAt = time + parseInt(tf) * 60000 + 10;
    return {
      kind: 'candle_closed',
      symbol: 'ETHUSD',
      source: 'execution-candles',
      receivedAt,
      payload: {
        tf,
        symbol: 'ETHUSD',
        historical: false,
        receivedAt,
        bar: { time, open: 1400, high: 1403, low: 1397, close: 1400 + (i % 3), volume: 30 + i },
      },
    };
  }),
);
const call = {
  id: 5,
  tf: '1m',
  at: now + 11,
  side: 'long',
  snapshot: JSON.stringify({ review: { indicators: null } }),
};
test('separate research view preserves actual and requires contiguous earlier execution receipts on both frames', () => {
  const a = reconstruct([call], events.toReversed()).get(5);
  const i = JSON.parse(a.snapshot).review.indicators;
  assert.equal(i.context.tf, '5m');
  assert.equal(i.signal.tf, '1m');
  assert.equal(i.context.seeded, false);
  assert.equal(JSON.parse(call.snapshot).review.indicators, null);
  assert.equal(reconstruct([a], events).get(5), a);
  const same = { ...call, at: now + 10 };
  assert.equal(reconstruct([same], events).get(5), same);
  for (const change of [
    { source: 'wrong' },
    { symbol: 'SOLUSD' },
    { receivedAt: now + 1 },
    { payload: { ...events.at(-1).payload, historical: true } },
  ])
    assert.equal(reconstruct([call], [...events.slice(0, -1), { ...events.at(-1), ...change }]).get(5), call);
  assert.equal(
    reconstruct(
      [call],
      events.filter((_, i) => i !== 16),
    ).get(5),
    call,
  );
});
const inventory = Array.from({ length: 5 }, (_, i) => ({
  id: i + 1,
  scannerId: 'sc',
  tf: i === 0 ? '3m' : '1m',
  side: i === 4 ? 'short' : 'long',
  entry_at: 100 + i * 10,
  exit_at: i === 0 ? 115 : null,
}));
const rows = inventory.map((p) => ({
  id: p.id,
  scanner: p.scannerId,
  entryAt: p.entry_at,
  tf: p.tf,
  side: p.side,
  at: p.entry_at - 1,
  points: p.id === 4 ? null : 1,
  actual: p.id === 2 ? 4 : -1,
}));
test('overlap counts active same-side holdings and deducts previously omitted trades, with no profit credit for released margin', () => {
  const x = compare(rows.toReversed(), inventory, 'scanner');
  assert.deepEqual(
    x.map((r) => r.withheld),
    [false, true, false, false, false],
  );
  assert.equal(x[2].sameScanner, 0);
  assert.equal(x[3].sameFrame, 1);
  const m = measure(x, 'reserve');
  assert.equal(m.cut, 1);
  assert.equal(m.net, -4);
  assert.equal(m.closed, 4);
  assert.equal(measure(compare(rows, inventory, 'scanner-only'), 'reserve').net, 0);
  assert.throws(() => compare(rows, inventory.slice(1), 'frame'));
  assert.throws(() => compare(rows, [...inventory, inventory[0]], 'scanner'));
});
test('a new frame requires actual same-frame overlap and independent signals on other sides are never charged', () => {
  const a = compare(
    rows.map((r) => ({ ...r, points: 2 })),
    inventory,
    'frame',
  );
  assert.deepEqual(
    a.map((r) => r.withheld),
    [false, false, false, true, false],
  );
});
