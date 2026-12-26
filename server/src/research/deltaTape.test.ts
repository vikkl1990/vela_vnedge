import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadTape, makerFill, parseTapeTime, pathBars, takerFill, tapeBars, tapeOf } from './deltaTape.ts';

const t0 = Date.parse('2026-12-01T00:00:00Z');
test('the published tape parses as UTC microseconds, aggressor side and rejects what it cannot read', async (t) => {
  assert.equal(parseTapeTime('2026-12-01 00:00:05.517014'), t0 + 5517.014);
  assert.equal(parseTapeTime('2026-12-01 00:00:05'), t0 + 5000);
  assert.ok(Number.isNaN(parseTapeTime('yesterday')));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tape-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'a.csv');
  fs.writeFileSync(
    file,
    [
      'product_symbol,price,size,timestamp,buyer_role',
      'ETHUSD,1665.30000000,34,2026-12-01 00:00:06.806254,maker',
      'ETHUSD,1665.20000000,1,2026-12-01 00:00:05.517014,taker',
      'BTCUSD,90000,1,2026-12-01 00:00:05.6,taker',
      'ETHUSD,0,1,2026-12-01 00:00:07,taker',
      'ETHUSD,1665.4,2,2026-12-01 00:00:07,unknown',
      '',
    ].join('\n'),
  );
  const tape = await loadTape([file], 'ETHUSD');
  // Out-of-order rows are sorted; another market, a zero price and an unknown role are not trades.
  assert.deepEqual([tape.n, tape.rejected], [2, 3]);
  assert.deepEqual([...tape.price], [1665.2, 1665.3]);
  assert.deepEqual([...tape.buy], [1, 0]);
  assert.deepEqual([...tape.size], [1, 34]);
});

const row = (s: number, price: number, buy: boolean, size = 1) => ({ at: t0 + s * 1000, price, size, buy });
test('candles and the one-second path come from prints only', () => {
  const tape = tapeOf([row(1, 100, true), row(30, 103, true, 2), row(59.9, 99, false), row(125, 101, true)]);
  // No print in the second minute: no candle is invented for it.
  assert.deepEqual(tapeBars(tape, 60_000), [
    { time: t0, open: 100, high: 103, low: 99, close: 99, volume: 4 },
    { time: t0 + 120_000, open: 101, high: 101, low: 101, close: 101, volume: 1 },
  ]);
  assert.deepEqual(
    [...pathBars(tape, t0 + 20_000, t0 + 60_000)].map((b) => [b.time - t0, b.high, b.low, b.close]),
    [
      [30_000, 103, 103, 103],
      [59_000, 99, 99, 99],
    ],
  );
  assert.equal(tapeBars(tape, 60_000, t0 + 60_000).length, 1);
});

test('a market order takes the next print on its own side; a resting limit needs a trade through it', () => {
  const tape = tapeOf([
    row(1, 100.0, false), // bid side shown at 100.0
    row(2, 100.5, true), // ask side shown at 100.5
    row(11, 100.4, false),
    row(12, 100.6, true),
    row(13, 100.0, false), // touches a 100.0 bid: no proof of a fill
    row(14, 99.9, false), // trades through it
    row(40, 100.7, true),
  ]);
  const sent = t0 + 10_000;
  assert.deepEqual(takerFill(tape, sent, 'buy', 5000), { i: 3, at: t0 + 12_000, price: 100.6 });
  assert.deepEqual(takerFill(tape, sent, 'sell', 5000), { i: 2, at: t0 + 11_000, price: 100.4 });
  assert.equal(takerFill(tape, sent, 'buy', 1000), null);
  const buy = makerFill(tape, sent, 'buy', 30_000, 0.05)!;
  assert.equal(buy.limit, 100);
  assert.deepEqual(buy.fill, { i: 5, at: t0 + 14_000, price: 100 });
  // The same order with a shorter wait is a missed trade, not a fill at a worse price.
  assert.equal(makerFill(tape, sent, 'buy', 3500, 0.05)!.fill, null);
  const sell = makerFill(tape, sent, 'sell', 30_000, 0.05)!;
  assert.equal(sell.limit, 100.5);
  assert.deepEqual(sell.fill, { i: 3, at: t0 + 12_000, price: 100.5 });
  // Crossed last prints: the limit steps one tick inside the opposite touch instead of resting marketable.
  const crossed = tapeOf([row(1, 100.5, false), row(2, 100.4, true), row(20, 100.3, false)]);
  assert.ok(Math.abs(makerFill(crossed, t0 + 3000, 'buy', 30_000, 0.05)!.limit - 100.35) < 1e-9);
  // Nothing printed on our side in the last minute: no touch to rest at.
  assert.equal(makerFill(tapeOf([row(1, 100, true)]), t0 + 3000, 'buy', 30_000, 0.05), null);
});
