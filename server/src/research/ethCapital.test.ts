import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capitalReceipt } from './ethCapital.ts';
test('capital observation includes reservations and filters exposure by desk, frame and direction', () => {
  const s = { scannerId: 'a', tf: '1m', side: 'short' };
  const p = { ...s, symbol: 'ETHUSD', qtyOpen: 12 };
  const book = {
    ethPortfolio: () => ({
      independentSides: true,
      wallet: 500,
      openMargin: 350,
      pendingMargin: 50,
      pendingFees: 0.1,
      available: 99.9,
    }),
    openPositions: () =>
      [
        p,
        { ...p, tf: '3m' },
        { ...p, scannerId: 'b' },
        { ...p, qtyOpen: 0 },
        { ...p, side: 'long' },
        { ...p, symbol: 'SOLUSD' },
      ].map((x, i) => ({ ...x, id: i + 1 })),
  } as unknown as Parameters<typeof capitalReceipt>[0];
  const a = capitalReceipt(book, s, 50)!;
  assert.deepEqual(a.openIds, [1, 2, 3, 5]);
  assert.deepEqual([a.sameSide, a.sameFrame, a.sameScanner, a.slotCeiling], [3, 2, 2, 1]);
  assert.equal(capitalReceipt(book, s, 0), undefined);
  assert.equal(
    capitalReceipt(
      { ...book, ethPortfolio: () => ({ ...book.ethPortfolio(), independentSides: false }) },
      s,
      50,
    ),
    undefined,
  );
});
