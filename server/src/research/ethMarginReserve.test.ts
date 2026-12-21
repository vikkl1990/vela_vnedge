import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG, type PaperConfig } from '../config.ts';
import { minimumTicket, reserveDecision } from './ethMarginReserve.ts';

const cfg: PaperConfig = {
  ...DEFAULT_CONFIG.paper,
  feeRatePct: 0.05,
  feeTaxPct: 18,
  ethScannerPaper: {
    minMarginUsd: 50,
    maxMarginUsd: 100,
    minLeverage: 5,
    maxLeverage: 50,
    wholeContractBounds: true,
    independentSides: true,
  },
};
test('a rounded ticket and its entry fee must fit uncommitted cash', () => {
  const t = minimumTicket(1482.5, 0.01, 5, cfg)!;
  assert.equal(t.qty, 17);
  assert.ok(Math.abs(t.margin - 50.405) < 1e-9 && Math.abs(t.fee - 0.14869475) < 1e-9);
  const b = { available: 50.11882929, long: 0, short: 662.5886 };
  assert.ok(b.available < 50 + 250 * 0.00059);
  for (const m of ['current', 'empty', 'shortOnly', 'majority', 'two', 'shortCrowd'] as const)
    assert.equal(reserveDecision(m, b, 'long', t.cash, t.cash).reason, 'unfunded');
});
test('one-sided short reserve only redirects the last ticket, never an open position', () => {
  const b = Object.freeze({ available: 101, long: 0, short: 612 });
  assert.equal(reserveDecision('current', b, 'short', 50.5, 50.6).reason, 'fits');
  assert.equal(reserveDecision('shortOnly', b, 'short', 50.5, 50.6).reason, 'reserve');
  assert.equal(reserveDecision('shortOnly', b, 'short', 50.5, 50.5).reason, 'fits');
  assert.equal(reserveDecision('shortOnly', b, 'long', 50.6, 50.5).retained, 0);
  assert.equal(reserveDecision('shortOnly', { ...b, long: 50 }, 'short', 50.5, 50.6).reason, 'fits');
  assert.equal(
    reserveDecision('shortOnly', { ...b, short: 0, long: 612 }, 'long', 50.5, 50.6).reason,
    'fits',
  );
});
test('pending opposite collateral prevents one-sided reserve, majority compares gross commitments', () => {
  for (const side of ['long', 'short'] as const) {
    const b = { available: 90, long: 0, short: 0, [side]: 200 };
    assert.equal(reserveDecision('empty', b, side, 50, 51).reason, 'reserve');
    const mixed = { ...b, [side === 'long' ? 'short' : 'long']: 100 };
    assert.equal(reserveDecision('empty', mixed, side, 50, 51).reason, 'fits');
    assert.equal(reserveDecision('majority', mixed, side, 50, 51).retained, 51);
    assert.equal(reserveDecision('two', mixed, side, 50, 51).retained, 102);
  }
});
test('no invented margin or leverage for invalid inputs', () => {
  for (const lev of [0, 4, 51, NaN]) assert.equal(minimumTicket(1482.5, 0.01, lev, cfg), undefined);
  assert.equal(minimumTicket(1000, 1, 5, cfg), undefined);
  assert.equal(minimumTicket(1482.5, 0.01, 5, { ...cfg, ethScannerPaper: undefined }), undefined);
  assert.throws(() => reserveDecision('empty', { available: 90, long: 0, short: -1 }, 'short', 50, 51));
  assert.throws(() => reserveDecision('empty', { available: 90, long: 0, short: 0 }, 'short', NaN, 51));
});
