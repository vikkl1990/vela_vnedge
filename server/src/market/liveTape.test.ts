import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LiveTape, RECENT_PRINTS, TAPE_WINDOWS, topOfBook } from './liveTape.ts';

const NOW = Date.UTC(2026, 11, 12, 16, 0, 0);
const print = (secAgo: number, aggressor: 'buy' | 'sell' | null, qty: number, price = 100) => ({ symbol: 'BTCUSD', price, qty, timeMs: NOW - secAgo * 1000, aggressor });

test('each window sums the prints inside it, by aggressor side', () => {
  const t = new LiveTape();
  t.onTrade(print(2, 'buy', 10), NOW); t.onTrade(print(3, 'sell', 4, 99), NOW); t.onTrade(print(20, 'buy', 5), NOW);
  t.onTrade(print(100, 'sell', 7), NOW); t.onTrade(print(250, null, 3), NOW);
  const v = t.view('BTCUSD', NOW), w = Object.fromEntries(v.windows.map(x => [x.seconds, x]));
  assert.deepEqual(v.windows.map(x => x.seconds), [...TAPE_WINDOWS]);
  assert.deepEqual([w[5].buy, w[5].sell, w[5].buyTrades, w[5].sellTrades], [10, 4, 1, 1]);
  assert.equal(w[5].buyValue, 1000); assert.equal(w[5].sellValue, 396);
  assert.deepEqual([w[5].high, w[5].low], [100, 99]);
  assert.deepEqual([w[30].buy, w[30].sell], [15, 4]);
  assert.deepEqual([w[120].buy, w[120].sell], [15, 11]);
  assert.equal(w[300].unknown, 3, 'a print without a side is counted apart');
  assert.equal(v.lastPrice, 100); assert.equal(v.lastAt, NOW - 2000);
});

test('prints age out of the windows and out of memory; a market with no prints is empty', () => {
  const t = new LiveTape();
  t.onTrade(print(4, 'buy', 10), NOW);
  assert.equal(t.view('BTCUSD', NOW + 10_000).windows[0].buy, 0, 'outside 5 s ten seconds later');
  assert.equal(t.view('BTCUSD', NOW + 10_000).windows[1].buy, 10, 'still inside 15 s');
  t.onTrade(print(400, 'buy', 99), NOW);
  assert.equal(t.view('BTCUSD', NOW).windows.at(-1)!.buy, 10, 'a print older than five minutes is not kept');
  t.onTrade({ ...print(0, 'sell', 1), timeMs: NOW + 400_000 }, NOW + 400_000);
  assert.equal(t.view('BTCUSD', NOW + 400_000).windows.at(-1)!.buy, 0);
  assert.equal(t.view('ETHUSD', NOW).lastPrice, null);
  assert.ok(t.view('ETHUSD', NOW).windows.every(w => w.buy === 0 && w.high === null));
  t.onTrade({ ...print(0, 'buy', 0) }, NOW); t.onTrade({ ...print(0, 'buy', 1, 0) }, NOW);
  assert.equal(t.view('BTCUSD', NOW).windows[0].buyTrades, 0, 'a zero size or price is a feed fault');
});

test('the trade log keeps the latest prints, newest first, bounded', () => {
  const t = new LiveTape();
  for (let i = 0; i < RECENT_PRINTS + 10; i++) t.onTrade({ symbol: 'BTCUSD', price: 100 + i, qty: 1, timeMs: NOW - 60_000 + i * 100, aggressor: i % 2 ? 'buy' : 'sell' }, NOW);
  const r = t.view('BTCUSD', NOW).recent;
  assert.equal(r.length, RECENT_PRINTS);
  assert.equal(r[0].price, 100 + RECENT_PRINTS + 9, 'newest first');
  assert.equal(r.at(-1)!.price, 110, 'the oldest ten were dropped');
  assert.deepEqual(t.view('ETHUSD', NOW).recent, []);
});

test('topOfBook keeps the nearest levels of each side, best first', () => {
  const b = topOfBook({ bids: [{ price: 99, size: 1 }, { price: 100, size: 2 }, { price: 98, size: 0 }], asks: [{ price: 103, size: 1 }, { price: 101, size: 5 }, { price: 102, size: 2 }] }, 2);
  assert.deepEqual(b.bids.map(l => l.price), [100, 99]);
  assert.deepEqual(b.asks.map(l => l.price), [101, 102]);
});
