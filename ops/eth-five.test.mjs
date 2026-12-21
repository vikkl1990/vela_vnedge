import test from 'node:test';
import assert from 'node:assert/strict';
import { inventoryAt, planFor, protect, fiveRules, attachPlans } from './eth-five.mjs';
import { cashCheck, screen } from './eth-five-report.mjs';
import { allocate, request, released, capacity } from './eth-five-capital.mjs';
import { verifiedFills } from './eth-five-live.mjs';
import { ETH_STRAT } from '../server/src/scanners/ethStrat.ts';

const base = 1800000000000;
const cell = {
  scanner: ETH_STRAT,
  tf: '1m',
  side: 'long',
  policy: 'p',
  qty: 17,
  partialEligible: true,
  context: { direction: 'aligned' },
  decision: { frame: 0, scanner: 0, same: 0, opposite: 0, retry: false, reverse: false, fresh: false },
};
function plan(change = {}, key = 'five25') {
  return planFor({ ...cell, decision: { ...cell.decision, ...change } }, key);
}
const order = {
  id: 7,
  at: base,
  scanner_id: ETH_STRAT,
  tf: '1m',
  policy_id: 'p',
  reason: 'entry',
  qty: 17,
  price: 1500,
  contract_value: 0.01,
  side: 'long',
  lev: 5,
  order_id: 30,
};
test('as-of inventory includes carry, excludes future and same-clock fills and releases partial quantities only', () => {
  const rows = [
    order,
    { ...order, at: base + 1, id: 8, side: 'short' },
    { ...order, at: base + 2, reason: 'tp1', qty: 7 },
    { ...order, at: base + 3, reason: 'sl', qty: 10 },
  ];
  const view = (t) => inventoryAt(rows, base + t, cell);
  assert.equal(view(0).same, 0);
  assert.equal(view(1).same, 51);
  assert.equal(view(1).opposite, 0);
  assert.equal(view(2).opposite, 51);
  assert.equal(view(3).same, 30);
  assert.equal(view(3).lastClose, null);
  assert.equal(view(4).lastClose, base + 3);
  assert.equal(view(4).lastOpposite, base + 1);
  assert.throws(() => inventoryAt([...rows, { ...rows[3], at: base + 4 }], base + 5, cell));
});
test('the STRAT identity comes from versioned native messages, never an inferred trap setup', () => {
  const msg = {
    ind: 'STRAT',
    v: '1.9.0',
    sym: 'ETHUSD',
    tf: '1',
    action: 'trigger_bull',
    fallback: false,
    setupTime: base,
  };
  const o = { ...order, at: base + 62000 };
  const binding = {
    inventory: [o],
    positions: [{ id: 7 }],
    unfinished: [],
    start: base,
    cutoff: base + 70000,
    signals: [{ id: 1, at: base + 61000, position_id: 7, bar_time: base, side: 'long' }],
    strat: [{ id: 1, message: JSON.stringify(msg) }],
  };
  const c = { ...structuredClone(cell), id: 7 };
  const s = {
    item: {
      cell: c,
      p: {
        entryAt: o.at,
        fills: [{ orderId: 30 }],
        contractValue: 0.01,
        entryPrice: 1500,
        qty: 17,
        marginLeverage: 5,
      },
      cfg: {
        ethScannerPaper: {
          independentSides: true,
          minMarginUsd: 50,
          maxMarginUsd: 100,
          minLeverage: 5,
          maxLeverage: 50,
        },
      },
    },
    pending: { signal_id: 1 },
  };
  attachPlans(binding, [s]);
  assert.equal(c.decision.setup, 'trigger');
  assert.equal(c.decision.retry, false);
  binding.strat[0].message = JSON.stringify({ ...msg, action: 'trap_long' });
  attachPlans(binding, [s]);
  assert.equal(c.decision.setup, 'trap');
  assert.equal(c.decision.fresh, false);
  binding.inventory[0].qty = 16;
  assert.throws(() => attachPlans(binding, [s]));
});
test('direction changes delivery and keeps five frames, sides and complete integer runners', () => {
  for (const tf of ['1m', '3m', '5m', '15m', '30m'])
    for (const side of ['short', 'long']) {
      for (const [direction, probe] of [
        ['aligned', 'arrival'],
        ['opposed', 'pullback'],
        ['neutral', 'improve'],
        ['unknown', undefined],
      ]) {
        const p = planFor({ ...cell, tf, side, context: { direction } }, 'five25');
        assert.equal(p.probe, probe);
        assert.deepEqual(p.legs, [4, 4, 9]);
      }
    }
  assert.equal(planFor({ ...cell, partialEligible: false }, 'five25').legs, null);
});
test('STRAT repeat and reverse compete only before native entry, no cooldown or opposite-side veto', () => {
  assert.equal(plan({ retry: true }).probe, 'reclaim');
  assert.equal(plan({ reverse: true }).probe, 'reclaim');
  assert.equal(plan({ retry: true, fresh: true }).probe, 'support');
  assert.equal(
    planFor({ ...cell, tf: '3m', decision: { ...cell.decision, retry: true } }, 'strat1').probe,
    undefined,
  );
  assert.equal(plan({ retry: true }, 'direction').probe, 'arrival');
  assert.equal(new Set(fiveRules).size, 8);
});
test('crowding on own direction increases the first clip without changing the original quantity', () => {
  assert.deepEqual(plan({ opposite: 1000 }).legs, [4, 4, 9]);
  assert.deepEqual(plan({ same: 400, opposite: 100 }).legs, [8, 4, 5]);
  assert.deepEqual(plan({ frame: 2 }, 'capital').legs, [8, 4, 5]);
  assert.equal(plan({}, 'capital').legs, null);
});
test('profit giveback requires a positive net, a separate peak and two falling observations', () => {
  function trigger(values, key = 'five25') {
    const s = {};
    return values
      .map((netR, i) => protect(s, plan({}, key), { netR, qty: 17, stop: 1490, exchange: base + i * 1000 }))
      .at(-1);
  }
  assert.equal(trigger([0.25, 0.18, 0.1]), true);
  assert.equal(trigger([0.25, 0.1]), false);
  assert.equal(trigger([0.25, 0.18, 0.1], 'five50'), false);
  assert.equal(trigger([0.5, 0.3, 0.2], 'five50'), true);
  assert.equal(trigger([0.5, 0.25, -0.001]), false);
  assert.equal(trigger([0.5, 0.25, 0.28, 0.18]), false);
});
test('repeated books, stop changes, gaps and changed quantity cannot confirm a stale retreat', () => {
  for (const edit of [{ exchange: base + 1 }, { stop: 1491 }, { qty: 9 }, { exchange: base + 4000 }]) {
    const s = {};
    const sample = (i, netR, changes = {}) =>
      protect(s, plan(), { exchange: base + i, qty: 17, netR, stop: 1490, ...changes });
    sample(0, 0.5);
    sample(1, 0.3);
    assert.equal(sample(2, 0.1, edit), false);
  }
});
const requestA = {
  scanner: 'x',
  side: 'short',
  tf: '1m',
  exposure: 210,
  frame: 2,
  id: 10,
  margin: 51,
  lev: 5,
};
test('one pool favours less exposed demand without netting, freezing out a side or spending twice', () => {
  const b = { ...requestA, side: 'long', exposure: 100, id: 11 };
  assert.deepEqual(allocate(52, [requestA, b]), [b]);
  assert.deepEqual(allocate(103, [requestA, b]), [b, requestA]);
  assert.deepEqual(allocate(103, [b, b]), [b]);
  assert.deepEqual(allocate(50, [b]), []);
  assert.throws(() => allocate(100, [{ ...b, lev: 55 }]));
});
const sig = {
  symbol: 'ETHUSD',
  id: 55,
  at: base,
  side: 'long',
  scanner_id: ETH_STRAT,
  tf: '1m',
  action: 'rejected:margin funds only 12%',
};
const quote = {
  at: base + 30,
  signal_id: 55,
  ask: 1500,
  bid: 1499.95,
  stop: 1490,
  tick: 0.05,
  exchange_at: base,
  quote_at: base,
};
test('margin demand is indicative only and rejects stale, crossed, duplicate and invalid orders', () => {
  assert.equal(request(sig, quote, []).margin, 51);
  assert.equal(
    request(
      { ...sig, action: 'rejected:risk or available margin cannot fund the $50 scanner minimum' },
      quote,
      [],
    ).margin,
    51,
  );
  assert.equal(
    request({ ...sig, action: 'rejected:scanner entry did not publish a stop' }, quote, []),
    undefined,
  );
  assert.equal(request(sig, quote, [{ ...order, left: 17 }]), undefined);
  for (const edit of [{ exchange_at: base - 1100 }, { ask: 1480 }, { quote_at: base + 50 }, { stop: 1501 }]) {
    assert.equal(request(sig, { ...quote, ...edit }, []), undefined);
  }
  assert.equal(request({ ...sig, action: 'opened' }, quote, []), undefined);
});
test('released dollars expire on the first real reduction, with no double credit for overlapping requests', () => {
  const c = { qty: 17, margin: 51, side: 'long', entryAt: base - 500, exitAt: base + 80, actual: -1 };
  const r = {
    value: 0.1,
    terminal: base + 80,
    takes: [{ at: base - 100, qty: 9 }],
    exits: [{ at: base + 70 }, { at: base + 80 }],
  };
  assert.equal(released(c, r)[0].expires, base + 70);
  const inputs = {
    inventory: [],
    signals: [sig, { ...sig, id: 56 }],
    decisions: [quote, { ...quote, signal_id: 56, at: base + 50 }],
  };
  const cells = [1, 2].map((id) => ({ ...c, id, results: { five25: { base: r, stress: r } } }));
  assert.equal(capacity(inputs, cells, 'five25', 'base').picks.length, 1);
  inputs.decisions[0].at = base + 71;
  inputs.decisions[1].at = base + 72;
  assert.equal(capacity(inputs, cells, 'five25', 'base').picks.length, 0);
});
test('cash is conserved after a fee-bearing partial, funding and a smaller stop', () => {
  const item = {
    cfg: { feeRatePct: 0.05, makerFeeRatePct: 0.02, feeTaxPct: 0, latencyMs: 1000 },
    market: new Map([
      [
        22,
        {
          book: {
            bids: [{ price: 99, size: 5 }],
            asks: [{ price: 100, size: 6 }],
            consumedQty: 0,
            exchangeAt: base + 5400,
            receivedAt: base + 5450,
          },
        },
      ],
    ]),
    p: {
      symbol: 'ETHUSD',
      side: 'long',
      entryPrice: 100,
      entryAt: base,
      openedAt: base,
      exitAt: base + 5500,
      contractValue: 1,
      qty: 4,
      tp: [101],
      fills: [
        { reason: 'entry' },
        { reason: 'funding', qty: 0, at: base + 3000, pnl: 0.4 },
        { orderId: 22, qty: 4, reason: 'sl', at: base + 5500, price: 99 },
      ],
    },
  };
  const testRun = {
    takes: [
      {
        qty: 2,
        exchange: base + 1600,
        at: base + 1700,
        price: 101,
        reason: 'tp1',
        print: 102,
        available: 5,
        usedBefore: 1,
        fee: 0.0404,
      },
    ],
    exits: [{ order: 22, qty: 2, reason: 'sl', at: base + 5500, fee: 0.099, price: 99 }],
    fees: 0.3394,
    value: 0.2 - 0.3394,
    terminal: base + 5500,
  };
  cashCheck(item, testRun, 'base');
  for (const edit of [{ fees: 0 }, { value: 0 }, { takes: [] }, { terminal: base + 1 }])
    assert.throws(() => cashCheck(item, { ...testRun, ...edit }, 'base'));
  assert.throws(() => cashCheck(item, testRun, 'stress'));
  item.market.get(22).book.consumedQty = 4;
  assert.throws(() => cashCheck(item, testRun, 'base'), /Residual depth mismatch/);
});
test('no historical ranking can self-approve or pass as a live fill', () => {
  assert.equal(screen([], 'five25').reviewReady, false);
  assert.throws(() => verifiedFills({ live: false }, 0));
});
