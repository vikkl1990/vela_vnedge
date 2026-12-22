import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sweeps,
  decideExit,
  reserve,
  bookIndex,
  consume,
  metrics,
  assess,
  follow,
  variants,
  riskCheck,
} from './eth-sweep-capital.mjs';

function tape(tf, side = 'long') {
  const step = parseInt(tf) * 60000;
  return Array.from({ length: 35 }, (_, i) => ({
    kind: 'candle_closed',
    source: 'execution-candles',
    symbol: 'ETHUSD',
    receivedAt: (i + 1) * step + 120,
    payload: {
      tf,
      historical: false,
      bar: {
        time: i * step,
        open: 100,
        high: 101,
        low: 99,
        close: 100,
        ...(i !== 34 ? {} : side === 'long' ? { low: 98, close: 100.5 } : { high: 102, close: 99.5 }),
      },
    },
  }));
}
test('both sweep directions use closed ETH bars received strictly before each decision', () => {
  for (const tf of ['1m', '3m', '5m', '15m', '30m'])
    for (const side of ['long', 'short']) {
      const bars = tape(tf, side),
        at = bars.at(-1).receivedAt,
        obs = sweeps(bars);
      const s = { tf, side, bar_time: bars.at(-1).payload.bar.time };
      assert.equal(obs.read(tf, at), null);
      assert.equal(obs.entry(s, at), 'unknown');
      assert.equal(obs.entry(s, at + 1), 'aligned');
      assert.equal(obs.entry({ ...s, side: side === 'long' ? 'short' : 'long' }, at + 1), 'opposed');
      assert.equal(obs.read(tf, at + parseInt(tf) * 60000), null);
      bars[2].payload.historical = true;
      assert.equal(sweeps(bars).entry(s, at + 1), 'unknown');
    }
});
test('conflicting fast and slow sweeps stay mixed, late inputs cannot fill an earlier gap', () => {
  const slow = tape('15m'),
    fast = tape('3m', 'short');
  const shift = 35 * 12 * 60000;
  for (const x of fast) {
    x.payload.bar.time += shift;
    x.receivedAt += shift;
  }
  const s = { tf: '15m', bar_time: slow.at(-1).payload.bar.time, side: 'long' };
  const at = slow.at(-1).receivedAt + 1;
  assert.equal(sweeps([...fast, ...slow]).entry(s, at), 'mixed');
  fast[0].receivedAt = at + 100;
  assert.equal(sweeps([...fast, ...slow]).entry(s, at), 'aligned');
  slow[5].symbol = 'BTCUSD';
  assert.equal(sweeps([...fast, ...slow]).entry(s, at), 'unknown');
});
const rule = {
  entryAt: 100,
  model: { arm: 0.25, keep: 0.5, releaseAt: 0.75 },
  entryTag: 'none',
  side: 'long',
};
function retreat(rule, values = [0.4, 0.32, 0.16], times = [1000, 2000, 3000]) {
  const state = {},
    dir = rule.side === 'long' ? 1 : -1;
  return values
    .map((value, i) =>
      decideExit(state, rule, {
        at: times[i],
        exchange: times[i],
        dir,
        px: 100 + dir * value,
        mid: 100 + dir * value,
        stop: 100 - dir,
        value,
      }),
    )
    .at(-1);
}
test('protection requires two declines, releases runners, and resets on stale depth', () => {
  assert.equal(retreat(rule), 'winner protection');
  assert.equal(retreat({ ...rule, side: 'short' }), 'winner protection');
  assert.equal(retreat(rule, [0.4, 0.1]), undefined);
  assert.equal(retreat(rule, [0.4, 0.32, 0.15], [1000, 2000, 5400]), undefined);
  assert.equal(retreat(rule, [0.4, 0.32, 0.15], [1000, 1000, 3000]), undefined);
  assert.equal(retreat(rule, [0.8, 0.55, 0.2]), undefined);
  assert.equal(retreat({ ...rule, entryTag: 'aligned' }), undefined);
});
test('opposing sweep only counts after entry and before the decision', () => {
  const sweep = { side: 'short', time: 200, seen: 2999 };
  const r = { ...rule, sweep, model: null };
  assert.equal(retreat(r), 'opposing sweep');
  for (const bad of [{ seen: 3000 }, { time: 99 }, { side: 'long' }])
    assert.equal(retreat({ ...r, sweep: { ...sweep, ...bad } }), undefined);
});
test('a reserve requires recent eligible opposite demand, crowding and one scarce ticket', () => {
  const b = { available: 95, long: 100, short: 200 },
    prior = { side: 'long', at: 95000 },
    ticket = { cash: 51 };
  const check = (book = {}, demand = {}, aligned = false) =>
    reserve({ ...b, ...book }, { side: 'short' }, ticket, ticket, { ...prior, ...demand }, 100000, aligned);
  assert.equal(check(), true);
  assert.equal(check({ short: 199 }), false);
  assert.equal(check({ available: 102 }), false);
  assert.equal(check({ available: 25 }), false);
  assert.equal(check({}, { side: 'short' }), false);
  assert.equal(check({}, { at: 39999 }), false);
  assert.equal(check({}, { at: 100000 }), false);
  assert.equal(check({}, {}, true), false);
});
test('ML RSI stays held and independent slots block only the exact scanner, side and timeframe', () => {
  const s = {
    scanner_id: 'test',
    source: 'alert',
    tf: '1m',
    side: 'long',
    symbol: 'ETHUSD',
  };
  const j = {
    s,
    leverage: 5,
    ticket: {},
    policy: {
      paper: { ethScannerPaper: { independentSides: true } },
      risk: { maxPositionsTotal: 1 },
    },
  };
  const run = (held, job = j) => riskCheck({ snap: { halts: [] } }, job, { held: [held] }, 1000, 100);
  assert.equal(run(s), 'slot');
  for (const diff of [{ side: 'short' }, { tf: '3m' }, { scanner_id: 'other' }])
    assert.equal(run({ ...s, ...diff }), 'position cap');
  for (const diff of [{ scanner_id: 'machine-learning-rsi-1' }, { symbol: 'SOLUSD' }, { source: 'replay' }])
    assert.equal(run(s, { ...j, s: { ...s, ...diff } }), 'source or bounds');
});
test('two copies of a snapshot share consumption but keep each side independent', () => {
  const event = {
    kind: 'book',
    bidUsed: 2,
    askUsed: 1,
    book: {
      exchangeAt: 1,
      bids: [{ price: 1, size: 10 }],
      asks: [{ price: 2, size: 10 }],
    },
  };
  const other = structuredClone(event),
    later = structuredClone(event);
  later.book.exchangeAt++;
  const index = bookIndex([event, other, later]);
  consume(index, event, 'long', 3);
  consume(index, other, 'short', 4);
  assert.deepEqual(
    [event, other, later].map((x) => [x.bidUsed, x.askUsed]),
    [
      [5, 5],
      [5, 5],
      [2, 1],
    ],
  );
  assert.throws(() => consume(index, event, 'long', -1));
});
test('follow receipts across boundaries, without restoring displaced or protected positions', () => {
  const p = {
    id: 17,
    receipts: [
      { reason: 'entry', qty: 4, fee: 0.25, pnl: 0 },
      { reason: 'tp3', qty: 4, fee: 0.25, pnl: 5 },
    ],
  };
  const open = { ...p, receipts: p.receipts.slice(0, 1) };
  assert.equal(follow({ position: open }, p).result, 4.5);
  assert.equal(follow({ position: open }, open).result, null);
  assert.equal(follow({ position: null, decision: 'displaced slot', result: null }, p).result, null);
  const r = follow({ position: p, trigger: 'winner protection', result: -0.1 }, p);
  assert.equal(r.actual, 4.5);
  const m = metrics([r, { position: open, actual: null, result: null }]);
  assert.deepEqual([m.closed, m.net, m.winnersCut, m.winnersLost, m.open], [1, -0.1, 1, 1, 1]);
  assert.equal(metrics([r], 'exit evidence').net, null);
  assert.equal(metrics([]).wr, null);
});
test('one favorable trigger cannot promote a policy, incomplete paths remove matched proof', () => {
  assert.equal(new Set(variants).size, 8);
  const row = {
    at: 10,
    scanner: 'test',
    tf: '1m',
    side: 'long',
    signal: 1,
    nativeId: 1,
    entryAt: 10,
    exitAt: 20,
    trigger: 'winner protection',
    risk: 1,
    actual: -1,
    result: 0.2,
    scored: true,
    sl: true,
  };
  const group = { variant: 'winner', rows: [row] };
  const [a] = assess(group, group);
  assert.equal(a.matched, 1);
  assert.equal(a.ready, false);
  assert.match(a.blockers, /14 independent/);
  const [b] = assess(group, { ...group, halted: 'exit evidence' });
  assert.equal(b.matched, 0);
  assert.match(b.blockers, /unresolved account/);
});
