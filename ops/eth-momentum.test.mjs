import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createRun, onPrint, onBook, room, eligible, enabled, settleOriginal } from './eth-momentum.mjs';
import { agreeing, processEvent } from './eth-momentum-study.mjs';
import { launch, observe, priorBreakout, earlyCue } from './eth-tp3-extension.mjs';
import { feeFor, fillExit } from '../server/src/paper/logic.ts';
import { near, net } from './eth-exit-controls.mjs';
import { observations } from './eth-momentum-tape.mjs';
import { gzipSync } from 'node:zlib';

const time = 1797535623585;
const cfg = {
  latencyMs: 1500,
  feeRatePct: 0.05,
  makerFeeRatePct: 0.02,
  feeTaxPct: 18,
  quoteMaxAgeMs: 10000,
  maxLeverage: 50,
  maintenanceMarginPct: 0.25,
  liquidation: true,
  depthUsdPerBp: 0,
  quotedSlippageBps: 0,
  slippageBps: 2,
  ethScannerPaper: { minLeverage: 5, maxLeverage: 50, minMarginUsd: 50, maxMarginUsd: 100 },
  scalperOffer: { enabled: true, joinedAt: time, majors: ['ETHUSD'], majorsMinutes: 30, othersMinutes: 15 },
};
function fixture(side = 'long') {
  const entryPrice = 1500,
    qty = 18,
    contractValue = 0.01,
    dir = side === 'long' ? 1 : -1;
  const fee = feeFor(entryPrice, qty, contractValue, cfg);
  const p = {
    id: 1,
    scannerId: 'a',
    symbol: 'ETHUSD',
    tf: '1m',
    status: 'open',
    side,
    entryAt: time,
    openedAt: time,
    entryPrice,
    qty,
    contractValue,
    slOriginal: 1500 - dir * 10,
    sl: 1500 - dir * 10,
    liqPrice: 1500 - dir * 270,
    marginLeverage: 5,
    maintenanceMarginPct: 0.25,
    fees: fee,
    qtyOpen: qty,
    riskAmount: 2.25,
    realizedPnl: 0,
    legs: [0, 0, 18],
    tp: [1, 2, 3].map((n) => 1500 + dir * n * 10),
    fills: [{ reason: 'entry', price: entryPrice, qty, fee, at: time, pnl: 0 }],
  };
  fillExit(p, p.tp[2], qty, 'tp3', time + 30000, cfg, false);
  return { p, cfg, market: new Map(), cell: { verified: true, actual: net(p) } };
}
const tick = (ms, price, qty = 30, aggressor = 'buy') => ({ price, qty, aggressor, timeMs: time + ms });
function book(at, bid = 1505, ask = 1505.1, size = 90) {
  return {
    kind: 'book',
    at,
    askUsed: 0,
    bidUsed: 0,
    book: {
      seq: 1,
      receivedAt: at - 20,
      exchangeAt: at - 30,
      bids: [{ size, price: bid }],
      asks: [{ size, price: ask }],
    },
    quote: { receivedAt: at - 20, timeMs: at - 30, bookTimeMs: at - 30, bestBid: bid, bestAsk: ask },
  };
}
function prep() {
  const i = fixture(),
    r = createRun(i.p, 'all-reload');
  for (const [ms, px] of [
    [2000, 1511],
    [3000, 1502],
    [4000, 1505.1],
  ])
    onPrint(r, i, tick(ms, px), time + ms + 50, 30, i.p.sl);
  assert(r.wait);
  return { i, r };
}
test('activation counts distinct funded scanners, never previous closes, future entries or opposite positions', () => {
  const a = fixture(),
    b = fixture();
  const history = ['a', 'b', 'b', 'c', 'd', 'e'].map((id, n) => ({
    ...b,
    p: {
      ...b.p,
      scannerId: id,
      entryAt: n === 3 ? time + 1 : time,
      side: n === 4 ? 'short' : 'long',
      exitAt: n === 5 ? time : b.p.exitAt,
    },
  }));
  assert.equal(agreeing(history, a), 2);
  assert(!enabled('agreement', a.p, 2));
  assert(enabled('agreement-reload', a.p, 3));
  assert(enabled('wide', a.p, 1));
  assert(!eligible({ ...a.p, legs: [5, 5, 8] }));
});
test('no touch, wrong aggressor, stale, future or too early print can realize a target', () => {
  const i = fixture(),
    r = createRun(i.p, 'all');
  for (const t of [tick(100, 1511), tick(3000, 1510), tick(3000, 1511, 20, 'sell'), tick(5000, 1511)])
    assert.equal(onPrint(r, i, t, time + 4000, 20, i.p.sl), 0);
  assert.equal(onPrint(r, i, tick(2000, 1511), time + 7700, 30, i.p.sl), 0);
  assert.equal(onPrint(r, i, tick(2000, 1511), time + 2100, 31, i.p.sl), 0);
  assert.deepEqual(r.events, []);
});
test('delayed stressed clips require extra trade-through, mirror shorts and conserve a runner', () => {
  const i = fixture('short'),
    r = createRun(i.p, 'all', true);
  for (const [ms, price, n] of [
    [2500, 1480, 0],
    [5000, 1489.9, 0],
    [6000, 1470, 13],
  ]) {
    assert.equal(onPrint(r, i, tick(ms, price, 30, 'sell'), time + ms + 20, 30, i.p.sl), n);
  }
  assert.equal(r.x.qtyOpen, 5);
  assert.deepEqual(r.remaining, [0, 0]);
  assert(near(settleOriginal(r, i), net(i.p) - 2.2));
});
test('simultaneous ETH targets spend only surplus volume once per variant', () => {
  const active = new Map();
  for (const id of [1, 2]) {
    const item = fixture(),
      run = createRun(item.p, 'all');
    active.set(id, {
      item,
      runs: [run],
      stop: item.p.sl,
      until: item.p.exitAt,
      last: time,
      cursor: 1,
      amend: 0,
    });
    item.stops = [];
  }
  processEvent(
    active,
    { kind: 'trade', at: time + 2200, trade: tick(2000, 1511, 18), reserved: 5 },
    new Map(),
  );
  assert.deepEqual(
    [...active.values()].map((s) => s.runs[0].events[0].qty),
    [9, 4],
  );
});
test('no reload until TP1 has filled and a separate pullback and new break print arrive', () => {
  const i = fixture(),
    r = createRun(i.p, 'all-reload');
  for (const [ms, price, qty] of [
    [2000, 1511, 3],
    [2300, 1501, 3],
    [2500, 1506, 3],
    [2700, 1511, 6],
    [2900, 1505, 8],
    [3000, 1500, 3],
  ]) {
    onPrint(r, i, tick(ms, price, qty), time + ms + 50, qty, i.p.sl);
    assert.equal(r.wait, null);
  }
  onPrint(r, i, tick(3100, 1506), time + 3150, 30, i.p.sl);
  assert.equal(r.wait.ready, time + 4650);
});
test('reload checks all clocks, quote, volume, fees and cap and never reuses an earlier print', () => {
  const { i, r } = prep(),
    at = time + 6000;
  for (const [src, k] of [
    ['quote', 'timeMs'],
    ['quote', 'receivedAt'],
    ['quote', 'bookTimeMs'],
    ['book', 'receivedAt'],
    ['book', 'exchangeAt'],
  ]) {
    const b = book(at);
    b[src][k] = r.wait.ready - 1;
    assert.equal(onBook(r, i, b, 0, i.p.sl), 0);
  }
  assert.equal(onBook(r, i, book(at), 85, i.p.sl), 0);
  const b = book(at);
  b.quote.bestAsk = 1506;
  assert.equal(onBook(r, i, b, 0, i.p.sl), 9);
  assert.equal(r.x.qtyOpen, i.p.qty);
  assert.equal(r.events.at(-1).price, 1506);
  assert(near(r.events.at(-1).fee, feeFor(1506, 9, 0.01, cfg)));
  assert.equal(onPrint(r, i, tick(5999, 1511), at + 10, 30, i.p.sl), 0);
  assert(near(settleOriginal(r, i), net(i.p) + 0.36 - feeFor(1506, 9, 0.01, cfg)));
});
test('refuse an unfinanced reload and a larger stop budget; stop gap cancels pending momentum', () => {
  const { i, r } = prep();
  assert.equal(room(r, i, 1510, i.p.sl), 'Outside reclaim');
  assert.equal(room(r, { ...i, p: { ...i.p, riskAmount: 0.01 } }, 1506, i.p.sl), 'Original stop risk');
  assert.equal(room(r, { ...i, p: { ...i.p, marginLeverage: 1 } }, 1506, i.p.sl), 'Liquidation buffer');
  assert.equal(
    room(r, { ...i, p: { ...i.p, marginLeverage: undefined } }, 1506, i.p.sl),
    'Unverified exposure',
  );
  assert.equal(room(r, { ...i, p: { ...i.p, marginLeverage: 6 } }, 1506, i.p.sl), 'Original margin');
  onPrint(r, i, tick(4500, 1489), time + 4550, 30, i.p.sl);
  assert(!r.wait);
});
test('no action preserves ledger and funding precisely; no active state crosses a depth gap', () => {
  const item = fixture();
  item.p.fills.splice(1, 0, { reason: 'funding', at: time + 10000, pnl: -0.1, fee: 0, qty: 0 });
  item.p.realizedPnl -= 0.1;
  const r = createRun(item.p, 'all');
  assert(near(settleOriginal(r, item), net(item.p)));
  const active = new Map([[1, { item, runs: [r], until: item.p.exitAt, last: time }]]);
  processEvent(active, { kind: 'gap', at: time + 10 }, new Map());
  assert.equal(active.size, 0);
  assert(item.cell.excluded);
});
test('TP3 continuation needs a distinct earlier scanner on the same side and a resting receipt', () => {
  const { p } = fixture();
  const other = { ...p, scannerId: 'b', exitAt: p.exitAt - 5000 };
  assert(priorBreakout([{ p: other }], p));
  for (const change of [
    { scannerId: p.scannerId },
    { side: 'short' },
    { exitAt: p.exitAt },
    { exitAt: p.exitAt - 15001 },
  ]) {
    assert(!priorBreakout([{ p: { ...other, ...change } }], p));
  }
  assert(!launch({ p: { ...p, exitReason: 'sl' }, cfg }, 'tp4', false));
});
test('early confirmation must beat exchange execution including amendment latency and stress', () => {
  const item = fixture(),
    { p } = item;
  item.finalExchange = p.exitAt - 500;
  const peer = { p: { ...p, id: 2, scannerId: 'b', exitAt: p.exitAt - 5000 } };
  const run = () => earlyCue(item, 'lead', [peer], [], 0);
  assert.equal(run().peer, 2);
  peer.p.exitAt++;
  assert.equal(run(), null);
  peer.p.exitAt -= 2;
  p.fills.splice(1, 0, { reason: 'tp3', at: p.exitAt - 5 });
  assert.equal(run(), null);
});
test('directional tape uses distinct earlier prints, requires TP2 approach, mirrors shorts and resets on gap', () => {
  for (const side of ['short', 'long']) {
    const item = fixture(side),
      dir = side === 'long' ? 1 : -1;
    item.finalExchange = item.p.exitAt - 500;
    const events = [18000, 19000, 20000, 21000].map((ms, n) => ({
      at: time + ms + 5,
      trade: tick(ms, 1500 + (n === 3 ? 21 : 19) * dir, 30, dir === 1 ? 'buy' : 'sell'),
    }));
    const run = (gap = 0) => earlyCue(item, 'flow', [], events, gap);
    assert.equal(run().same, 90);
    assert.equal(run(time + 18001), null);
    events[2].trade.timeMs = events[1].trade.timeMs;
    assert.equal(run(), null);
    events[2].trade.timeMs = time + 20000;
    events[3].trade.price = item.p.tp[2];
    assert.equal(run(), null);
  }
});
test('extension accepts successive partial prints without double-counting baseline TP3', () => {
  const i = fixture(),
    r = launch(i, 'burst', false);
  function take(ms, qty, reserved) {
    observe(r, cfg, { kind: 'trade', at: time + ms + 10, trade: tick(ms, 1551, qty), reserved }, new Map());
  }
  take(30500, 20, 0);
  assert.equal(r.x.qtyOpen, 9);
  take(32000, 8, 4);
  assert.equal(r.x.qtyOpen, 5);
  take(32500, 10, 5);
  assert(near(r.out.net, net(i.p) + 1.8));
  assert.equal(r.out.receipts.length, 2);
});
test('extension times out on the later book, never a retroactive exit or stale price', () => {
  const i = fixture(),
    r = launch(i, 'burst', false);
  for (let sec = 31; sec <= 46; sec++) observe(r, cfg, book(time + 1000 * sec, 1530, 1530.1), new Map());
  assert(!r.out);
  observe(r, cfg, book(time + 47000, 1532, 1532.1), new Map());
  assert.equal(r.out.reason, 'time');
  assert(near(r.out.net, net(i.p) + 0.18));
});
test('an incomplete capture cannot silently produce a report', async () => {
  const input = gzipSync(
    JSON.stringify({
      positions: [{ entry_at: time, exit_at: time + 10000 }],
      entry_fill_evidence: [],
      paper_exit_intents: [],
      paper_exit_reports: [],
      paper_target_volume: [],
    }),
  );
  await assert.rejects(async () => {
    for await (const ignored of observations(input, Readable.from([]))) void ignored;
  }, /Missing tape/);
});

import { join, costTick } from './eth-entry-cost.mjs';
function route(side = 'long', stress = false, age = 0) {
  const item = fixture(side);
  const { book: b } = book(time - age, 1499.95, 1500.05);
  const q = { bid: 1499.95, ask: 1500.05, quote_at: time - 10, quote_exchange_at: time - 30 };
  return { item, r: join(item, q, b, stress) };
}
test('passive entry counts only remaining trade-through and prices a partial chase from the later quote', () => {
  const { item, r } = route();
  const take = (ms, price, qty = 12) =>
    costTick(
      item,
      r,
      { kind: 'trade', at: time + ms + 50, trade: tick(ms, price, qty, 'sell'), reserved: 2 },
      new Map(),
    );
  take(20, 1499.95);
  assert.equal(r.left, 18);
  take(500, 1499.9);
  assert.equal(r.left, 8);
  take(2001, 1499.85);
  assert.equal(r.left, 8);
  for (const ms of [1000, 2000, 3000, 3500]) costTick(item, r, book(time + ms, 1500, 1500.1), new Map());
  assert(!r.out);
  costTick(item, r, book(time + 4000, 1500, 1500.1), new Map());
  assert.equal(r.out.passive, 10);
  assert.equal(r.events.length, 2);
  assert(near(r.out.priceSaving, -0.003));
  assert(near(r.out.fees, feeFor(1499.95, 10, 0.01, cfg, true) + feeFor(1500.1, 8, 0.01, cfg, false)));
});
test('two passive shorts share residual size, respect stress and reject old arrival books', () => {
  const a = route('short'),
    b = route('short'),
    s = route('short', true);
  const pool = new Map();
  for (const { item, r } of [a, b, s])
    costTick(item, r, { kind: 'trade', at: time + 750, trade: tick(700, 1500.1, 25), reserved: 2 }, pool);
  assert.equal(a.r.out.passive, 18);
  assert.equal(b.r.left, 13);
  assert.equal(s.r.left, 18);
  assert.equal(route('long', false, 1000).r.error, 'Arrival evidence');
});
test('passive entry benchmark reports misses and unfinanceable chases without crediting hypothetical profits', () => {
  const a = route(),
    b = route();
  costTick(a.item, a.r, { kind: 'gap', at: time + 400 }, new Map());
  assert.equal(a.r.error, 'Interrupted depth');
  assert(!a.r.out);
  for (const ms of [1000, 2000, 3000, 4000]) costTick(b.item, b.r, book(time + ms, 1508, 1509), new Map());
  assert(!b.r.out.inside);
  assert(b.r.out.saving < 0);
});
