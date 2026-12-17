import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decisions, receipts, summarize } from './eth-reentry-study.mjs';

const prior = {
  id: 1,
  scanner: 'strat-trap-vwap-engine-author-native',
  tf: '1m',
  policy: 'a',
  side: 'long',
  exit: 120000,
  net: -1,
  entry: 100,
  fees: 0.1,
  at: 60001,
  reason: 'sl',
};
const next = {
  ...prior,
  id: 2,
  at: 180001,
  origin: 120000,
  price: 101,
  entry: 98,
  exit: 200000,
  net: 2,
  reason: 'tp3',
  family: 'trigger',
  confirmed: true,
  aligned: true,
};

test('no timer and no decision on a future outcome or current fill', () => {
  const accepts = (changes, previous = {}) =>
    decisions(
      [
        { ...prior, ...previous },
        { ...next, ...changes },
      ],
      'reclaim',
    )[1].accept;
  assert(accepts({}, { exit: 120000 }));
  assert(accepts({ price: 99 }, { exit: next.at + 1 }));
  assert(accepts({ price: 99 }, { exit: next.at }));
  assert(accepts({ price: 99 }, { exit: null, net: null }));
  assert(accepts({ side: 'short', price: 102 }));
  assert(accepts({ price: 99 }, { net: 1 }));
  for (const change of [{ policy: 'b' }, { tf: '3m' }, { scanner: 'other' }])
    assert(accepts({ price: 99, ...change }));
  assert(!accepts({ price: 99, entry: 102, net: 50 }));
  assert(!accepts({ price: 100, at: next.at + 86400000 }));
  assert(!accepts({ origin: 60000 }));
  assert(accepts({ side: 'short', price: 99 }, { side: 'short' }));
  assert(!accepts({ side: 'short', price: 101 }, { side: 'short' }));
});

test('skipping a winner cannot release the next retry and open receipts do not change P&L', () => {
  const rows = decisions(
    [prior, { ...next, price: 99 }, { ...next, id: 3, at: 300000, price: 99, exit: null, net: null }],
    'reclaim',
  );
  assert.deepEqual(
    rows.map((r) => r.accept),
    [true, false, false],
  );
  const result = summarize(rows);
  assert.equal(result.openSkipped, 1);
  assert.equal(result.winnersMissed, 1);
  assert.equal(result.netDifference, -2);
});

test('only validated, new, aligned, non-fallback STRAT triggers qualify for alignment', () => {
  const native = {
    ind: 'STRAT',
    sym: 'ETHUSD',
    tf: '1',
    v: '1.9.0',
    action: 'trigger_bull',
    setupTime: 120000,
    fallback: false,
    ftc: '15+30+1H-4H+D-W+M-Q+',
  };
  const signal = {
    id: 10,
    position_id: 2,
    scanner_id: prior.scanner,
    symbol: 'ETHUSD',
    tf: '1m',
    side: 'long',
    kind: 'entry',
    at: 180001,
    bar_time: 120000,
    action: 'opened',
    price: 101,
  };
  const fills = [
    { reason: 'entry', at: 180002, price: 101, qty: 1, pnl: 0, fee: 0.1 },
    { reason: 'sl', at: 200000, price: 100, qty: 1, pnl: -1, fee: 0 },
  ];
  const p = {
    id: 2,
    bt: 0,
    scanner_id: prior.scanner,
    policy_id: 'a',
    signal_id: 10,
    symbol: 'ETHUSD',
    tf: '1m',
    side: 'long',
    entry_at: 180002,
    exit_at: 200000,
    exit_reason: 'sl',
    qty: 1,
    qty_open: 0,
    status: 'closed',
    entry_price: 101,
    fills: JSON.stringify({ fills }),
    fees: 0.1,
    realized_pnl: -1,
  };
  function trial(message, position = {}, s = {}) {
    const rows = receipts({
      cutoff: 300000,
      positions: [{ ...p, ...position }],
      signals: [{ ...signal, message: JSON.stringify({ ...native, ...message }), ...s }],
    });
    return decisions([prior, ...rows], 'strat-aligned')[1].accept;
  }
  assert(trial({}));
  for (const changed of [
    { fallback: true },
    { fallback: undefined },
    { action: 'trap_long' },
    { setupTime: 60000 },
    { setupTime: 180000 },
    { sym: 'BTCUSD' },
    { ftc: '15+30-1H+' },
    { ftc: null },
    { v: '2' },
  ])
    assert(!trial(changed));
  assert.throws(() => trial({}, { fees: 0.2 }));
  assert.throws(() => trial({}, {}, { position_id: 3 }));
  assert.throws(() => trial({}, {}, { at: 179999 }));
});
