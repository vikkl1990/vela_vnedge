import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rank, queue } from '../server/src/desks/ethRanking.ts';
import { studies, solanaSnapshot, deskRoutes } from '../server/src/isolation/deskRoutes.ts';
import { SpotLab } from '../server/src/desks/solanaLab.ts';
import { measure, evaluateEntry } from './paper-desk-study.mjs';

function signal() {
  const f = {
    tf: '1m',
    ema8: 3,
    ema21: 2,
    close: 4,
    vwap: 2,
    rsi: 55,
    previousRsi: 50,
    relativeVolume: 1.2,
    closedAt: 600000,
    receivedAt: 600100,
    seeded: false,
  };
  return {
    id: 1,
    scanner: 'scanner',
    at: 600200,
    tf: '1m',
    side: 'long',
    price: 12,
    stop: 11,
    stage: 'open',
    action: 'opened',
    fills: [{ id: 42, at: 600500 }],
    review: {
      at: 600300,
      depth: 0.4,
      flow: 0.3,
      support: 3,
      against: 1,
      indicators: { setup: 'continuation', signal: f, context: { ...f, tf: '5m' } },
    },
  };
}
test('rank uses captured frames only and never the later money or exit', () => {
  const x = signal(),
    base = rank(x);
  assert.equal(base.points, 6);
  assert.equal(base.plan, 'First book');
  assert.deepEqual(rank({ ...x, net: -50, review: { ...x.review, exitReason: 'protect' } }), base);
  assert.equal(rank({ ...x, side: 'short', stop: 14 }).points, 2);
  assert.equal(rank({ ...x, review: { ...x.review, opposed: true } }).plan, 'Pullback');
  for (const change of [{ tf: '30m' }, { seeded: true }, { receivedAt: 600300 }, { rsi: NaN }]) {
    const copy = signal();
    Object.assign(copy.review.indicators.context, change);
    assert.equal(rank(copy).points, null);
  }
  for (const change of [
    { scanner: 'machine-learning-rsi-ai-classification-ranking-zeiierman' },
    { stop: 13 },
    { review: { ...x.review, depth: null } },
    { review: null },
  ])
    assert.equal(rank({ ...x, ...change }).points, null);
  assert.throws(() => evaluateEntry({ id: 2 }, { id: 1 }, { id: 3 }), /assert/i);
});
test('capacity overlap never treats an unverified order as a fill, sides and slow lanes stay visible', () => {
  const x = signal(),
    y = { ...x, id: 2, action: 'rejected:margin', stage: 'blocked', side: 'short', stop: 13, fills: [] };
  assert.equal(queue([x, y], 700000).overlap, 1);
  assert.equal(queue([{ ...x, stage: 'unverified' }, y], 700000).overlap, 0);
  const slow = { ...x, id: 330, tf: '30m', at: 200, review: null, stage: 'closed' };
  const list = queue(
    [slow, ...Array.from({ length: 100 }, (_, i) => ({ ...y, id: i + 10 })), { ...x, id: 408, at: 800000 }],
    700000,
  );
  assert.equal(list.total, 101);
  assert.equal(list.rows.length, 17);
  assert(list.rows.some((x) => x.tf === '30m'));
});
test('omitted winners cost real net, missing data never become a 0% win rate', () => {
  const r = measure(
    [
      { actual: 2, reserve: 0, withheld: true },
      { actual: -1, reserve: -1 },
    ],
    'reserve',
  );
  assert.deepEqual(r, { closed: 1, wins: 0, net: -1, wr: 0, skips: 1, cut: 1, changed: 1 });
  assert.equal(measure([], 'joint').net, null);
  assert.equal(measure([{ withheld: true, reserve: 0, actual: 3 }], 'reserve').wr, null);
});
test('read-only desk routes require the independent ETH Paper lock and never register writes', () => {
  const routes = new Map(),
    add = (m, u, f) => {
      assert.equal(m, 'GET');
      routes.set(u, f);
    };
  const app = {
    ethScalpingOnly: true,
    db: { readOnly: false },
    config: {
      get: () => ({ runtimeProfile: 'eth-scalping', execution: { mode: 'live', allowProduction: true } }),
    },
  };
  deskRoutes(add, app);
  assert.equal(routes.size, 0);
  app.db.readOnly = true;
  deskRoutes(add, app);
  assert.equal(routes.size, 3);
  for (const fn of routes.values()) assert.throws(fn, { status: 503 });
});
test('mixed, stale, impossible and promotion-eligible views fail closed', () => {
  const x = { ...new SpotLab().view(), at: 2000, slot: 200, newPools: null };
  assert.equal(solanaSnapshot(x, 3000).desk, 'solana');
  for (const y of [
    { at: 4000 },
    { desk: 'eth' },
    { mode: 'live' },
    { baseline: { ...x.baseline, cash: 1 } },
    { candidate: { ...x.candidate, receipts: [{ slot: 100, sourceSlot: 100 }] } },
  ])
    assert.throws(() => solanaSnapshot({ ...x, ...y }, 3000));
  assert.throws(() => solanaSnapshot(x, 48000));
  assert.throws(() => studies({ version: 1, desk: 'eth', windows: [], promotionEligible: true }, 3000));
});
