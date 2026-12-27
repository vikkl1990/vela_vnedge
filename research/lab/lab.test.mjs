import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HOLDOUT_START,
  MAKER_BPS,
  TAKER_BPS,
  aggregate,
  failures,
  judge,
  market,
  measure,
  resolve,
  result,
  track,
} from './engine.mjs';
import { ledgerSummary, updateLedger } from './setups.mjs';

const T = 1_780_000_020; // a whole minute
/** One-minute bars from [high, low, close] triples; each opens at the previous close. */
const series = (rows, start = T) => {
  let prev = rows[0][2];
  return rows.map(([h, l, c], i) => {
    const bar = [start + i * 60, prev, h, l, c, 1];
    prev = c;
    return bar;
  });
};
const flat = (n, px = 100) => Array.from({ length: n }, () => [px, px, px]);

test('a market order fills at the close before it may act and leaves at the stop, the target or on time', () => {
  const m = market(series([[100, 100, 100], [100.5, 99.9, 100.2], [101.2, 100.1, 101], ...flat(70, 101)]));
  const long = { side: 'long', at: T + 60, entry: 'market', stop: 99, target: 101, holdMin: 30 };
  const hit = resolve(m, long);
  assert.deepEqual([hit.entryPx, hit.exitPx, hit.reason, hit.entryMaker], [100, 101, 'target', false]);
  assert.equal(resolve(m, { ...long, target: 105 }).reason, 'time');
  const stopped = resolve(m, { ...long, stop: 99.95 });
  assert.deepEqual([stopped.exitPx, stopped.reason], [99.95, 'stop']);
});

test('a bar that touches stop and target is the stop', () => {
  const m = market(series([[100, 100, 100], [102, 98, 100], ...flat(70)]));
  const r = resolve(m, { side: 'long', at: T + 60, entry: 'market', stop: 99, target: 101, holdMin: 30 });
  assert.equal(r.reason, 'stop');
  const short = resolve(m, {
    side: 'short',
    at: T + 60,
    entry: 'market',
    stop: 101,
    target: 99,
    holdMin: 30,
  });
  assert.equal(short.reason, 'stop');
});

test('a resting limit fills only when touched, lapses, and is dropped if the target comes first', () => {
  const rows = [
    [100, 100, 100],
    [100.4, 100.1, 100.3],
    [100.3, 99.5, 99.8],
    [101.5, 99.7, 101.4],
    ...flat(80, 101.4),
  ];
  const m = market(series(rows));
  const order = { side: 'long', at: T + 60, entry: 99.6, stop: 99, target: 101, expireMin: 10, holdMin: 30 };
  const r = resolve(m, order);
  assert.deepEqual(
    [r.entryPx, r.entryT, r.entryMaker, r.reason, r.exitPx],
    [99.6, T + 120, true, 'target', 101],
  );
  assert.equal(resolve(m, { ...order, entry: 99.2 }), null, 'never touched');
  assert.equal(resolve(m, { ...order, expireMin: 0 }), null, 'lapsed before the touch');
  assert.equal(resolve(m, { ...order, target: 100.35 }), null, 'target reached before the retest');
  // The fill bar itself is judged only for the stop.
  assert.equal(resolve(m, { ...order, stop: 99.55 }).reason, 'stop');
});

test('an order the data cannot resolve is not counted', () => {
  const m = market(series(flat(20)));
  assert.equal(resolve(m, { side: 'long', at: T + 60, entry: 'market', holdMin: 60 }), null);
});

test('fees depend on how each side was filled, and double fees double only the fees', () => {
  const base = { side: 'long', entryPx: 1000, exitPx: 1002 };
  const market_ = result({ ...base, entryMaker: false, reason: 'time' });
  assert.ok(Math.abs(market_.gross - 20) < 1e-9 && Math.abs(market_.net - (20 - 2 * TAKER_BPS)) < 1e-9);
  const resting = result({ ...base, entryMaker: true, reason: 'target' });
  assert.ok(Math.abs(resting.net - (20 - 2 * MAKER_BPS)) < 1e-9);
  assert.ok(
    Math.abs(
      result({ ...base, entryMaker: true, reason: 'stop' }, 2).net - (20 - 2 * (MAKER_BPS + TAKER_BPS)),
    ) < 1e-9,
  );
  assert.ok(result({ ...base, side: 'short', entryMaker: false, reason: 'time' }).gross < 0);
});

test('whole bars only: a frame with a missing minute is dropped', () => {
  const bars = series(flat(10), 1_780_000_200).filter((_, i) => i !== 7);
  const five = aggregate(bars, 5);
  assert.equal(five.length, 1);
  assert.equal(five[0][0], 1_780_000_200);
});

const trade = (entryT, bps) => ({
  side: 'long',
  entryT,
  entryPx: 1000,
  exitPx: 1000 * (1 + bps / 1e4),
  entryMaker: true,
  reason: 'target',
});
const steady = (from, n, bps) => Array.from({ length: n }, (_, i) => trade(from + i * 86_400, bps));

test('a rule must clear fees, double fees, both halves and the loss of its best days, with enough trades', () => {
  const good = measure(steady(HOLDOUT_START - 200 * 86_400, 150, 20));
  assert.deepEqual(failures(good), []);
  assert.match(failures(measure(steady(0, 50, 20)))[0], /only 50 trades/);
  // +6 bps before fees clears 4.72 bps of fees and not 9.44.
  assert.deepEqual(
    failures(measure(steady(0, 150, 6))).map((w) => w.split(' (')[0]),
    ['loses at double fees'],
  );
  const lopsided = measure([...steady(0, 75, -30), ...steady(100 * 86_400, 75, 90)]);
  assert.ok(failures(lopsided).some((w) => w.startsWith('not positive in both halves')));
  // Five huge days carry an otherwise losing record.
  const lucky = measure([...steady(0, 145, 2), ...steady(200 * 86_400, 5, 2000)]);
  assert.ok(failures(lucky).includes('negative without its five best days'));
});

test('the holdout is shown once, only after training passes, and never to a changed rule', () => {
  const rule = { id: 'r', title: 'R' };
  const train = steady(HOLDOUT_START - 200 * 86_400, 150, 20);
  const dead = judge(
    rule,
    'h1',
    [...steady(HOLDOUT_START - 200 * 86_400, 150, -5), ...steady(HOLDOUT_START, 60, 50)],
    {},
    1,
  );
  assert.equal(dead.status, 'dead');
  assert.equal(dead.holdout, undefined, 'a rule that fails training never sees the holdout');
  assert.equal(dead.burn, undefined);

  const win = judge(
    rule,
    'h1',
    [...train, ...steady(HOLDOUT_START, 60, 20)],
    {},
    HOLDOUT_START + 100 * 86_400,
  );
  assert.equal(win.status, 'winner');
  assert.equal(win.burn.pass, true);
  const lose = judge(rule, 'h1', [...train, ...steady(HOLDOUT_START, 60, -20)], {}, 9);
  assert.equal(lose.status, 'failed the holdout');
  assert.equal(lose.burn.pass, false);

  // Judged before: the stored verdict stands whatever the trades now say, and nothing is burned again.
  const registry = { r: lose.burn };
  const again = judge(rule, 'h1', [...train, ...steady(HOLDOUT_START, 60, 20)], registry, 10);
  assert.equal(again.status, 'failed the holdout');
  assert.equal(again.burn, undefined);
  const edited = judge(rule, 'h2', [...train, ...steady(HOLDOUT_START, 60, 20)], { r: win.burn }, 11);
  assert.equal(edited.status, 'changed after its holdout judgement');
  assert.equal(edited.burn, undefined);
});

test('a rule that is not one order on Delta reports its own result and costs, and double fees still double them', () => {
  const carry = { side: 'short', entryT: 1, grossBps: 3, feeBps: 7 };
  assert.deepEqual(result(carry), { gross: 3, net: -4 });
  assert.deepEqual(result(carry, 2), { gross: 3, net: -11 });
  assert.deepEqual(result({ side: 'short', entryT: 1, grossBps: 1.5 }), { gross: 1.5, net: 1.5 });
});

test('the brief carries the one-off studies, each with its verdict', async () => {
  const fs = await import('node:fs');
  const { brief } = await import('./run.mjs');
  const findings = JSON.parse(fs.readFileSync(new URL('./findings.json', import.meta.url), 'utf8'));
  assert.ok(findings.length >= 4);
  for (const f of findings)
    for (const k of ['date', 'title', 'data', 'measured', 'verdict']) assert.ok(f[k], `${f.title}: ${k}`);
  const text = brief({
    now: 1_798_000_000,
    data: { first: 1_767_225_600, last: 1_798_000_000, bars: 1, added: 0, error: null },
    verdicts: [],
    before: {},
    deskDay: null,
    findings,
  });
  assert.match(text, /## Studies outside the nightly run/);
  for (const f of findings) assert.ok(text.includes(f.title) && text.includes(f.verdict));
  assert.doesNotMatch(
    brief({ now: 1, data: { first: 1, last: 1, bars: 1 }, verdicts: [], before: {}, deskDay: null }),
    /Studies outside/,
  );
});

test('a live order is waiting, open, missed or done on the bars held so far', () => {
  const rows = [
    [100, 100, 100],
    [100.4, 100.1, 100.3],
    [100.3, 99.5, 99.8],
    [100.2, 99.7, 100.1],
    [101.5, 100, 101.4],
  ];
  const order = { side: 'long', at: T + 60, entry: 99.6, stop: 99, target: 101, expireMin: 10, holdMin: 30 };
  const upTo = (n) => market(series(rows).slice(0, n));
  assert.deepEqual(track(upTo(2), order), { status: 'waiting' });
  assert.deepEqual(track(upTo(3), order), { status: 'open', entryT: T + 120, entryPx: 99.6 });
  assert.equal(track(upTo(4), order).status, 'open');
  const done = track(upTo(5), order);
  assert.equal(done.status, 'done');
  assert.deepEqual([done.trade.reason, done.trade.exitPx, done.trade.entryMaker], ['target', 101, true]);
  // The same answers as the tester gives once the outcome is in.
  assert.deepEqual(
    track(market(series([...rows, ...flat(60, 101.4)])), order).trade,
    resolve(market(series([...rows, ...flat(60, 101.4)])), order),
  );
  assert.deepEqual(track(upTo(5), { ...order, entry: 99.2, expireMin: 1 }), {
    status: 'missed',
    reason: 'not filled in time',
  });
  assert.deepEqual(track(upTo(5), { ...order, entry: 99.2, target: 100.35 }), {
    status: 'missed',
    reason: 'reached the target without a fill',
  });
});

test('a bar still forming is never handed to a rule', () => {
  const bars = series(flat(10), 1_780_000_200);
  assert.equal(aggregate(bars, 5, 1, 1_780_000_200 + 600).length, 2);
  assert.equal(aggregate(bars, 5, 1, 1_780_000_200 + 599).length, 1);
  // Even a bar allowed to miss minutes is held back until its period has passed.
  assert.equal(aggregate(bars.slice(0, 9), 5, 0.8, 1_780_000_200 + 540).length, 1);
  assert.equal(aggregate(bars.slice(0, 9), 5, 0.8, 1_780_000_200 + 600).length, 2);
});

test('the ledger records a setup once from go-live, never edits its levels, and follows it to its end', () => {
  const rows = [
    [100, 100, 100],
    [100.4, 100.1, 100.3],
    [100.3, 99.5, 99.8],
    [100.2, 99.7, 100.1],
    [101.5, 100, 101.4],
  ];
  const bars = series(rows);
  let levels = { entry: 99.6, stop: 99, target: 101 };
  const rule = {
    id: 'r',
    title: 'R',
    live: true,
    run: () => [
      { side: 'long', at: T + 60, ...levels, expireMin: 10, holdMin: 30 },
      { side: 'short', at: T - 600, entry: 105, stop: 106, target: 103, expireMin: 10, holdMin: 30 },
      { side: 'long', at: T + 6000, ...levels, expireMin: 10, holdMin: 30 },
    ],
  };
  const at = (n, prev, now) => updateLedger(prev, [rule], {}, market(bars.slice(0, n)), now);
  let ledger = at(2, { goLive: T, setups: [] }, T + 120);
  // Before go-live and after "now" are both left out.
  assert.equal(ledger.setups.length, 1);
  assert.deepEqual(
    [ledger.setups[0].status, ledger.setups[0].seenAt, ledger.setups[0].riskBps],
    ['waiting', T + 120, 60.2],
  );
  levels = { entry: 99.6, stop: 98, target: 105 };
  ledger = at(3, ledger, T + 180);
  assert.equal(ledger.setups.length, 1, 'the same setup is not recorded twice');
  assert.deepEqual(
    [ledger.setups[0].status, ledger.setups[0].stop, ledger.setups[0].target],
    ['open', 99, 101],
  );
  ledger = at(5, ledger, T + 300);
  const s = ledger.setups[0];
  assert.deepEqual([s.status, s.exitPx, s.r], ['won', 101, 2.33]);
  assert.ok(s.netBps > 130 && s.netBps < 140);
  assert.deepEqual(ledgerSummary(ledger), {
    seen: 1,
    waiting: 0,
    open: 0,
    missed: 0,
    finished: 1,
    won: 1,
    lost: 0,
    totalR: 2.33,
    netBps: s.netBps,
  });
  // A finished setup is left alone by later runs.
  assert.deepEqual(at(5, ledger, T + 360).setups[0], s);
  // With no ledger yet, go-live is now: nothing from the past is recorded.
  assert.deepEqual(at(5, null, T + 300).setups, []);
});
