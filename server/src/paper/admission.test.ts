import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, type PaperConfig } from '../config.ts';
import {
  capReserved,
  executableLevels,
  intactNativeLevels,
  orderCapacity,
  orderFundingExposure,
  orderRisk,
  waitOrCancel,
  type AdmissionEnv,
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

/** An engine view that allows everything unless a check is told to refuse, and records what was asked. */
function fakeEnv(over: Partial<Record<'gate' | 'exposure' | 'funding' | 'headroom' | 'depth', string>> = {}) {
  const asked: string[] = [];
  let waits = true;
  const env = {
    risk: {
      gate: (req: unknown) => {
        asked.push('gate');
        return { ok: !over.gate, reason: over.gate, req };
      },
      exposureCheck: () => {
        asked.push('exposure');
        return over.exposure ?? null;
      },
    },
    fundingEntryBlock: () => {
      asked.push('funding');
      return over.funding ?? null;
    },
    size: () => size(20),
    oppositeHeadroom: () => {
      asked.push('headroom');
      return over.headroom ?? null;
    },
    depthRefusal: () => {
      asked.push('depth');
      return over.depth ?? null;
    },
    waitForEntryDepth: () => waits,
  } as unknown as AdmissionEnv;
  return { env, asked, wait: (v: boolean) => (waits = v) };
}
const capacity = (
  f: ReturnType<typeof fakeEnv>,
  opts: Partial<Parameters<typeof orderCapacity>[8]> = {},
  qty = 20,
) =>
  orderCapacity(f.env, cell, eth, 'long', 1500, 1490, 1000, size(qty), {
    needsDepthPrice: false,
    margin: true,
    resting: false,
    depthCell: cell as never,
    evidence: {} as never,
    replacing: undefined,
    ...opts,
  });

test('capacity runs margin, headroom, depth, funding and exposure in that order and stops at the first block', () => {
  const clear = fakeEnv();
  assert.equal(capacity(clear), null);
  assert.deepEqual(clear.asked, ['headroom', 'depth', 'funding', 'exposure']);

  const noPrice = fakeEnv();
  assert.deepEqual(capacity(noPrice, { needsDepthPrice: true }), {
    reason: 'fresh execution depth unavailable',
    mayWait: true,
  });
  assert.deepEqual(noPrice.asked, [], 'nothing else is asked without a depth price');

  const small = fakeEnv();
  assert.deepEqual(capacity(small, {}, 15), {
    reason: 'risk or available margin cannot fund the $50 scanner minimum',
    mayWait: false,
  });
  assert.deepEqual(small.asked, []);

  const headroom = fakeEnv({ headroom: 'reserved for the other side' });
  assert.deepEqual(capacity(headroom), { reason: 'reserved for the other side', mayWait: false });
  assert.deepEqual(headroom.asked, ['headroom']);

  const depth = fakeEnv({ depth: 'book too thin' });
  assert.deepEqual(
    capacity(depth),
    { reason: 'book too thin', mayWait: true },
    'only depth may be waited out',
  );
  assert.deepEqual(depth.asked, ['headroom', 'depth']);

  const funding = fakeEnv({ funding: 'funding against the trade' });
  assert.deepEqual(capacity(funding), { reason: 'funding against the trade', mayWait: false });
  assert.deepEqual(funding.asked, ['headroom', 'depth', 'funding']);

  const exposure = fakeEnv({ exposure: 'exposure cap' });
  assert.deepEqual(capacity(exposure), { reason: 'risk exposure cap', mayWait: false });

  // The resting limit fill judged margin with its size: the margin checks are skipped here.
  const limit = fakeEnv({ headroom: 'reserved for the other side' });
  assert.equal(capacity(limit, { margin: false }, 15), null);
  assert.deepEqual(limit.asked, ['depth', 'funding', 'exposure']);
});

test('funding and exposure pass without a risk manager or funding rule', () => {
  const bare = { risk: null, fundingEntryBlock: undefined } as unknown as AdmissionEnv;
  assert.equal(orderFundingExposure(bare, cell, 'long', 1500, 1000, size(20), undefined), null);
  assert.equal(orderRisk(bare, cell, 'long', 1500, 1490, 1000, eth, undefined), undefined);
});

test('the risk gate is told to skip the ATR and chop checks only where the desk says so', () => {
  const f = fakeEnv();
  const plain = orderRisk(f.env, { ...cell, atr: 4 }, 'long', 1500, 1490, 1000, eth, 7) as any;
  assert.equal('skipAtrAndChop' in plain.req, false);
  assert.deepEqual([plain.req.atr, plain.req.replacing, plain.req.sl], [4, 7, 1490]);
  const skip = { ...eth, ethScannerPaper: { ...eth.ethScannerPaper!, skipAtrAndChop: true } } as PaperConfig;
  assert.equal(
    (orderRisk(f.env, cell, 'long', 1500, 1490, 1000, skip, undefined) as any).req.skipAtrAndChop,
    true,
  );
});

test('a queued order waits only for a block that depth could lift, and is cancelled otherwise', () => {
  const f = fakeEnv();
  const cancelled: string[] = [];
  const cancel = (reason: string) => (cancelled.push(reason), null);
  const pe = {} as PendingEntry;
  waitOrCancel(f.env, pe, { reason: 'book too thin', mayWait: true }, 1000, cancel);
  assert.deepEqual(cancelled, [], 'it stays queued');
  waitOrCancel(f.env, pe, { reason: 'exposure cap', mayWait: false }, 1000, cancel);
  f.wait(false); // the wait has run out
  waitOrCancel(f.env, pe, { reason: 'book too thin', mayWait: true }, 1000, cancel);
  assert.deepEqual(cancelled, ['exposure cap', 'book too thin']);
});
