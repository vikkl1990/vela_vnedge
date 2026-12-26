import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ethReversion } from './ethReversion.ts';

const end = 1_800_000_000_000;
const minute = 60_000;
const long = { tf: '5m', barTime: end - 5 * minute, at: end + 10_000, side: 'long' as const };
const short = { ...long, side: 'short' as const };
const far = { time: end - 241 * minute, close: 102 };
const near = { time: end - 31 * minute, close: 101 };

test('ETH reversion uses exact closes, including for a late delivery, and excludes ties', () => {
  const bars = [
    far,
    { time: far.time + minute, close: 90 },
    near,
    { time: near.time + minute, close: 90 },
    { time: end, close: 80 },
  ];
  for (const tf of ['1m', '3m', '5m', '15m', '30m']) {
    const signal = { ...long, tf, barTime: end - parseInt(tf) * minute, at: end + minute };
    assert.deepEqual(ethReversion(signal, 100, bars), {
      version: 1,
      mode: 'observe',
      end,
      price: 100,
      close30m: 101,
      close4h: 102,
      verdict: 'pass',
    });
  }
  for (const price of [101, 101.5, 102]) {
    assert.equal(ethReversion(long, price, bars).verdict, 'skip');
    assert.equal(ethReversion(short, price, bars).verdict, 'skip');
  }
  assert.equal(ethReversion(short, 103, bars).verdict, 'pass');
  assert.equal(ethReversion(short, 100, bars).verdict, 'skip');
  assert.equal(ethReversion(long, 103, bars).verdict, 'skip');
});

test('incomplete, ambiguous or misaligned history cannot authorize ETH reversion', () => {
  for (const bars of [[near], [far], [far, near, near], [far, { ...near, close: NaN }]])
    assert.equal(ethReversion(long, 100, bars).verdict, 'unknown');
  for (const price of [null, 0, Infinity, NaN])
    assert.equal(ethReversion(long, price, [far, near]).verdict, 'unknown');
  for (const signal of [
    { ...long, at: end - 1 },
    { ...long, barTime: long.barTime + 1 },
    { ...long, tf: 'bad' },
  ])
    assert.equal(ethReversion(signal, 100, [far, near]).verdict, 'unknown');
});
