import { test } from 'node:test';
import assert from 'node:assert/strict';
import { priceTimeRefusal } from './observationTime.ts';
const T = 1800000000000;
test('price freshness is independent of arrival and cannot accept unknown/future clocks', () => {
  assert.equal(priceTimeRefusal(T - 9999, T), null);
  assert.equal(priceTimeRefusal(T - 10001, T), 'stale price arrival');
  assert.equal(priceTimeRefusal(T, T, false), 'unknown source time');
  assert.equal(priceTimeRefusal(0, T), 'unknown source time');
  assert.equal(priceTimeRefusal(T + 2001, T), 'future source time');
});
