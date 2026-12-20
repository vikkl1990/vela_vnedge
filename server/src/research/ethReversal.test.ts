import test from 'node:test';
import assert from 'node:assert/strict';
import { proposeRotation, settledRotation, staleMs } from './ethReversal.ts';
import type { Vote } from './ethAgentPolicy.ts';

const close = 1800000000000;
const s: Vote = { id: 5, scanner: 'reader', tf: '1m', side: 'short', close, at: close + 2000 };
const peer: Vote = { ...s, id: 4, scanner: 'peer', tf: '5m', at: s.at - 1000 };
const old = {
  id: 20,
  scannerId: 'other',
  tf: '1m',
  side: 'long' as const,
  qtyOpen: 17,
  entryAt: s.at - staleMs,
};
const young = { ...old, id: 21, entryAt: s.at - 20000 };

test('Age alone never releases a mixed book. Require the same close, distinct readers and earlier receipts', () => {
  const open = [old, young];
  for (const p of [
    { ...peer, at: s.at },
    { ...peer, close: close - 300000 },
    { ...peer, scanner: s.scanner },
    { ...peer, tf: s.tf },
    { ...peer, side: 'long' as const },
    { ...peer, scanner: 'machine-learning-rsi-held' },
  ])
    assert(!proposeRotation(s, [p], open, false));
  assert.deepEqual(proposeRotation(s, [peer], open, false)?.policies, ['two-frames']);
  assert(!proposeRotation(s, [peer, { ...peer, scanner: 'x', side: 'long' }], open, false));
  assert(!proposeRotation(s, [peer], [young], false));
  assert.deepEqual(proposeRotation(s, [], [old], false)?.policies, ['all-aged']);
  assert.deepEqual(proposeRotation(s, [], [{ ...old, scannerId: s.scanner }, young], false)?.policies, [
    'own-reversal',
  ]);
  assert(!proposeRotation(s, [], [{ ...old, scannerId: s.scanner, tf: '3m' }, young], false));
});
test('Reject stale, mixed, malformed or already reserved books, with no effect on holdings', () => {
  const open = [old, young],
    before = structuredClone(open);
  assert(!proposeRotation(s, [peer], open, true));
  assert(!proposeRotation({ ...s, at: close + 60000 }, [], [old], false));
  assert(!proposeRotation({ ...s, scanner: 'machine-learning-rsi' }, [], [old], false));
  assert(!proposeRotation(s, [peer], [old, old], false));
  assert(!proposeRotation(s, [peer], [old, { ...young, side: 'short' }], false));
  assert(!proposeRotation(s, [peer], [old, { ...young, qtyOpen: 0 }], false));
  assert.deepEqual(open, before);
});
test('The last confirmed close owns the settlement clock. No partial, stale, duplicate or wrong-generation receipt frees direction', () => {
  const plan = proposeRotation(s, [peer], [old, young], false)!;
  const ready = s.at + 1500;
  const [one, two] = [old, young].map(({ id, entryAt, qtyOpen: qty }, i) => ({
    id,
    entryAt,
    qty,
    ready,
    exchange: ready + 100,
    receipt: ready + 200,
    filled: ready + 210 + i,
  }));
  const check = (receipts: (typeof one)[], at = ready + 500, o = 0, p = 0) =>
    settledRotation(plan, receipts, at, o, p, 1500);
  assert.equal(check([two, one]), two.filled);
  for (const patch of [
    { qty: 16 },
    { entryAt: old.entryAt - 1 },
    { ready: ready - 1 },
    { exchange: ready - 1 },
    { receipt: ready },
    { filled: ready + 100 },
    { filled: ready + 501 },
    { filled: ready + 1120 },
  ])
    assert.equal(check([{ ...one, ...patch }, two]), undefined);
  assert(!check([one]));
  assert(!check([one, one]));
  assert(!check([one, two], plan.expires));
  assert(!check([one, two], ready + 500, 1));
  assert(!check([one, two], ready + 500, 0, 1));
});
