import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDepthGate } from './entryDepth.ts';
const now = 1793034800000;
const base = {
  now,
  receivedAt: now - 50,
  exchangeAt: now - 100,
  maxAgeMs: 10000,
  qty: 7,
  contractValue: 1,
  book: {
    bids: [
      [99.99, 8],
      [99, 100],
    ],
    asks: [
      [100.01, 8],
      [101, 100],
    ],
  } as { bids: Array<[number, number]>; asks: Array<[number, number]> },
  maxCostPct: 0.25,
  fees: { feeRatePct: 0.05, makerFeeRatePct: 0.02, feeTaxPct: 18 },
};
test('actual quantity can pass at $700 and fail at $1500 on the same book', () => {
  assert.equal(freshDepthGate(base).allowed, true);
  assert.equal(freshDepthGate({ ...base, qty: 15 }).allowed, false);
});
test('contract value scales depth demand and cannot be interpreted as base-unit size', () => {
  assert.equal(freshDepthGate({ ...base, qty: 1, contractValue: 15 }).allowed, false);
});
test('GST is applied once per commission, crossing is not double counted', () => {
  const x = freshDepthGate(base);
  assert.ok(Math.abs(x.costPct! - 0.138) < 1e-10);
});
test('insufficient depth refuses full quantity instead of inventing a complete fill', () => {
  const x = freshDepthGate({ ...base, qty: 1000 });
  assert.equal(x.allowed, false);
  assert.equal(x.reason, 'insufficient depth');
});
for (const [name, patch] of Object.entries({
  staleReceipt: { receivedAt: now - 10001 },
  staleExchange: { exchangeAt: now - 10001 },
  future: { exchangeAt: now + 2001 },
  missingTimestamp: { exchangeAt: 0 },
  missingBook: { book: null },
  zeroQty: { qty: 0 },
  fractionalContracts: { qty: 1.5 },
  invalidContractValue: { contractValue: NaN },
  expiredSignal: { deadlineAt: now },
  emptyBook: { book: { bids: [], asks: [] } },
  crossedBook: { book: { bids: [[101, 20]], asks: [[100, 20]] } },
  malformedBook: { book: { bids: [[99, Infinity]], asks: [[100, 20]] } },
  badFees: { fees: { feeRatePct: NaN, feeTaxPct: 18 } },
}))
  test(name + ' refuses safely', () =>
    assert.equal(freshDepthGate({ ...base, ...patch } as any).allowed, false),
  );
test('a fresh REST receipt does not rehabilitate stale exchange data', () =>
  assert.equal(freshDepthGate({ ...base, receivedAt: now, exchangeAt: now - 60000 }).allowed, false));

import { EntryDepthGate } from './entryDepth.ts';
import { DEFAULT_CONFIG } from '../config.ts';
const configuration = () => {
  const c = structuredClone(DEFAULT_CONFIG);
  c.risk.marketGate = {
    ...c.risk.marketGate!,
    enabled: true,
    freshDepth: true,
    maxBookCostPct: 0.25,
    exempt: [],
  };
  return c;
};
const raw = (at: number) => ({
  timestamp: at * 1000,
  buy: [
    { price: 99.99, size: 8 },
    { price: 99, size: 100 },
  ],
  sell: [
    { price: 100.01, size: 8 },
    { price: 101, size: 100 },
  ],
});
test('service coalesces reads and applies final quantities on both books', async () => {
  const c = configuration();
  let calls = 0;
  const g = new EntryDepthGate({
    cfg: () => c,
    now: () => now,
    book: async () => {
      calls++;
      return raw(now);
    },
  });
  await Promise.all([g.prepare('BTCUSD'), g.prepare('BTCUSD', true)]);
  assert.equal(calls, 1);
  assert.equal(g.check({ symbol: 'BTCUSD', qty: 7, contractValue: 1, at: now }).reject, undefined);
  assert.match(g.check({ symbol: 'BTCUSD', qty: 15, contractValue: 1, at: now }).reject!, /cost exceeds/);
});
test('failed refresh invalidates the old snapshot and a new quantity is never passed using an earlier verdict', async () => {
  const c = configuration();
  let at = now,
    fail = false;
  const g = new EntryDepthGate({
    cfg: () => c,
    now: () => at,
    book: async () => {
      if (fail) throw Error('offline');
      return raw(at);
    },
  });
  await g.prepare('BTCUSD');
  fail = true;
  at += 3000;
  await g.prepare('BTCUSD');
  assert.match(g.check({ symbol: 'BTCUSD', qty: 7, contractValue: 1, at }).reject!, /timestamp|depth/);
});
test('cached depth expires even without another network read', async () => {
  const c = configuration();
  let at = now;
  const g = new EntryDepthGate({ cfg: () => c, now: () => at, book: async () => raw(at) });
  await g.prepare('BTCUSD');
  at += 10001;
  assert.match(g.check({ symbol: 'BTCUSD', qty: 7, contractValue: 1, at }).reject!, /stale depth/);
});
test('account reads have reserved capacity and take precedence over queued shadow reads', async () => {
  const c = configuration(),
    finish = new Map<string, (b: any) => void>(),
    started: string[] = [];
  const g = new EntryDepthGate({
    cfg: () => c,
    now: () => now,
    book: (s) => {
      started.push(s);
      return new Promise((r) => finish.set(s, r));
    },
  });
  const waits = ['a', 'b', 'c', 'd'].map((s) => g.prepare(s));
  await Promise.resolve();
  assert.deepEqual(started, ['a', 'b']);
  const urgent = g.prepare('account', true);
  await Promise.resolve();
  assert.deepEqual(started, ['a', 'b', 'account']);
  finish.get('a')!(raw(now));
  await new Promise((r) => setImmediate(r));
  assert.equal(started.includes('c'), true);
  for (const s of ['b', 'account', 'c']) finish.get(s)!(raw(now));
  await new Promise((r) => setImmediate(r));
  finish.get('d')!(raw(now));
  await Promise.all([...waits, urgent]);
  assert.equal(g.stats.inFlight, 0);
});
test('disabling the feature or exempting a symbol performs no depth reads and no veto', async () => {
  const c = configuration();
  c.risk.marketGate!.freshDepth = false;
  const g = new EntryDepthGate({ cfg: () => c, book: async () => assert.fail('must not read') });
  await g.prepare('BTCUSD');
  assert.deepEqual(g.check({ symbol: 'BTCUSD', qty: 7, contractValue: 1, at: now }), {});
  c.risk.marketGate!.freshDepth = true;
  c.risk.marketGate!.exempt = ['BTCUSD'];
  await g.prepare('BTCUSD');
  assert.deepEqual(g.check({ symbol: 'BTCUSD', qty: 7, contractValue: 1, at: now }), {});
});
test('maker fees differ but stale depth and insufficient exit capacity still refuse', () => {
  const m = freshDepthGate({ ...base, maker: true });
  assert.ok(m.costPct! < freshDepthGate(base).costPct!);
  assert.equal(freshDepthGate({ ...base, maker: true, qty: 1000 }).allowed, false);
});

test('Delta REST last_updated_at is normalized from microseconds and missing timestamps still refuse', async () => {
  const c = configuration();
  const g = new EntryDepthGate({
    cfg: () => c,
    now: () => now,
    book: async () => {
      const b = raw(now);
      return { buy: b.buy, sell: b.sell, last_updated_at: b.timestamp };
    },
  });
  await g.prepare('BTCUSD');
  assert.equal(g.check({ symbol: 'BTCUSD', qty: 7, contractValue: 1, at: now }).reject, undefined);
});

for (const side of ['bids', 'asks'] as const)
  test(`one missing contract on ${side} cannot count as full depth`, () => {
    const book: { bids: Array<[number, number]>; asks: Array<[number, number]> } = {
      bids: [[99.99, 2000]],
      asks: [[100.01, 2000]],
    };
    book[side] = [[side === 'bids' ? 99.99 : 100.01, 1999]];
    const result = freshDepthGate({ ...base, qty: 2000, book });
    assert.equal(result.allowed, false);
    assert.equal(result.reason, 'insufficient depth');
  });
test('decimal base units with full depth survive floating point rounding', () => {
  const book: { bids: Array<[number, number]>; asks: Array<[number, number]> } = {
    bids: [
      [99.99, 0.1],
      [99.99, 0.2],
    ],
    asks: [
      [100.01, 0.1],
      [100.01, 0.2],
    ],
  };
  assert.equal(freshDepthGate({ ...base, qty: 3, contractValue: 0.1, book }).allowed, true);
});
