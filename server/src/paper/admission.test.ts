import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, type PaperConfig } from '../config.ts';
import {
  capReserved,
  executableLevels,
  intactNativeLevels,
  reservation,
  scannerMarginRefusal,
  type OrderCell,
} from './admission.ts';
import type { PendingEntry } from './engine.ts';
import { resolveLevels, type LevelResult, type sizeContracts } from './logic.ts';

type Size = ReturnType<typeof sizeContracts>;
const cfg = { ...DEFAULT_CONFIG.paper } as PaperConfig;
const eth = {
  ...cfg,
  ethScannerPaper: { minMarginUsd: 50, maxMarginUsd: 100, minLeverage: 5, maxLeverage: 20 },
} as PaperConfig;
const cell = {
  scannerId: 'admission-test',
  symbol: 'ETHUSD',
  tf: '5m',
  market: { tickSize: 0.05, contractValue: 0.01 },
} as OrderCell;
const size = (qty: number, extra: Partial<Size> = {}) =>
  ({ qty, marginLeverage: 5, leverage: 5, riskAmount: 2, ...extra }) as Size;

test('levels count as intact only when they are exactly the published stop and targets', () => {
  const resolved = resolveLevels(
    { side: 'long', price: 1500, sl: 1490, tp: [1520] },
    cfg,
    0.05,
  ) as LevelResult;
  assert.equal(intactNativeLevels('long', 1500, 1490, [1520], 0.05, resolved), true);
  assert.equal(intactNativeLevels('long', 1500, 1491, [1520], 0.05, resolved), false, 'a different stop');
  assert.equal(intactNativeLevels('long', 1500, 1490, [1525], 0.05, resolved), false, 'a different target');
  assert.equal(intactNativeLevels('long', 1500, undefined, [1520], 0.05, resolved), false, 'no stop');
  assert.equal(
    intactNativeLevels('long', 1489, 1490, [1520], 0.05, resolved),
    false,
    'price through the stop',
  );
  assert.equal(
    intactNativeLevels('long', 1521, 1490, [1520], 0.05, resolved),
    false,
    'price through the target',
  );
});

test('an order holds the scanner levels at an executable price, and says which check refused it', () => {
  const ok = executableLevels(
    cell,
    'long',
    1500,
    { sl: 1490, tp: [1520] },
    { sl: 1490, tp: [1520] },
    undefined,
    eth,
    false,
  );
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.levels.sl, 1490);
    assert.deepEqual(ok.levels.tp, [1520]);
    assert.equal(ok.scannerLevels, true, 'the ETH desk trades the scanner levels');
    assert.equal(ok.requiresTargets, false);
  }
  // The fill price has run through the published target: the levels are no longer the scanner's.
  const crossed = executableLevels(
    cell,
    'long',
    1521,
    { sl: 1490, tp: [1520] },
    { sl: 1490, tp: [1520] },
    undefined,
    eth,
    false,
  );
  assert.equal(crossed.ok, false);
  if (!crossed.ok) assert.ok(['resolve', 'intact'].includes(crossed.stage), crossed.stage);
  // Off the ETH desk and without a fee-aware cell the published levels are not compared.
  const loose = executableLevels(
    cell,
    'long',
    1500,
    { sl: 1490, tp: [1520] },
    { tp: [] },
    undefined,
    cfg,
    false,
  );
  assert.equal(loose.ok, true);
  if (loose.ok) assert.equal(loose.scannerLevels, false);
  // A fee-aware cell always needs targets.
  const aware = executableLevels(
    cell,
    'long',
    1500,
    { sl: 1490, tp: [] },
    { sl: 1490, tp: [] },
    undefined,
    cfg,
    true,
  );
  assert.deepEqual(aware.ok ? null : [aware.stage, aware.error], [
    'intact',
    'executable price crossed or changed the scanner stop or targets',
  ]);
});

test('the ETH desk margin bounds refuse a size below the minimum and pass one that meets it', () => {
  assert.equal(scannerMarginRefusal(cfg, size(1), 1500, 0.01), null, 'no bounds off the ETH desk');
  // $50 at 5x is $250 of notional, 16.7 contracts of $15 each: the minimum rounds down to 16.
  assert.equal(
    scannerMarginRefusal(eth, size(15), 1500, 0.01),
    'risk or available margin cannot fund the $50 scanner minimum',
  );
  assert.equal(
    scannerMarginRefusal(eth, size(16), 1500, 0.01),
    null,
    'whole contracts round the minimum down',
  );
  assert.equal(
    scannerMarginRefusal(eth, size(15, { laneLimit: 'frame lane is full' } as Partial<Size>), 1500, 0.01),
    'frame lane is full',
    'a lane limit is the stated reason',
  );
  const whole = {
    ...eth,
    ethScannerPaper: { ...eth.ethScannerPaper!, wholeContractBounds: true },
  } as PaperConfig;
  assert.equal(
    scannerMarginRefusal(whole, size(40), 1500, 0.01),
    'contract size exceeds the $100 scanner maximum',
  );
  assert.equal(scannerMarginRefusal(whole, size(17), 1500, 0.01), null);
  assert.ok(scannerMarginRefusal(whole, size(16), 1500, 0.01), '$48 of margin is under the minimum');
});

test('a queued order reserves its size and never fills more than it reserved', () => {
  assert.deepEqual(reservation(size(20), 1500, 0.01), { qty: 20, notional: 300, margin: 60, riskAmount: 2 });
  const pe = { reservation: { qty: 10, notional: 150, margin: 30, riskAmount: 1 } } as PendingEntry;
  const capped = capReserved(pe, size(20));
  assert.deepEqual([capped.qty, capped.riskAmount, capped.leverage], [10, 1, 2.5]);
  assert.equal(capReserved(pe, size(8)).qty, 8, 'a smaller fill is left alone');
  assert.equal(capReserved({} as PendingEntry, size(20)).qty, 20, 'no reservation, no cap');
});
