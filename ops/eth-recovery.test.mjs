import test from 'node:test';
import { checkRetention } from './eth-depth-check.mjs';
import { crc32 } from '../server/src/execution/depthRecorder.ts';
import assert from 'node:assert/strict';
import { ETH_STRAT } from '../server/src/scanners/ethStrat.ts';
import { metrics } from './eth-runner-report.mjs';
import { closedBar, levelAt, entryCheck, tests, firstBreak, withLevel } from './eth-recovery.mjs';
import { frameMs } from './eth-combined.mjs';

const t = 1800000000000;
function candle(time, values = {}, tf = '1m', receivedAt = time + frameMs(tf) + 1) {
  return {
    kind: 'candle_closed',
    symbol: 'ETHUSD',
    source: 'execution-candles',
    receivedAt,
    payload: {
      tf,
      receivedAt,
      symbol: 'ETHUSD',
      historical: false,
      bar: { time, low: 95, high: 105, open: 98, close: 100, ...values },
    },
  };
}
function signal(side = 'long', event = 'trigger_bull', tf = '1m') {
  return {
    tf,
    scanner_id: ETH_STRAT,
    bar_time: t,
    side,
    price: 100,
    setup: JSON.stringify({ version: '1.9.0', event, origin: t - frameMs(tf) }),
  };
}
test('uses original setup extrema on all five timeframes, not the fill or current high', () => {
  for (const tf of ['1m', '3m', '5m', '15m', '30m']) {
    const n = frameMs(tf),
      d = t + n + 100;
    const tape = [candle(t - n, { high: 102, low: 97 }, tf), candle(t, {}, tf)];
    assert.deepEqual(levelAt(signal('long', 'trigger_bull', tf), tape, d), { kind: 'breakout', level: 102 });
    assert.deepEqual(levelAt(signal('short', 'trigger_bear', tf), tape, d), { kind: 'breakout', level: 97 });
    assert.equal(levelAt(signal('long', 'trigger_bull', tf), [tape[1]], d), null);
  }
});
test('sweep must take out the previous extreme and finish on the right side of the open', () => {
  const d = t + 61000,
    prior = candle(t - 60000, { low: 96, high: 104 });
  assert.deepEqual(levelAt(signal('long', 'trap_long'), [prior, candle(t)], d), { kind: 'sweep', level: 96 });
  assert.equal(levelAt(signal('short', 'trap_short'), [prior, candle(t)], d), null);
  assert.deepEqual(levelAt(signal('short', 'trap_short'), [prior, candle(t, { open: 101 })], d), {
    kind: 'sweep',
    level: 104,
  });
});
test('missing, malformed, backfilled and late candles cannot retroactively approve a decision', () => {
  const d = t + 61000,
    x = candle(t),
    late = candle(t, { high: 200 }, '1m', d);
  assert.equal(closedBar([x, late], '1m', t, d).high, 105);
  assert.equal(closedBar([late], '1m', t, d), null);
  assert.equal(closedBar([x, candle(t, { high: 106 })], '1m', t, d), null);
  assert.equal(closedBar([candle(t, { high: 91 })], '1m', t, d), null);
  x.payload.historical = true;
  assert.equal(closedBar([x], '1m', t, d), null);
});
function check(s, ask = 100.1, bid = 99.9, time = t + 63001) {
  return entryCheck(
    s,
    {
      at: t + 61000,
      stop: s.side === 'long' ? 97 : 103,
      tick: 0.05,
      bid: 99.9,
      ask: 100.1,
      exchange_at: t + 60950,
      quote_at: t + 60980,
    },
    { bid, ask, quote_at: time, quote_exchange_at: time - 1 },
    t + 63000,
    t + 63010,
    [],
  );
}
test('targeted price rule has no effect on shorts or other scanners', () => {
  assert.equal(check(signal()).stratLongChase, true);
  assert.equal(check(signal(), 100).stratLongChase, false);
  assert.equal(check(signal(), 99.95).noImprovement, false);
  assert.equal(check(signal('short', 'trigger_bear')).stratLongChase, false);
  assert.equal(check({ ...signal(), scanner_id: 'other' }).stratLongChase, false);
  assert.equal(check(signal(), 100.1, 99.9, t + 62999).status, 'missing fresh quote pair');
  assert.equal(check(signal(), 100.1, 99.9, t + 63011).status, 'missing fresh quote pair');
});
test('separate quote and setup evidence never let a missing level count as matched', () => {
  const x = { trial: check(signal()), actual: 2, fees: 0.1, risk: 1, reason: 'tp3' };
  const a = metrics([x], 'stratLongCap', false, tests.stratLongCap);
  assert.equal(a.missedBig, 1);
  assert.equal(a.baseNet, 0);
  assert.equal(a.baseWR, null);
  assert.equal(metrics([withLevel(x)], 'breakout', false, tests.breakout).matched, 0);
});
const book = (ms, qty = 2) => ({
  kind: 'book',
  at: t + ms,
  book: {
    receivedAt: t + ms,
    exchangeAt: t + ms,
    bids: [{ price: 99, size: qty }],
    asks: [{ price: 100, size: qty }],
  },
});
test('diagnostic checkpoint must match the raw sequence, time, levels and the next delta', () => {
  const row = (id, seq, kind, checkpoint = false) => ({
    id,
    kind,
    received_at: t + seq,
    symbol: 'ETHUSD',
    payload: JSON.stringify({
      sy: 'ETHUSD',
      action: kind,
      seq,
      cs: crc32('101:4|99:' + seq),
      ts: (t + seq) * 1000,
      a: kind === 'snapshot' ? [['101', '4']] : [],
      b: [['99', String(seq)]],
      diagnosticCheckpoint: checkpoint,
    }),
  });
  const a = row(1, 1, 'snapshot'),
    b = row(2, 2, 'update'),
    c = row(3, 2, 'snapshot', true),
    d = row(4, 3, 'update');
  assert.equal(checkRetention([a, b, c, d]).following, 1);
  for (const rows of [
    [a, b, c],
    [a, b, { ...c, received_at: t + 3 }, d],
    [a, b, c, row(4, 4, 'update')],
    [a, b, c, { ...d, kind: 'gap' }],
    [a, b, c, row(4, 3, 'snapshot')],
  ])
    assert.throws(() => checkRetention(rows));
});
test('first-frame proof remains distinct from later interruptions and never spans a sequence break', () => {
  const x = { entryAt: t, side: 'long', qty: 2 },
    events = [book(1000), book(4000), { kind: 'gap', at: t + 4001 }, book(4002)];
  assert.equal(firstBreak(x, events, t + 4000), null);
  assert.deepEqual(firstBreak(x, events, t + 5000), { kind: 'invalidation', last: t + 4000, at: t + 4001 });
  assert.equal(firstBreak(x, [book(1000), book(4000, 1)], t + 4001).kind, 'silence');
  assert.equal(firstBreak(x, [book(1000), book(4100)], t + 4400).at, t + 4001);
  assert.equal(firstBreak(x, [book(1000), book(4000)], t + 7000), null);
  assert.equal(firstBreak(x, [{ kind: 'trade', at: t + 3000 }], t + 3100).kind, 'silence');
});
