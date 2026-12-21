import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IntrabarFlowSnapshot } from '../orderflow/intrabar.ts';
import { closeJournal } from './ethCloseJournal.ts';
import { IndicatorTape, exitSignal } from './ethIndicators.ts';
import { compareHistory, features, loadMemory, loadWarmup, memoryFormat } from './ethIndicatorHistory.ts';
import { confirmed, evaluate, flowAtDecision, pressure, released } from './ethAgentPolicy.ts';

const start = 1800000000000,
  now = start + 700;
function event(tf: string, i: number, close = 100) {
  const time = start - (40 - i) * parseInt(tf) * 60000;
  return {
    tf,
    symbol: 'ETHUSD',
    bar: { time, open: close, high: close + 1, low: close - 1, close, volume: 50 },
    receivedAt: time + parseInt(tf) * 60000 + 100,
    historical: false,
  };
}
function flat() {
  const tape = new IndicatorTape();
  for (const tf of ['1m', '5m', '3m', '15m', '30m'])
    for (let i = 0; i < 40; i++) assert(tape.push(event(tf, i)));
  return tape;
}
const subject = { tf: '1m', side: 'long' as const, scanner: 'reader', source: 'src', policy: 'test' };
const book = {
  at: start,
  exchange: start - 70,
  received: start - 20,
  seq: 5,
  bid: 99,
  ask: 99.1,
  bidQty: 100,
  askQty: 500,
  flow: null,
  lastTrade: null,
  prints: 0,
  bidDrop: 0.1,
  askDrop: 0.2,
};
const f = {
  at: now,
  lastTradeAt: now - 90,
  windows: { s15: { trades: 5, imbalance: -0.7 } },
  covered: true,
} as IntrabarFlowSnapshot;
test('indicator windows require two complete, consecutive, previously observed frames with valid OHLCV', () => {
  const t = flat();
  assert.equal(t.setup('1m', 'long', start + 100), null);
  for (const [key, other] of [
    ['1m', '5m'],
    ['3m', '15m'],
    ['5m', '15m'],
    ['15m', '30m'],
    ['30m', '15m'],
  ]) {
    const v = t.setup(key, 'long', now)!;
    assert.equal(v.context.tf, other);
    assert.equal(v.signal.vwap, 100);
    assert.equal(v.signal.rsi, 50);
    assert.equal(v.signal.relativeVolume, 1);
    assert.equal(v.signal.ema8, 100);
    assert.equal(v.signal.ema21, 100);
    assert.equal(v.setup, 'wait');
  }
  assert.equal(t.setup('1m', 'long', start + 60000), null);
  const x = event('1m', 40);
  assert(!t.push({ ...x, historical: true }));
  assert(!t.push({ ...x, receivedAt: start }));
  assert(!t.push({ ...x, symbol: 'BTCUSD' }));
  assert(!t.push({ ...x, bar: { ...x.bar, high: 0 } }));
  assert(!t.push({ ...x, bar: { ...x.bar, volume: NaN } }));
  assert(!t.push(event('1m', 39, 999)));
  assert.equal(t.frame('1m', now)?.close, 100);
  assert(t.push(event('1m', 41)));
  assert.equal(t.frame('1m', start + 120500), undefined);
});
test('warmup is labelled, requires a fresh native last close and cannot use later candles', () => {
  const t = new IndicatorTape();
  for (const tf of ['1m', '5m']) {
    const x = event(tf, 39);
    assert(t.push(x, () => Array.from({ length: 41 }, (_, i) => event(tf, i, i >= 39 ? 999 : 100).bar)));
    x.bar.close = 999;
  }
  const a = t.setup('1m', 'short', now)!;
  assert.equal(a.signal.ema8, 100);
  assert(a.context.seeded);
  assert.equal(t.setup('1m', 'short', start + 60000), null);
});
test('technical trend and volume rejection cues are direction symmetric', () => {
  for (const dir of [1, -1]) {
    const side = dir === 1 ? 'long' : 'short';
    for (const reversal of [true, false]) {
      const t = new IndicatorTape();
      for (const tf of ['1m', '5m'])
        for (let i = 0; i < 40; i++) {
          const drift = tf === '5m' ? i / 10 : reversal ? -i / 10 : i / 10 + (i % 2 === 0 ? 0.55 : -0.55);
          const e = event(tf, i, 100 + dir * drift);
          if (tf === '1m' && i === 39) {
            const prior = 100 + dir * (reversal ? -3.8 : 4.35);
            e.bar.open = prior;
            e.bar.close = prior + dir * 0.5;
            e.bar.low = Math.min(prior - dir, e.bar.close);
            e.bar.high = Math.max(prior - dir, e.bar.close);
            e.bar.volume = 100;
          }
          t.push(e);
        }
      assert.equal(t.setup('1m', side, now)?.setup, reversal ? 'reversal' : 'continuation');
      assert.equal(t.setup('1m', side === 'long' ? 'short' : 'long', now)?.setup, 'wait');
    }
  }
});
test('comparison excludes open outcomes, duplicate five-minute groups, other frames and old examples', () => {
  const view = flat().setup('1m', 'long', now)!;
  const rows = Array.from({ length: 24 }, (_, i) => ({
    tf: '1m',
    at: start - (i + 1) * 3600000,
    closed: start - (i + 1) * 3600000 + 1000,
    values: features(view, 'long'),
    r: -0.4,
  }));
  const prior = rows.slice(1),
    one = rows[0];
  const bad = [
    { ...one, closed: now },
    { ...one, tf: '15m' },
    { ...one, at: now - 8 * 86400000 },
    { ...one, at: start + 1, closed: now - 1 },
  ];
  assert.equal(compareHistory(view, 'long', now, [...prior, ...prior, ...bad])?.history, undefined);
  const indicators = compareHistory(view, 'long', now, [...rows, ...bad])!;
  assert.equal(indicators.history?.count, 24);
  assert.equal(indicators.history?.wins, 0);
  assert.equal(indicators.history?.weak, true);
  assert(indicators.history!.through < now);
  const r = evaluate(subject, [], now, undefined, 0, { indicators });
  assert(r.weakHistory && r.wait);
  assert(
    !evaluate(subject, [], now, undefined, 0, { indicators: { ...indicators, setup: 'continuation' } })
      .weakHistory,
  );
  assert(!released(subject, 'entry') && !released(subject, 'exit'));
});
test('entry flow refresh can use a newer print while preserving the original depth clock and expiry', () => {
  const m = flowAtDecision(now, book, f)!;
  assert.equal(m.exchange, book.exchange);
  assert.equal(m.at, book.at);
  assert(pressure('long', m, now)?.adverse);
  assert(!pressure('long', m, now + 400));
  assert(!flowAtDecision(now + 400, book, { ...f, at: now + 400 }));
  for (const delta of [{ covered: false }, { lastTradeAt: now + 1 }, { lastTradeAt: now - 2001 }]) {
    assert(!pressure('long', flowAtDecision(now, book, { ...f, ...delta }), now));
  }
});
test('profit protection requires post-entry momentum decay and two fresh profitable books, never a loss exit', () => {
  const minute = { ...flat().frame('1m', now)!, rsi: 45, previousRsi: 50, close: 99 };
  const at = start - 90000;
  const m = flowAtDecision(now, book, f)!;
  const a = evaluate(subject, [], now, m, at, { minute, entryPrice: 98 });
  assert(a.exit && a.exitReason === 'protect');
  assert(!evaluate(subject, [], now, m, at, { minute, entryPrice: 101 }).exit);
  assert(!evaluate(subject, [], now, m, at, { minute: { ...minute, receivedAt: now }, entryPrice: 98 }).exit);
  assert(!exitSignal('long', start - 55000, 98, minute, 99, true, true));
  const b = evaluate(
    subject,
    [],
    now + 1000,
    { ...m, seq: 6, at: now + 1000, exchange: now + 800, received: now + 900, lastTrade: now + 800 },
    at,
    { minute, entryPrice: 98 },
  );
  assert(confirmed(a, b));
  assert(!confirmed(a, a));
  assert(!confirmed(a, { ...b, exitReason: 'failure' }));
  assert.equal(
    exitSignal('short', at, 103, { ...minute, rsi: 59, previousRsi: 57 }, 102, true, true),
    'protect',
  );
});
test('memory and startup close files are bounded, versioned and cannot import future data', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'eth-technical-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const save = (name: string, obj: unknown) =>
    writeFileSync(join(dir, 'eth-indicator-' + name + '.json'), JSON.stringify(obj));
  const payload = event('1m', 39);
  save('warmup', [
    {
      symbol: 'ETHUSD',
      kind: 'candle_closed',
      source: 'execution-candles',
      receivedAt: payload.receivedAt,
      payload,
    },
  ]);
  assert.equal(loadWarmup(dir, now).length, 1);
  assert.deepEqual(loadWarmup(dir, start), []);
  const row = { tf: '1m', at: start - 2000, closed: start - 1, r: 0.2, values: Array(10).fill(1) };
  const fixture = { version: memoryFormat, through: start, rows: [row] };
  save('history', fixture);
  assert.equal(loadMemory(dir, now).length, 1);
  for (const change of [{ version: 'old' }, { through: now + 1 }, { rows: [{ ...row, closed: start }] }]) {
    save('history', { ...fixture, ...change });
    assert.deepEqual(loadMemory(dir, now), []);
  }
});

test('restart restores only contiguous live closes, including slower frames, without promoting seeds', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'eth-closes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const errors: unknown[] = [];
  const open = (at = now) => closeJournal(dir, at, [], (err) => errors.push(err));
  const first = open();
  for (const tf of ['1m', '3m', '5m', '15m', '30m']) {
    for (let i = 0; i < 40; i++) {
      const o = event(tf, i);
      first.append(o);
      o.bar.close = 101;
      first.append(event(tf, i, 102));
    }
    first.append({ ...event(tf, 40), historical: true });
  }
  await first.flush();
  const fresh = open();
  assert.equal(errors.length, 0);
  assert.equal(fresh.initial.length, 200);
  const tape = new IndicatorTape();
  for (const x of fresh.initial) assert(tape.push(x));
  for (const tf of ['1m', '3m', '5m', '15m', '30m']) {
    assert.deepEqual(tape.frame(tf, now), flat().frame(tf, now));
    assert.equal(tape.frame(tf, now)?.seeded, false);
  }
  assert.equal(open(start).initial.length, 0);
  assert.equal(open(now + 86400000).initial.length, 0);
  fresh.append(event('1m', 41));
  await fresh.flush();
  const resumed = new IndicatorTape();
  for (const x of open(now + 120000).initial) resumed.push(x);
  assert.equal(resumed.frame('1m', now + 120000), undefined);
  writeFileSync(
    join(dir, 'eth-agent-closed-v1.json'),
    '{"version":"execution-candles/closed-v1","rows":[],"digest":"bad"}',
  );
  assert.equal(open().initial.length, 0);
  assert.equal(errors.length, 2);
});
