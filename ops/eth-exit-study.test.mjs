import test from 'node:test';
import assert from 'node:assert/strict';
import { feeFor, fillExit } from '../server/src/paper/logic.ts';
import { net, near, verifyEntry, fresh, loadControls } from './eth-exit-controls.mjs';
import { settleOriginal } from './eth-momentum.mjs';
import { tradePolicyIdFor } from '../server/src/paper/tradePolicy.ts';
import { sourceHash } from '../server/src/paper/fingerprint.ts';
import {
  allocate,
  feeFloor,
  projected,
  requestFloor,
  crossed,
  planFor,
  replayPartial,
  settle,
  reserveDepth,
} from './eth-exit-study.mjs';
import { measure, summarize, rules } from './eth-exit-report.mjs';

const T = 1797535623585;
const cfg = {
  latencyMs: 1500,
  quoteMaxAgeMs: 10000,
  feeRatePct: 0.05,
  makerFeeRatePct: 0.02,
  feeTaxPct: 18,
  scalperOffer: { enabled: true, joinedAt: T, majors: ['ETHUSD'], majorsMinutes: 30, othersMinutes: 15 },
};
function pos(side = 'long') {
  const qty = 17,
    contractValue = 0.01,
    entryPrice = 1487.6,
    fee = feeFor(entryPrice, qty, contractValue, cfg);
  return {
    id: 10,
    side,
    entryAt: T,
    openedAt: T,
    symbol: 'ETHUSD',
    entryPrice,
    qty,
    qtyOpen: qty,
    contractValue,
    sl: side === 'long' ? 1480 : 1492,
    liqPrice: null,
    fees: fee,
    realizedPnl: 0,
    status: 'open',
    legs: [0, 0, qty],
    tp: side === 'long' ? [1490, 1492, 1494] : [1485, 1483, 1481],
    fills: [{ reason: 'entry', at: T, qty, price: entryPrice, fee, orderId: 1 }],
  };
}
function book(at) {
  return {
    receivedAt: at,
    exchangeAt: at,
    consumedQty: 0,
    bids: [
      { price: 1487.5, size: 17 },
      { price: 1487, size: 10 },
    ],
    asks: [
      { price: 1487.75, size: 17 },
      { price: 1488, size: 10 },
    ],
  };
}
test('starts from the worse of the saved depth and quote and fails on changed evidence', () => {
  const p = pos('short'),
    d = { ...book(T), requestedQty: 17, vwap: 1487.6, side: 'short' };
  d.bids[0].price = d.vwap;
  const e = {
    at: T,
    book: 0,
    role: 'taker',
    source: 'depth',
    order_id: 1,
    position_id: p.id,
    price: p.entryPrice,
    qty: p.qty,
    depth: JSON.stringify(d),
  };
  const q = { entry_at: T, bid: 1487.65, ask: 1487.7, quote_at: T, quote_exchange_at: T };
  assert.equal(verifyEntry(p, cfg, e, q).vwap, p.entryPrice);
  for (const bad of [
    { ...e, price: p.entryPrice + 1 },
    { ...e, qty: 9 },
    { ...e, source: 'maker' },
    { ...e, depth: JSON.stringify({ ...d, vwap: 1487 }) },
  ])
    assert.throws(() => verifyEntry(p, cfg, bad, q));
  assert.throws(() => verifyEntry(p, cfg, e, { ...q, quote_exchange_at: T + 1 }));
});
test('fee floor rounds toward profit on both sides before and after waiver expiry', () => {
  for (const side of ['long', 'short']) {
    const p = pos(side),
      expiry = T + 1800000,
      dir = side === 'long' ? 1 : -1;
    for (const at of [expiry, expiry + 1]) {
      const level = feeFloor(p, cfg, at);
      assert(projected(p, level, at, cfg) >= -1e-10);
      assert(projected(p, level - dir * 0.05, at, cfg) < 0);
    }
    assert((feeFloor(p, cfg, expiry + 1) - feeFloor(p, cfg, expiry)) * dir > 0);
  }
});
test('fee floor recognizes paid entry, partial proceeds, funding and unverified waiver', () => {
  const p = pos();
  fillExit(p, p.tp[0], 5, 'tp1', T + 1, cfg, false);
  p.realizedPnl -= 0.08;
  const fullFees = { ...cfg, scalperOffer: { ...cfg.scalperOffer, joinedAt: undefined } };
  const floor = feeFloor(p, fullFees, T + 2);
  assert(floor > feeFloor(p, cfg, T + 2));
  fillExit(p, floor, p.qtyOpen, 'be', T + 2, fullFees, 'depth');
  assert(net(p) >= 0 && net(p) < 0.05 * 12 * 0.01);
});
test('stop acknowledgement is causal and never replaces a tighter active stop', () => {
  const p = pos('short'),
    b = {};
  requestFloor(b, p, cfg, T + 100, 1485);
  assert(near(b.pending.stop, 1486.7));
  assert(!crossed(b, p, T + 1599, 1487));
  assert(crossed(b, p, T + 1600, 1487));
  p.sl = 1486;
  assert(!crossed(b, p, T + 1601, 1487));
  assert(!crossed(b, p, T + 1601, 1495));
});
test('through price, direction, quantity, queue stress and receipt clocks constrain target fills', () => {
  const p = pos(),
    plan = planFor(p, 'thirds'),
    t = { timeMs: T + 5000, price: 1490.05, qty: 10, aggressor: 'buy' };
  for (const patch of [{ price: 1490 }, { aggressor: 'sell' }, { timeMs: T - 1 }, { timeMs: T + 5001 }]) {
    assert.equal(allocate(p, plan, { ...t, ...patch }, T + 5000, 10), 0);
  }
  assert.equal(allocate(p, plan, t, T + 5000, 10, true), 0);
  assert.equal(allocate(p, plan, t, T + 5000, 3), 3);
  assert.equal(allocate(p, plan, { ...t, price: 1494 }, T + 5000, 5), 5);
  assert.deepEqual(plan.remaining, [0, 2]);
  assert.equal(
    plan.fills.reduce((s, f) => s + f.qty, 0),
    8,
  );
});
test('partial changes only the runner and leaves a final leg, missing ladders abstain', () => {
  const p = pos();
  assert.deepEqual(planFor(p, 'thirds').remaining, [5, 5]);
  assert.deepEqual(planFor(p, 'halfRunner').remaining, [8, 0]);
  assert.equal(planFor({ ...p, legs: [5, 5, 7] }, 'thirds'), null);
  assert.deepEqual(planFor({ ...p, legs: [5, 5, 7] }, 'halfRunner').remaining, [3, 0]);
  for (const tp of [[], [1490], [1490, 1490, 1494], [1490, 1495, 1494]])
    assert.equal(planFor({ ...p, tp }, 'thirds'), null);
});
test('replays residual quantity at depth, prorates funding and preserves original control', () => {
  const p = pos(),
    f = { reason: 'funding', at: T + 4000, pnl: -0.17, qty: 0, fee: 0 };
  p.fills.push(f);
  p.realizedPnl += f.pnl;
  const end = fillExit(p, 1487.5, 17, 'sl', T + 6000, cfg, 'depth');
  end.orderId = 5;
  const item = { p, cfg, market: new Map([[5, { book: book(T + 6000) }]]) };
  assert(near(replayPartial(item, { fills: [] }), net(p)));
  const alt = replayPartial(item, { fills: [{ price: 1490, qty: 5, at: T + 2000, reason: 'tp1' }] });
  assert(near(alt, (1490 - 1487.6) * 0.05 + (1487.5 - 1487.6) * 0.12 - 0.12 - p.fees));
  assert.equal(p.fills.length, 3);
});
test('delayed BE uses both clocks and shared depth, allowing a negative cash outcome', () => {
  const x = pos('short'),
    s = { x, item: { p: x, cfg } },
    b = { key: 'be25', trigger: T, position: x },
    usage = new Map();
  const at = T + 1500;
  for (const k of ['receivedAt', 'exchangeAt']) settle(b, s, { ...book(at), [k]: at - 1 }, at, usage, false);
  assert(!b.base);
  settle(b, s, book(at), at, usage, false);
  assert(b.base.net < 0);
  const competing = { ...b, base: null };
  settle(competing, s, book(at), at, usage, false);
  assert.match(competing.error, /Insufficient/);
  settle(b, s, book(at), at, usage, true);
  assert(!b.stress);
  settle(b, s, book(at + 3000), at + 3000, usage, true);
  assert(b.stress.price > b.base.price && b.stress.net < b.base.net);
});
const cell = {
  scanner: 's',
  tf: '1m',
  source: 'abc',
  policy: 'frozen',
  model: 'legacy',
  verified: true,
  reason: 'sl',
  entryAt: T,
  exitAt: T + 5000,
  risk: 1,
  actual: -1,
  id: 1,
  results: {
    thirds: { trigger: T + 100, candidate: 0.2, stress: -0.2 },
    be25: { trigger: T + 200, candidate: -0.01, stress: -0.2 },
  },
};
test('an actual buy reserves the same ask book as a hypothetical short exit', () => {
  const at = T + 1500,
    x = pos('short'),
    s = { x, item: { p: x, cfg } },
    b = { key: 'be25', trigger: T, position: x };
  const data = {
    entry_fill_evidence: [{ qty: 17, depth: JSON.stringify({ ...book(at), side: 'long' }) }],
    paper_exit_intents: [],
    paper_exit_reports: [],
  };
  settle(b, s, book(at), at, reserveDepth(data), false);
  assert.match(b.error, /Insufficient/);
});
test('a later book cannot rescue a missed execution window or an unknown funding adjustment', () => {
  const x = pos('short'),
    s = { x, item: { p: x, cfg } },
    b = { key: 'be50', trigger: T, position: x };
  settle(b, s, book(T + 5000), T + 5000, new Map(), false);
  assert.match(b.error, /No fresh/);
  delete b.error;
  x.fills.push({ reason: 'funding', at: T + 500 });
  settle(b, s, book(T + 1500), T + 1500, new Map(), false);
  assert.match(b.error, /Funding/);
});
test('a residual stop is not an avoided stop, and eliminating the SL label does not guarantee green', () => {
  const x = measure([cell], 'thirds');
  assert.equal(x.stopsReduced, 1);
  assert.equal(x.stopsAvoided, 0);
  assert.equal(x.stoppedToGreen, 1);
  const b = measure([cell], 'be25');
  assert.equal(b.stopsAvoided, 1);
  assert.equal(b.stoppedToGreen, 0);
  assert.equal(b.earlyRed, 1);
});
test('separate source, policy and timeframe, display assigned empty cells, exclude manual and open trades', () => {
  const rows = summarize(
    [
      ['s', '1m'],
      ['s', '5m'],
    ],
    [
      cell,
      { ...cell, id: 2, source: 'b' },
      { ...cell, id: 3, policy: 'p' },
      { ...cell, id: 4, tf: '3m' },
      { ...cell, id: 5, reason: 'manual' },
      { ...cell, id: 6, reason: 'open', actual: null },
    ],
  );
  assert.equal(rows.length, rules.length * 5);
  assert(rows.every((r) => r.controls <= 1 && r.action === 'hold'));
  assert(rows.some((r) => r.tf === '5m' && !r.controls));
  assert(rows.some((r) => r.open === 1 && r.manual === 1 && r.automatic === 1));
});
test('gaps and early depth stay visible, cut and lost winners reconcile', () => {
  const m = measure(
    [
      cell,
      { ...cell, id: 2, actual: 1, reason: 'tp3' },
      { ...cell, id: 3, results: {} },
      { ...cell, id: 4, exitClock: 'early' },
    ],
    'be25',
    true,
  );
  assert.equal(m.coverage, 0.5);
  assert.equal(m.winnersCut, 1);
  assert.equal(m.winnersLost, 1);
  assert.equal(Object.keys(m.exclusions).length, 2);
});
test('even a hypothetical uniformly positive history cannot release an offline strategy', () => {
  const m = measure(
    Array.from({ length: 80 }, (_, id) => ({
      ...cell,
      id,
      entryAt: T + id * 86400000,
      exitAt: T + id * 86400000 + 5000,
      results: { be25: { trigger: T + id * 86400000 + 2000, candidate: 2, stress: 1 } },
    })),
    'be25',
  );
  assert.equal(m.action, 'hold');
  assert(m.blockers.some((x) => x.includes('continuity')));
});

test('a late funding receipt survives control validation and downstream settlement exactly once', () => {
  const p = pos(),
    exitAt = T + 6000;
  const policy = {
    scannerId: 's',
    symbol: p.symbol,
    tf: '1m',
    sourceHash: sourceHash('test'),
    paper: { ...cfg, ethScannerPaper: { executionModel: 'coordinated-depth-v1' } },
  };
  policy.id = tradePolicyIdFor(policy);
  const exit = fillExit(p, 1487.5, p.qty, 'sl', exitAt, cfg, 'depth');
  exit.orderId = 2;
  const funding = {
    reason: 'funding',
    at: exitAt - 2614,
    orderId: 3,
    qty: 0,
    price: 1487.5,
    pnl: -0.17,
    fee: 0,
  };
  p.fills.push(funding);
  p.realizedPnl += funding.pnl;
  const entry = {
    ...book(T),
    readyAt: T,
    requestedAt: T,
    requestedQty: p.qty,
    vwap: p.entryPrice,
    side: p.side,
  };
  entry.asks[0].price = p.entryPrice;
  const row = {
    id: p.id,
    bt: 0,
    evidence_scope: 'account',
    scanner_id: policy.scannerId,
    tf: policy.tf,
    symbol: p.symbol,
    side: p.side,
    status: p.status,
    signal_id: 1,
    policy_id: policy.id,
    entry_at: T,
    entry_price: p.entryPrice,
    sl_original: p.sl,
    qty: p.qty,
    qty_open: p.qtyOpen,
    contract_value: p.contractValue,
    risk_amount: 2,
    exit_at: exitAt,
    exit_reason: exit.reason,
    realized_pnl: p.realizedPnl,
    fees: p.fees,
    fills: JSON.stringify({ fills: p.fills }),
  };
  const data = {
    positions: [row],
    signals: [{ ...row, id: 1, position_id: p.id, at: T, kind: 'entry', action: 'opened' }],
    orders: p.fills.map((f) => ({ ...f, id: f.orderId, position_id: p.id, bt: 0, price_source: 'depth' })),
    trade_policies: [{ id: policy.id, source_hash: policy.sourceHash, snapshot: JSON.stringify(policy) }],
    scanner_source_versions: [{ hash: policy.sourceHash, source: 'test' }],
    entry_fill_evidence: [
      {
        position_id: p.id,
        order_id: 1,
        book: 0,
        role: 'taker',
        source: 'depth',
        at: T,
        price: p.entryPrice,
        qty: p.qty,
        depth: JSON.stringify(entry),
      },
    ],
    entry_execution: [
      { position_id: p.id, entry_at: T, bid: 1487.5, ask: p.entryPrice, quote_at: T, quote_exchange_at: T },
    ],
    paper_execution_positions: [{ position_id: p.id, market_qty: p.qty }],
    paper_exit_intents: [
      {
        id: 1,
        position_id: p.id,
        book: 0,
        status: 'filled',
        reason: exit.reason,
        symbol: p.symbol,
        side: p.side,
        trigger_at: exitAt - cfg.latencyMs,
        ready_at: exitAt,
      },
    ],
    paper_exit_reports: [
      {
        intent_id: 1,
        at: exitAt,
        qty: p.qty,
        market_qty: p.qty,
        price: exit.price,
        depth: JSON.stringify({ ...book(exitAt), readyAt: exitAt }),
      },
    ],
    paper_target_volume: [],
    paper_target_allocations: [],
    evidence_flags: [],
    execution_accounting: [],
    paper_stop_amendments: [],
  };
  const [item] = loadControls(data);
  assert(item.cell.verified, item.cell.error);
  assert.deepEqual(
    item.p.fills.map((f) => f.reason),
    ['entry', 'funding', 'sl'],
  );
  assert.deepEqual(
    JSON.parse(row.fills).fills.map((f) => f.reason),
    ['entry', 'sl', 'funding'],
  );
  assert(near(settleOriginal({ x: fresh(item.p), events: [] }, item), net(p)));
  assert(near(replayPartial(item, { fills: [] }), net(p)));
});
