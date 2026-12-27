import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { saveSignalContext, signalContext, signalContexts } from './signalContext.ts';

const T = 1_800_000_000_000;
/** 61 closes one minute apart: flat at 100, then one +1% step at the end unless `flat`. */
const hour = (last = 101) =>
  Array.from({ length: 61 }, (_, i) => ({ time: T + i * 60_000, close: i === 60 ? last : 100 }));

test('stop distance and the fee share come from the reference price and the scanner stop', () => {
  const c = signalContext('long', 2000, 1997.2, hour());
  assert.equal(c.stopBps, 14);
  assert.equal(c.feeShare, 0.843);
  assert.equal(signalContext('short', 2000, 2010, hour()).stopBps, 50);
});

test('a stop on the wrong side, or none, gives no risk figures', () => {
  for (const sl of [2001, null, undefined, 0, NaN]) {
    const c = signalContext('long', 2000, sl, hour());
    assert.equal(c.stopBps, null);
    assert.equal(c.feeShare, null);
  }
});

test('the last hour gives its move and the spread of its one-minute moves', () => {
  const c = signalContext('long', 100, 99, hour(101));
  assert.equal(c.moveBps, 100);
  assert.ok(c.volBps! > 12 && c.volBps! < 13);
  const flat = signalContext('long', 100, 99, hour(100));
  assert.equal(flat.moveBps, 0);
  assert.equal(flat.volBps, 0);
});

test('a short or gapped minute series says nothing about the hour', () => {
  assert.equal(signalContext('long', 100, 99, hour().slice(5)).volBps, null);
  const gap = hour();
  gap[30] = { ...gap[30], time: gap[30].time + 60_000 };
  const c = signalContext('long', 100, 99, gap);
  assert.equal(c.volBps, null);
  assert.equal(c.moveBps, null);
  assert.equal(c.stopBps, 100);
});

test('context is stored once per signal and read back by id', () => {
  const db = new Db(':memory:');
  try {
    assert.equal(signalContexts(db, [7]).size, 0);
    saveSignalContext(db, 7, { stopBps: 14, feeShare: 0.843, volBps: 5.1, moveBps: -22 });
    saveSignalContext(db, 7, { stopBps: 99, feeShare: 1, volBps: 1, moveBps: 1 });
    assert.deepEqual(signalContexts(db, [7, 8]).get(7), {
      stopBps: 14,
      feeShare: 0.843,
      volBps: 5.1,
      moveBps: -22,
    });
    assert.equal(signalContexts(db, [8]).size, 0);
  } finally {
    db.db.close();
  }
});
