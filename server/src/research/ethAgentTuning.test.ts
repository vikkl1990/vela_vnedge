import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../config.ts';
import { openPosition } from '../paper/logic.ts';
import { entryPattern, exitAfterCosts, scope } from './ethAgentTuning.ts';
import { evaluate, released, type Evaluation } from './ethAgentPolicy.ts';

const start = 1800000000000,
  now = start + 1000;
const subject = { scanner: 'reader', tf: '1m', side: 'long' as const, source: 'a', policy: 'b' };
const frame = {
  tf: '1m',
  closedAt: start,
  receivedAt: start + 500,
  close: 99,
  ema8: 99,
  ema21: 101,
  vwap: 100,
  rsi: 40,
  previousRsi: 42,
  relativeVolume: 0.6,
  seeded: false,
};
const view = {
  signal: frame,
  context: { ...frame, tf: '5m' },
  setup: 'wait' as const,
  reason: 'Weak participation',
  history: { count: 24, wins: 0, days: 3, meanR: -1, through: start - 1, weak: true },
};
test('pooled outcomes and standalone votes cannot control the new entry, confirmed setups survive', () => {
  const a = evaluate(subject, [], now, undefined, 0, { indicators: view });
  assert(a.wait);
  assert(!entryPattern(subject, a, 'scanner'));
  assert(!entryPattern(subject, a, 'opposed'));
  assert(entryPattern(subject, a, 'countertrend'));
  assert(entryPattern(subject, a, 'thin'));
  assert(!entryPattern({ ...subject, side: 'short' }, a, 'thin'));
  assert(!entryPattern(subject, { ...a, at: start + 500 }, 'thin'));
  assert(!entryPattern(subject, { ...a, at: start + 60000 }, 'thin'));
  assert(!entryPattern({ ...subject, tf: '3m' }, a, 'thin'));
  assert(!entryPattern(subject, { ...a, indicators: null }, 'thin'));
  for (const setup of ['continuation', 'reversal'] as const)
    assert(!entryPattern(subject, { ...a, indicators: { ...view, setup } }, 'thin'));
  for (const key of Object.keys(subject))
    assert.notEqual(scope(subject), scope({ ...subject, [key]: 'different' }));
  assert(!released(subject, 'entry') && !released(subject, 'exit'));
});

function project(side: 'long' | 'short', gain: number, age = 300000) {
  const at = now - age;
  const cfg = {
    ...structuredClone(DEFAULT_CONFIG.paper),
    feeRatePct: 0.05,
    feeTaxPct: 18,
    slippageBps: 0,
    depthUsdPerBp: 0,
    latencyMs: 1500,
    scalperOffer: {
      enabled: true,
      joinedAt: at - 1,
      majors: ['ETHUSD'],
      majorsMinutes: 30,
      othersMinutes: 15,
      excluded: [],
    },
  };
  const pos = openPosition({
    id: 1,
    scannerId: 'reader',
    scannerName: 'reader',
    symbol: 'ETHUSD',
    tf: '1m',
    side,
    qty: 10,
    contractValue: 0.01,
    entryPrice: 100,
    at,
    sl: side === 'long' ? 90 : 110,
    tp: [side === 'long' ? 110 : 90],
    riskAmount: 1,
    levelsSource: 'script',
    signalId: 1,
    cfg,
    bt: false,
  });
  const bid = side === 'long' ? 100 + gain : 99.99 - gain,
    ask = bid + 0.01;
  const book = {
    receivedAt: now - 10,
    exchangeAt: now - 50,
    seq: 3,
    bids: [{ price: bid, size: 10 }],
    asks: [{ price: ask, size: 10 }],
  };
  const a = {
    ...evaluate({ ...subject, side }, [], now),
    exit: true,
    exitReason: 'protect',
    context: { whale: true, rug: false, shill: false, adverse: false, depth: 0, drop: 0 },
    market: {
      at: now,
      received: book.receivedAt,
      exchange: book.exchangeAt,
      seq: 3,
      bid,
      ask,
      bidQty: 10,
      askQty: 10,
      flow: -0.3,
      prints: 10,
      lastTrade: now - 10,
      bidDrop: 0,
      askDrop: 0,
    },
  } satisfies Evaluation;
  return { pos, cfg, a, book };
}

test('cost check uses both sides, remaining depth, accrued funding and no mutations', () => {
  for (const side of ['long', 'short'] as const) {
    for (const [gain, net, buffered] of [
      [0.04, false, false],
      [0.08, true, false],
      [0.3, true, true],
    ] as const) {
      const { pos, cfg, a, book } = project(side, gain);
      const copy = structuredClone(pos);
      assert.equal(exitAfterCosts(pos, cfg, a, book, 0, 'net'), net);
      assert.equal(exitAfterCosts(pos, cfg, a, book, 0, 'buffered'), buffered);
      assert(!exitAfterCosts(pos, cfg, a, book, 0, 'confirmed'));
      assert(!exitAfterCosts(pos, cfg, a, book, 1, 'net'));
      assert(!exitAfterCosts(pos, cfg, a, { ...book, seq: 2 }, 0, 'net'));
      assert(!exitAfterCosts(pos, cfg, a, book, -1, 'net'));
      assert(!exitAfterCosts({ ...pos, qtyOpen: 9 }, cfg, a, book, 0, 'net'));
      assert(!exitAfterCosts({ ...pos, realizedPnl: -1 }, cfg, a, book, 0, 'net'));
      assert.deepEqual(pos, copy);
    }
  }
});
test('closing waiver can expire during latency, including the stress delay', () => {
  const f = (gain: number, age: number, mode: 'net' | 'buffered') => {
    const { pos, cfg, a, book } = project('long', gain, age);
    return exitAfterCosts(pos, cfg, a, book, 0, mode);
  };
  assert(f(0.08, 1800000 - 1500, 'net'));
  assert(!f(0.08, 1800000 - 1499, 'net'));
  assert(f(0.13, 1800000 - 4500, 'buffered'));
  assert(!f(0.13, 1800000 - 4499, 'buffered'));
});
