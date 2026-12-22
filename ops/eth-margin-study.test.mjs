import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cashAt, quoteReady, atOrAfter, continuous, summarize } from './eth-margin-study.mjs';

const lot = {
  id: 1,
  signal_id: 11,
  entry_at: 9,
  scanner_id: 'x',
  tf: '3m',
  side: 'short',
  entry_price: 1500,
  contract_value: 0.01,
  lev: 5,
  qty: 17,
  receipts: [
    { at: 9, reason: 'entry', qty: 17, pnl: 0, fee: 0.15 },
    { at: 11, reason: 'funding', qty: 17, pnl: -0.1, fee: 0 },
    { at: 10012, reason: 'tp1', qty: 7, pnl: 1, fee: 0.1 },
    { at: 10014, reason: 'sl', qty: 10, pnl: -2, fee: 0 },
  ],
};
const book = { positions: [lot], start: 10 };
test('carried collateral stays locked through the receipt timestamp; no double-charging past fees or treating funding as an exit', () => {
  let b = cashAt(book, 100, 11, 1490);
  assert.equal(b.available, 49);
  assert.equal(b.short, 51);
  assert.equal(b.wallet, 100);
  assert.ok(b.equity > 100);
  assert.equal(cashAt(book, 100, 10010, 1490).wallet, 100);
  assert.equal(cashAt(book, 100, 10011, 1490).wallet, 99.9);
  b = cashAt(book, 100, 10012, 1510);
  assert.equal(b.margin, 51);
  assert.ok(Math.abs(b.available - 47.2) < 1e-9);
  b = cashAt(book, 100, 10014, 1500);
  assert.equal(b.margin, 30);
  assert.ok(Math.abs(b.available - 70.8) < 1e-9);
  assert.equal(cashAt(book, 100, 10015, 1500).margin, 0);
});
test('gross exposure across independent sides, opening fees and displaced receipts never net or duplicate', () => {
  const alt = {
    ...lot,
    side: 'long',
    id: -3,
    signal_id: 13,
    entry_at: 10,
    receipts: [{ ...lot.receipts[0], at: 10 }],
  };
  const r = cashAt(book, 110, 11, 1490, new Set(), [alt]);
  assert.equal(r.margin, 102);
  assert.equal(r.short, r.long);
  assert.ok(Math.abs(r.available - 7.85) < 1e-9);
  assert.equal(cashAt(book, 100, 10014, 1500, new Set([11])).wallet, 100);
  assert.equal(cashAt(book, 100, 10, 1500, new Set(), [alt]).long, 0);
});
test('stale, inverted, future or pre-ready depth is not a fill, and ticks cannot cover book gaps', () => {
  const q = { bestAsk: 101, bestBid: 100, timeMs: 1500, receivedAt: 1550, bookTimeMs: 1500 };
  assert.ok(quoteReady(q, 1550, 1500));
  for (const patch of [{ timeMs: 1499 }, { receivedAt: 1600 }, { bookTimeMs: 1560 }, { bestBid: 101 }]) {
    assert.equal(quoteReady({ ...q, ...patch }, 1550, 1500), false);
  }
  assert.equal(quoteReady(q, 2501, 1500), false);
  const events = [
    { at: 1000, kind: 'book' },
    { at: 2000, kind: 'trade' },
    { at: 4001, kind: 'book' },
  ];
  assert.equal(atOrAfter(events, 1001), 1);
  assert.equal(continuous(events, 0, 4001), false);
  assert.equal(continuous(events, 0, 4000), true);
  assert.equal(continuous([{ at: 500, kind: 'gap' }], 0, 1000), false);
});
test('include open displacement but never assign it realized P&L or count it as a win', () => {
  const open = { ...lot, id: 2, signal_id: 12, receipts: [lot.receipts[0]] };
  const actual = { positions: [lot, open], omit: new Set(), audit: [] };
  const a = summarize(actual, actual, 'x', '3m', 'short');
  assert.equal(a.open, 1);
  assert.equal(a.closed, 1);
  assert.equal(a.wins, 0);
  assert.ok(Math.abs(a.net + 1.35) < 1e-10);
  const b = summarize(
    { ...actual, positions: [], omit: new Set([11, 12]), unresolved: 1 },
    actual,
    'All',
    'All',
    'All',
  );
  assert.equal(b.displaced, 2);
  assert.equal(b.displacedOpen, 1);
  assert.equal(b.displacedNet, a.net);
  assert.equal(b.complete, false);
  assert.equal(b.WR, null);
  assert.equal(b.net, null);
  assert.equal(summarize(actual, actual, 'x', '1m', 'long').closed, 0);
});
