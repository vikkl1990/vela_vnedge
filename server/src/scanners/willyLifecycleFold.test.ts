import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  foldScriptLifecycle,
  latestScriptSignal,
  scriptSignals,
  type LifecycleEvent,
} from '../../../shared/willyLifecycle.ts';

const BAR = 60_000;
const entry = (bar: number, side: 'long' | 'short', price = 100, extra: Partial<LifecycleEvent> = {}) =>
  ({
    kind: 'entry',
    side,
    price,
    sl: side === 'long' ? price - 1 : price + 1,
    tp: side === 'long' ? [price + 1, price + 2, price + 3] : [price - 1, price - 2, price - 3],
    barTime: bar * BAR,
    ...extra,
  }) satisfies LifecycleEvent;
const exit = (bar: number, exitType: string, extra: Partial<LifecycleEvent> = {}) =>
  ({ kind: 'exit', exitType, barTime: bar * BAR, ...extra }) satisfies LifecycleEvent;

test('a long takes TP1, moves its stop to entry and is stopped at break-even', () => {
  const [t, ...rest] = foldScriptLifecycle([
    entry(1, 'long', 100, { score: 71 }),
    exit(3, 'tp1', { side: 'long', price: 101 }),
    exit(3, 'stop_update', { side: 'long', price: 100, sl: 100 }),
    exit(5, 'be', { side: 'long', price: 100 }),
  ]);
  assert.equal(rest.length, 0);
  assert.deepEqual(t, {
    id: `${BAR}:long`,
    side: 'long',
    entryTime: BAR,
    entryPrice: 100,
    stop: 99,
    targets: [101, 102, 103],
    score: 71,
    events: [
      { type: 'tp1', time: 3 * BAR, price: 101 },
      { type: 'stop_update', time: 3 * BAR, price: 100 },
      { type: 'be', time: 5 * BAR, price: 100 },
    ],
    exit: { type: 'be', time: 5 * BAR, price: 100 },
  });
});

test('a short runs through all three targets; the third closes it', () => {
  const [t] = foldScriptLifecycle([
    entry(2, 'short', 50),
    exit(3, 'tp1', { price: 49 }),
    exit(4, 'tp2', { price: 48 }),
    exit(6, 'tp3', { price: 47 }),
    exit(7, 'sl', { price: 51 }),
  ]);
  assert.equal(t.id, `${2 * BAR}:short`);
  assert.equal(t.stop, 51);
  assert.deepEqual(t.targets, [49, 48, 47]);
  assert.equal(t.score, null);
  assert.deepEqual(
    t.events.map((e) => e.type),
    ['tp1', 'tp2', 'tp3'],
  );
  assert.deepEqual(t.exit, { type: 'tp3', time: 6 * BAR, price: 47 });
});

test('a stop-out closes the trade, with no price when the script reported none', () => {
  const [t] = foldScriptLifecycle([entry(1, 'long'), exit(2, 'sl')]);
  assert.deepEqual(t.exit, { type: 'sl', time: 2 * BAR, price: null });
  assert.deepEqual(t.events, [{ type: 'sl', time: 2 * BAR, price: null }]);
});

test('a flip and the new entry on one bar: the exit is read first whatever the input order', () => {
  const trades = foldScriptLifecycle([
    entry(1, 'long'),
    entry(4, 'short', 98),
    exit(4, 'flip', { side: 'long', price: 98 }),
    exit(6, 'close', { side: 'short', price: 97.5 }),
  ]);
  assert.equal(trades.length, 2);
  assert.deepEqual(trades[0].exit, { type: 'flip', time: 4 * BAR, price: 98 });
  assert.equal(trades[1].side, 'short');
  assert.equal(trades[1].entryTime, 4 * BAR);
  assert.deepEqual(trades[1].exit, { type: 'close', time: 6 * BAR, price: 97.5 });
});

test('events arrive in any order and are folded by bar time, stably within a bar', () => {
  const trades = foldScriptLifecycle([
    exit(5, 'sl', { price: 100 }),
    exit(3, 'tp1', { price: 101 }),
    exit(3, 'stop_update', { price: 100 }),
    entry(1, 'long'),
  ]);
  assert.deepEqual(
    trades[0].events.map((e) => e.type),
    ['tp1', 'stop_update', 'sl'],
  );
});

test('side-less target events apply to the open trade; a contradicting side is ignored', () => {
  const [t] = foldScriptLifecycle([
    entry(1, 'long'),
    exit(2, 'tp1', { price: 101 }),
    exit(3, 'tp2', { side: 'short', price: 102 }),
    exit(3, 'sl', { side: 'short', price: 99 }),
    exit(4, 'tp2', { side: 'long', price: 102 }),
  ]);
  assert.deepEqual(t.events, [
    { type: 'tp1', time: 2 * BAR, price: 101 },
    { type: 'tp2', time: 4 * BAR, price: 102 },
  ]);
  assert.equal(t.exit, null);
});

test('exits with no open trade, context events and unknown exit types change nothing', () => {
  const trades = foldScriptLifecycle([
    exit(1, 'tp1', { price: 5 }),
    exit(1, 'sl', { price: 4 }),
    { kind: 'info', barTime: 2 * BAR },
    { kind: 'context', barTime: 2 * BAR },
    entry(3, 'long'),
    exit(4, 'trail', { price: 100.5 }),
    { kind: 'exit', barTime: 4 * BAR },
    { kind: 'info', side: 'long', exitType: 'sl', price: 99, barTime: 5 * BAR },
  ]);
  assert.equal(trades.length, 1);
  assert.deepEqual(trades[0].events, []);
  assert.equal(trades[0].exit, null);
});

test('an entry needs a side, a price, a stop and exactly three targets', () => {
  const good = entry(9, 'long');
  const trades = foldScriptLifecycle([
    entry(1, 'long', 100, { tp: [101, 102] }),
    entry(2, 'long', 100, { tp: [101, 102, 103, 104] }),
    entry(3, 'long', 100, { sl: undefined }),
    entry(4, 'long', 100, { price: undefined }),
    entry(5, 'long', 100, { side: undefined }),
    entry(6, 'long', 100, { tp: [101, Number.NaN, 103] }),
    entry(7, 'long', 100, { tp: undefined }),
    exit(8, 'sl'),
    good,
  ]);
  assert.equal(trades.length, 1);
  assert.equal(trades[0].entryTime, 9 * BAR);
});

test('a repeated entry on the open side is ignored; an unreported close is never invented', () => {
  const trades = foldScriptLifecycle([
    entry(1, 'long', 100),
    entry(2, 'long', 105),
    entry(4, 'short', 98),
    exit(5, 'sl', { side: 'long', price: 99 }),
    exit(6, 'tp1', { price: 97 }),
  ]);
  assert.equal(trades.length, 2);
  assert.equal(trades[0].entryPrice, 100);
  assert.equal(trades[0].exit, null, 'the long had no reported exit before the short');
  assert.deepEqual(trades[0].events, []);
  assert.equal(trades[1].side, 'short');
  assert.deepEqual(trades[1].events, [{ type: 'tp1', time: 6 * BAR, price: 97 }]);
  assert.equal(trades[1].exit, null, 'still open at the end');
});

test('the same side may re-enter after its reported exit; ids stay unique per entry bar', () => {
  const trades = foldScriptLifecycle([entry(1, 'long'), exit(2, 'sl'), entry(2, 'long'), entry(3, 'long')]);
  assert.deepEqual(
    trades.map((t) => t.id),
    [`${BAR}:long`, `${2 * BAR}:long`],
  );
  assert.equal(trades[1].exit, null);
  assert.deepEqual(foldScriptLifecycle([]), []);
});

test('an entry and its own exit reported on one bar close that trade, not a later one', () => {
  // The reader hands same-bar exits over before entries; the fold must not depend on that order.
  for (const sameBar of [
    [entry(1, 'long'), exit(1, 'sl', { side: 'long', price: 99 })],
    [exit(1, 'sl', { side: 'long', price: 99 }), entry(1, 'long')],
    [exit(1, 'sl', { price: 99 }), entry(1, 'long')],
  ]) {
    const trades = foldScriptLifecycle([
      ...sameBar,
      entry(5, 'long', 110),
      exit(6, 'tp1', { side: 'long', price: 111 }),
    ]);
    assert.deepEqual(
      trades.map((t) => [t.id, t.exit?.type ?? null, t.events.map((e) => e.type)]),
      [
        [`${BAR}:long`, 'sl', ['sl']],
        [`${5 * BAR}:long`, null, ['tp1']],
      ],
    );
  }
});

test('on an opposite entry bar an exit goes to the trade whose side it names', () => {
  const sided = foldScriptLifecycle([
    entry(1, 'long'),
    exit(2, 'stop_update', { side: 'short', price: 100.5 }),
    entry(2, 'short', 100),
    exit(2, 'tp1', { side: 'long', price: 101 }),
  ]);
  assert.deepEqual(sided[0].events, [{ type: 'tp1', time: 2 * BAR, price: 101 }]);
  assert.equal(sided[0].exit, null);
  assert.deepEqual(sided[1].events, [{ type: 'stop_update', time: 2 * BAR, price: 100.5 }]);
  // Without a side, an event on that bar stays with the trade that was open when the bar began.
  const plain = foldScriptLifecycle([
    entry(1, 'long'),
    entry(2, 'short', 100),
    exit(2, 'stop_update', { price: 100 }),
  ]);
  assert.deepEqual(plain[0].events, [{ type: 'stop_update', time: 2 * BAR, price: 100 }]);
  assert.deepEqual(plain[1].events, []);
});

test('a close and a same-side re-entry on one bar: targets stay with the old trade, a side-less second close is dropped', () => {
  const trades = foldScriptLifecycle([
    entry(1, 'long'),
    exit(3, 'tp3', { price: 103 }),
    exit(3, 'tp2', { price: 102 }),
    exit(3, 'sl', { price: 99 }),
    entry(3, 'long', 104),
  ]);
  assert.deepEqual(
    trades[0].events.map((e) => e.type),
    ['tp2', 'tp3'],
  );
  assert.deepEqual(trades[1].events, []);
  assert.equal(trades[1].exit, null);
  const named = foldScriptLifecycle([
    entry(1, 'long'),
    exit(3, 'be', { side: 'long' }),
    entry(3, 'long', 104),
    exit(3, 'sl', { side: 'long', price: 103 }),
  ]);
  assert.deepEqual(
    named.map((t) => t.exit?.type),
    ['be', 'sl'],
  );
});

test('the latest entry reports its trade at the furthest target reached, its exit, or open', () => {
  const outcome = (events: LifecycleEvent[]) =>
    latestScriptSignal(scriptSignals(events), foldScriptLifecycle(events))?.outcome;
  assert.equal(outcome([entry(1, 'long')]), 'open');
  assert.equal(outcome([entry(1, 'long'), exit(2, 'stop_update', { price: 100 })]), 'open');
  assert.equal(outcome([entry(1, 'long'), exit(2, 'tp1', { price: 101 })]), 'tp1');
  assert.equal(outcome([entry(1, 'long'), exit(2, 'tp1'), exit(3, 'stop_update'), exit(4, 'tp2')]), 'tp2');
  assert.equal(outcome([entry(1, 'long'), exit(2, 'tp1'), exit(4, 'be')]), 'be');
  assert.equal(outcome([entry(1, 'long'), exit(2, 'tp1'), exit(3, 'tp2'), exit(4, 'tp3')]), 'tp3');
  // A repeat on the side already open opened no trade, and a configured reading folds none.
  assert.equal(outcome([entry(1, 'long'), exit(2, 'tp1'), entry(3, 'long', 104)]), null);
  assert.equal(latestScriptSignal(scriptSignals([entry(1, 'short')]), null)?.outcome, null);
});
