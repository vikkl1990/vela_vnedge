import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { assertParity, canonical } from './support/parity.ts';

test('parity gate rejects changes in fill quantity, fees and frozen policy without hiding them in normalization', () => {
  const original = JSON.parse(
    fs.readFileSync(new URL('./fixtures/parity/shadow-maker-timing-fees.json', import.meta.url), 'utf8'),
  ).value;
  for (const mutate of [
    (v: typeof original) => {
      v.orders[0].qty += 1;
    },
    (v: typeof original) => {
      v.orders[0].fee += 0.01;
    },
    (v: typeof original) => {
      v.positions[0].policy_id = 'different-policy';
    },
  ]) {
    const changed = structuredClone(original);
    mutate(changed);
    // A failure here must never be allowed to rewrite the baseline.
    const update = process.env.VNEDGE_UPDATE_PARITY,
      reports = process.env.VNEDGE_PARITY_REPORT_DIR;
    delete process.env.VNEDGE_UPDATE_PARITY;
    delete process.env.VNEDGE_PARITY_REPORT_DIR;
    try {
      assert.throws(() => assertParity('shadow-maker-timing-fees', changed), /replay changed/);
    } finally {
      if (update !== undefined) process.env.VNEDGE_UPDATE_PARITY = update;
      if (reports !== undefined) process.env.VNEDGE_PARITY_REPORT_DIR = reports;
    }
  }
  assert.throws(() => canonical({ fee: NaN }), /non-finite/);
  assert.notEqual(canonical([1, 2]), canonical([2, 1]), 'event ordering is significant');
});
