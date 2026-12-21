import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EntryProbe, trialKeys } from '../server/src/research/ethEntryTrials.ts';
import { plan, propose, assess, select, variants } from './eth-entry-lab.mjs';
import { scope } from './eth-combined.mjs';
import { run } from './eth-entry-pipeline.mjs';

const t = 1800000000000;
const order = {
  scanner: 'strat-trap-vwap-engine-author-native',
  side: 'long',
  reference: 100,
  signal: 100,
  stop: 98,
  tick: 0.05,
  ready: t,
};
const top = (at = t + 1000, bid = 99.8, ask = 99.85) => ({
  at,
  exchange: at - 20,
  received: at - 10,
  bid,
  ask,
  bidSize: 20,
  askSize: 30,
});

test('entry trials enforce fresh observations and can spend each order only once', () => {
  const a = new EntryProbe(order, 'arrival');
  for (const x of [
    top(t),
    top(t + 1),
    { ...top(), received: t - 1 },
    { ...top(), received: t + 2000 },
    { ...top(), exchange: t + 2000 },
    { ...top(), bidSize: 0 },
    { ...top(), askSize: -1 },
    { ...top(), bid: 100 },
    { ...top(), at: NaN },
  ])
    assert.equal(a.sample(x, 99.85), false);
  assert(!a.sample(top(), undefined));
  assert(!a.sample(top(t + 2000), 98));
  assert(a.sample(top(t + 3000), 99.85));
  a.reset();
  assert(!a.sample(top(t + 4000), 99.85));
  for (const change of [
    { scanner: 'machine-learning-rsi-ai-classification-ranking-zeiierman-author-native-v1' },
    { stop: 101 },
    { tick: 0 },
    { ready: NaN },
  ])
    assert.throws(() => new EntryProbe({ ...order, ...change }, 'arrival'));
  assert.throws(() => new EntryProbe(order, 'missing'));
});
test('a price improvement or pullback must meet its threshold on either side', () => {
  for (const side of ['long', 'short']) {
    const d = side === 'long' ? 1 : -1;
    const params = { ...order, side, stop: 100 - d * 2 };
    for (const [key, limit] of [
      ['improve', 0.05],
      ['pullback', 0.2],
    ]) {
      const x = new EntryProbe(params, key);
      assert(!x.sample(top(), 100 - d * (limit - 0.01)));
      assert(x.sample(top(t + 2000), 100 - d * limit));
    }
  }
});
test('flow and reclaim require two independent books with no gap or reset', () => {
  for (const rule of ['support', 'reclaim']) {
    const p = new EntryProbe(order, rule);
    assert(!p.sample(top(), 99.85));
    assert(!p.sample({ ...top(t + 2000, 99.9, 99.95), received: t + 990 }, 99.95));
    assert(!p.sample(top(t + 4000, 99.9, 99.95), 99.95));
    p.reset();
    assert(!p.sample(top(t + 5000), 99.85));
    assert(p.sample(top(t + 6000, 99.9, 99.95), 99.95));
    const q = new EntryProbe({ ...order, side: 'short', stop: 102 }, rule);
    assert(!q.sample(top(t + 1000, 100.15, 100.2), 100.15));
    assert(q.sample(top(t + 2000, 100.05, 100.1), 100.05));
  }
});

function row(id) {
  const entryAt = t + id * 86400000,
    exitAt = entryAt + 5000;
  const outcome = (value) => ({
    value,
    changed: value !== -1,
    fees: 0.1,
    stopped: value === -1,
    terminal: exitAt,
  });
  return {
    id,
    scanner: order.scanner,
    tf: '1m',
    source: 's',
    policy: 'p',
    model: 'coordinated-depth-v1',
    side: 'long',
    decision: entryAt - 100,
    entryAt,
    exitAt,
    reason: 'sl',
    risk: 1,
    actual: -1,
    fees: 0.1,
    drift: 1,
    results: Object.fromEntries(
      Object.keys(variants).map((k) => [
        k,
        { base: outcome(k === 'support' ? 1 : -1), stress: outcome(k === 'support' ? 0.6 : -1) },
      ]),
    ),
  };
}
test('only closed trades can generate hypotheses, leaving the rest as diagnostic controls', () => {
  const cut = t + 5000;
  const data = {
    start: t - 2000,
    cutoff: t + 20000,
    trade_policies: [{ id: 'p', source_hash: 's' }],
    signals: [{ id: 2, position_id: 3, at: t, price: 99 }],
    positions: [
      {
        id: 3,
        signal_id: 2,
        entry_at: t + 1,
        exit_at: cut,
        side: 'long',
        scanner_id: order.scanner,
        tf: '1m',
        policy_id: 'p',
        entry_price: 100,
        exit_reason: 'sl',
        realized_pnl: -1,
        fees: 0.1,
      },
    ],
  };
  const before = plan(data, cut);
  assert.deepEqual(before.groups, {});
  data.positions[0].exit_at--;
  const g = Object.values(plan(data, cut).groups)[0];
  assert.deepEqual(g.train, [3]);
  assert.deepEqual(Object.keys(g.proposals).sort(), Object.keys(variants).sort());
  assert.deepEqual(propose([]), {});
  assert.equal(trialKeys.length, 5);
});
test('late outcomes cannot change either leg and an overlapping order stays out of evaluation', () => {
  const group = Array.from({ length: 62 }, (_, i) => row(i));
  const cut = group[6].entryAt;
  const frozen = {
    cut,
    groups: { [scope(group[0])]: { train: [0, 1, 2, 3, 4, 5], proposals: propose(group.slice(0, 6)) } },
  };
  const picks = select(group, frozen);
  assert.deepEqual(
    picks.map((x) => x.pick),
    ['support', 'scanner'],
  );
  const checks = assess(group, frozen);
  const support = checks.find((x) => x.variant === 'support');
  assert.equal(support.embargo, 1);
  assert.equal(support.holdout.m.closed, 55);
  assert.equal(support.holdout.m.testWR, 100);
  assert.equal(support.decision, 'hold');
  assert(support.blockers.some((x) => x.includes('continuity')));
  assert(support.blockers.includes('No reviewed agent release'));
  group[7].results.support.base.value = -200;
  group[8].results.arrival.base.value = 900;
  assert.deepEqual(select(group, frozen), picks);
  group[1].results.support.stress.value = -100;
  assert.equal(select(group, frozen)[0].pick, 'scanner');
  for (const field of ['tf', 'policy', 'source', 'side', 'model', 'scanner'])
    assert.throws(() => select([...group, { ...row(80), [field]: 'other' }], frozen));
});
test('failed attempts remain distinct and cannot produce a completed registry', async () => {
  const root = mkdtempSync(join(tmpdir(), 'entry-lab-'));
  try {
    for (let i = 0; i < 2; i++) await assert.rejects(run(join(root, 'missing'), root, t), /ENOENT/);
    const attempts = readdirSync(root);
    assert.equal(attempts.length, 2);
    for (const a of attempts) {
      assert.deepEqual(readdirSync(join(root, a)), ['FAILED']);
      assert.equal(JSON.parse(readFileSync(join(root, a, 'FAILED'))).decision, 'hold');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
