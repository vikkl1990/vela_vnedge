import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreAt, withTrim, hourlyWindows } from './eth-dynamic-study.mjs';
test('delayed or unpurged probability never qualifies a signal', () => {
  const x = { at: 100, fold: 10, trainEnd: 9 };
  assert.equal(scoreAt([x], 100), undefined);
  assert.equal(scoreAt([x], 101), x);
  assert.equal(scoreAt([x], 20101), undefined);
  assert.equal(scoreAt([{ ...x, trainEnd: 10 }], 110), undefined);
});
test('a partial short release preserves prior fees and charges, then reduces the actual funding and last exit', () => {
  const p = {
    receipts: [
      { at: 1, reason: 'entry', qty: 17, fee: 0.15, pnl: 0 },
      { at: 2, reason: 'funding', qty: 0, pnl: -0.17, fee: 0 },
      { at: 4, reason: 'funding', qty: 0, pnl: -0.17, fee: 0 },
      { at: 5, reason: 'tp3', qty: 5, pnl: 1, fee: 0.1 },
      { at: 6, reason: 'tp3', qty: 12, pnl: 2.4, fee: 0.24 },
    ],
  };
  const fill = { at: 3, reason: 'capital', qty: 2, pnl: 0.4, fee: 0.02 };
  const r = withTrim(p, fill);
  assert.equal(r.receipts[1].pnl, -0.17);
  assert.ok(Math.abs(r.receipts[3].pnl + 0.15) < 1e-8);
  assert.deepEqual(
    r.receipts.map((x) => x.qty),
    [17, 0, 2, 0, 5, 10],
  );
  assert.equal(r.receipts[5].pnl, 2);
  assert.equal(p.receipts[4].qty, 12);
  assert.throws(() => withTrim(p, { ...fill, qty: 17 }));
});
test('independent hourly diagnostics include both partial hours, without losing or overlapping time', () => {
  assert.deepEqual(hourlyWindows(1, 7200001), [
    [1, 3600000],
    [3600000, 7200000],
    [7200000, 7200001],
  ]);
});

import { costProbe } from './eth-forecast-execution.mjs';
test('walk forward execution costs require both legs after their delays and honor consumed depth', () => {
  const paper = {
    latencyMs: 1500,
    feeRatePct: 0.05,
    feeTaxPct: 18,
    ethScannerPaper: {
      independentSides: true,
      wholeContractBounds: true,
      minLeverage: 5,
      maxLeverage: 50,
      minMarginUsd: 50,
      maxMarginUsd: 100,
    },
  };
  const events = Array.from({ length: 31 }, (_, i) => {
    const at = 10000 + i * 1000;
    return {
      at,
      kind: 'book',
      quote: { timeMs: at, receivedAt: at, bookTimeMs: at, bestBid: 1480, bestAsk: 1480.05 },
      book: {
        receivedAt: at,
        exchangeAt: at,
        bids: [{ price: 1480, size: 17 }],
        asks: [{ price: 1480.05, size: 17 }],
      },
      askUsed: 0,
      bidUsed: 0,
    };
  });
  const ctx = { byTime: () => paper, snap: { funding: [] }, events };
  const obs = costProbe(ctx, { at: 10000 }, false);
  assert.equal(obs.reason, 'priced');
  assert.equal(obs.qty, 17);
  assert.equal(obs.entryAt, 12000);
  assert.equal(obs.exitAt, 32000);
  assert.ok(obs.net < 0 && obs.fee > 0);
  assert.ok(costProbe(ctx, { at: 10000 }, true).net < obs.net);
  events[2].askUsed = 1;
  assert.equal(costProbe(ctx, { at: 10000 }, false).reason, 'depth size');
  events[2].askUsed = 0;
  events[5].kind = 'gap';
  assert.equal(costProbe(ctx, { at: 10000 }, false).reason, 'depth gap');
});
