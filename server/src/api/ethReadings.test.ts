import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ethReadings } from './ethReadings.ts';

const M = 60_000;
const end = Date.UTC(2026, 11, 26, 6, 0);
/** `n` contiguous closed bars of `step` minutes ending at `end`, price flat at 1000 with a one-point range. */
const series = (n: number, step: number, volume = 10) =>
  Array.from({ length: n }, (_, i) => ({
    time: end - (n - i) * step * M,
    open: 1000,
    high: 1000.5,
    low: 999.5,
    close: 1000,
    volume,
  }));

test('readings come from closed Delta candles; a window with a gap or stale data is null, never estimated', () => {
  const one = series(195, 1);
  one[194] = { ...one[194], high: 1010, close: 1005, volume: 100 }; // the newest minute
  for (let i = 0; i < 15; i++) one[i].volume = 5; // the comparison window three hours earlier
  const r = ethReadings({ at: end + 5_000, one, five: series(15, 5), quarter: series(96, 15) });
  assert.equal(r.price, 1005);
  assert.equal(r.closedAt, end);
  assert.equal(+r.rangePct.m5!.toFixed(4), +(((1010 - 999.5) / 1005) * 100).toFixed(4));
  assert.equal(r.volume15m, 14 * 10 + 100);
  assert.equal(+r.volumeGrowthPct!.toFixed(2), +((240 / 75 - 1) * 100).toFixed(2));
  assert.ok(r.natrPct.m1! > 0 && r.natrPct.m5! > 0);
  assert.equal(+r.day!.changePct.toFixed(2), 0.5);
  assert.equal(r.day!.toHighPct, 0); // the 15m series tops at 1000.5, below the latest close
  assert.equal(r.funding, null);
  assert.equal(r.book, null);

  const gap = one.filter((_, i) => i !== 100);
  const g = ethReadings({ at: end + 5_000, one: gap, five: [], quarter: [] });
  assert.equal(g.rangePct.h1, +g.rangePct.h1!); // the last hour is still continuous
  assert.equal(g.rangePct.h3, null);
  assert.equal(g.volumeGrowthPct, null);
  assert.equal(g.natrPct.m5, null);
  assert.equal(g.day, null);

  const stale = ethReadings({ at: end + 10 * M, one, five: series(15, 5), quarter: series(96, 15) });
  assert.equal(stale.price, null);
  assert.equal(stale.rangePct.m5, null);
});

test('the book reading names the largest displayed level per side and drops a stale or crossed book', () => {
  const book = {
    receivedAt: end,
    bids: [
      { price: 999, size: 5 },
      { price: 990, size: 50 },
    ],
    asks: [
      { price: 1001, size: 70 },
      { price: 1005, size: 9 },
    ],
  };
  const base = { one: series(5, 1), five: [], quarter: [] };
  const r = ethReadings({ at: end + 1_000, ...base, book });
  assert.equal(+r.book!.spreadBps.toFixed(1), 20);
  assert.deepEqual([r.book!.bid.price, r.book!.ask.price], [990, 1001]);
  assert.equal(+r.book!.bid.distancePct.toFixed(1), 1);
  assert.equal(ethReadings({ at: end + 20_000, ...base, book }).book, null);
  assert.equal(
    ethReadings({ at: end, ...base, book: { ...book, bids: [{ price: 1002, size: 1 }] } }).book,
    null,
  );
  const f = { ratePct: 0.005, predictedRatePct: null, nextAt: end + 3600_000, at: end, lastChargedAt: null };
  assert.equal(ethReadings({ at: end, ...base, funding: f }).funding!.ratePct, 0.005);
});
