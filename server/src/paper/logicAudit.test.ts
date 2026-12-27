import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyScriptExit, economicFills } from './logic.ts';
import { targetLegFilled } from './partialExits.ts';

const fill = (reason: string, at: number, qty = 0) => ({ reason, at, qty });

test('a target with nothing allocated is never hit; an allocated one needs its contracts filled', () => {
  const stopped = { legs: [0, 0, 16], fills: [fill('entry', 1, 16), fill('sl', 5, 16)] } as any;
  assert.deepEqual(
    [0, 1, 2].map((i) => targetLegFilled(stopped, i)),
    [false, false, false],
  );
  const partial = { legs: [4, 0, 12], fills: [fill('entry', 1, 16), fill('tp1', 3, 3)] } as any;
  assert.equal(targetLegFilled(partial, 0), false, '3 of 4 contracts');
  partial.fills.push(fill('tp1', 4, 1));
  assert.deepEqual(
    [0, 1, 2].map((i) => targetLegFilled(partial, i)),
    [true, false, false],
  );
  assert.equal(targetLegFilled({ legs: [], fills: [] } as any, 0), false, 'no allocation recorded');
});

test('funding appended after the exit is replayed where it took effect', () => {
  // Position 51161: the settlement was effective 2.6 s before the exit and reconciled after it.
  const fills = [fill('entry', 1000, 16), fill('sl', 9000, 16), fill('funding', 6386)];
  assert.deepEqual(
    economicFills(fills, 1000).map((f) => f.reason),
    ['entry', 'funding', 'sl'],
  );
  assert.deepEqual(
    fills.map((f) => f.reason),
    ['entry', 'sl', 'funding'],
    'the ledger keeps its receipt order',
  );
});

test('fills at the same instant keep their receipt order, and duplicates are not merged', () => {
  const fills = [
    fill('entry', 1000, 16),
    fill('tp1', 5000, 4),
    fill('funding', 5000),
    fill('funding', 5000),
    fill('sl', 7000, 12),
  ];
  assert.deepEqual(
    economicFills(fills, 1000).map((f) => f.reason),
    ['entry', 'tp1', 'funding', 'funding', 'sl'],
  );
});

test('executions out of order, or anything before the entry, are still refused', () => {
  assert.throws(
    () => economicFills([fill('entry', 1000), fill('sl', 9000), fill('tp1', 5000)], 1000),
    /Out-of-order execution/,
  );
  assert.throws(() => economicFills([fill('entry', 1000), fill('funding', 900)], 1000), /before entry/);
});

test('a script that reports a target touch does not flag a level with no contracts', () => {
  const pos = {
    status: 'open',
    tp: [101, 102, 103],
    tpHit: [false, false, false],
    legs: [0, 0, 16],
    qtyOpen: 16,
    side: 'long',
    fills: [],
  } as any;
  const fills = applyScriptExit(pos, 'tp1', 101, 1_800_000_000_000, {} as any, 'both', 101);
  assert.equal(fills.length, 0);
  assert.deepEqual(pos.tpHit, [false, false, false]);
  assert.equal(pos.qtyOpen, 16);
  // A later alert for the next level is equally harmless.
  assert.equal(applyScriptExit(pos, 'tp2', 102, 1_800_000_000_001, {} as any, 'both', 102).length, 0);
  assert.deepEqual(pos.tpHit, [false, false, false]);
});
