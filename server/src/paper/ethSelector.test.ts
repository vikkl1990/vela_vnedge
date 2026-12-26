import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { DEFAULT_CONFIG } from '../config.ts';
import { PaperEngine } from './engine.ts';
import {
  ethRoundTripCost,
  ethSelectorReport,
  hourlyBars,
  hourlyTrend,
  initEthSelector,
  isCandidate,
  netReward,
  resolveSkippedOutcomes,
  selectorNotes,
  recordEthSelector,
  selectorScore,
} from './ethSelector.ts';

const HOUR = 3_600_000;
const at = Date.UTC(2026, 11, 26, 9, 5);
/** `n` consecutive closed hourly bars ending at the top of the current hour, each `step` above the last. */
const hours = (n: number, step: number) => {
  const end = Math.floor(at / HOUR) * HOUR;
  return Array.from({ length: n }, (_, i) => ({ time: end - (n - i) * HOUR, close: 1000 + i * step }));
};

test('the hourly trend needs 100 consecutive closed hours and reads -2, 0 or +2', () => {
  assert.equal(hourlyTrend(hours(150, 1), at), 2);
  assert.equal(hourlyTrend(hours(150, -1), at), -2);
  // A long rise that has just turned: the close is under the 24-hour average while that average is still above the 96-hour one.
  const turned = hours(150, 1);
  for (let i = 140; i < 150; i++) turned[i].close = turned[139].close - (i - 139) * 12;
  assert.equal(hourlyTrend(turned, at), 0);
  assert.equal(hourlyTrend(hours(99, 1), at), null);
  assert.equal(
    hourlyTrend(
      hours(150, 1).filter((_, i) => i !== 120),
      at,
    ),
    null,
    'a missing hour inside the last 100',
  );
  assert.equal(hourlyTrend(hours(150, 1), at + 4 * HOUR), null, 'stale bars');
  // The forming hour is ignored.
  assert.equal(hourlyTrend([...hours(150, 1), { time: Math.floor(at / HOUR) * HOUR, close: 1 }], at), 2);
});

test('agreement counts other scanners, not the signal itself, and the trend is read relative to the side', () => {
  const sig = { scannerId: 'a', tf: '15m', side: 'short' as const };
  const recent = [
    { scannerId: 'a', tf: '15m', side: 'short' as const }, // itself on another bar: not counted
    { scannerId: 'a', tf: '5m', side: 'short' as const }, // the same scanner on another frame counts
    { scannerId: 'b', tf: '5m', side: 'short' as const },
    { scannerId: 'b', tf: '1m', side: 'short' as const }, // one scanner, counted once, two frames
    { scannerId: 'c', tf: '15m', side: 'short' as const }, // agrees, but on the signal's own frame
    { scannerId: 'd', tf: '30m', side: 'long' as const },
  ];
  assert.deepEqual(selectorScore(recent, sig, 2), { same: 3, opposite: 1, frames: 2, trend: -2 });
  assert.equal(selectorScore(recent, { ...sig, side: 'long' }, 2).trend, 2);
  assert.equal(selectorScore([], sig, null).trend, null);
  assert.equal(isCandidate({ same: 7, opposite: 1, trend: -2 }, '15m'), true);
  assert.equal(isCandidate({ same: 7, opposite: 1, trend: -2 }, '5m'), false, 'short frames are excluded');
  assert.equal(isCandidate({ same: 7, opposite: 2, trend: -2 }, '30m'), false, 'net agreement is 5');
  assert.equal(isCandidate({ same: 9, opposite: 0, trend: 2 }, '30m'), false, 'with the trend');
});

test('scores are recorded once per signal and the report shows what the desk did with each band', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  new PaperEngine(db, () => structuredClone(DEFAULT_CONFIG));
  assert.equal(
    ethSelectorReport(db, 0, at + 1, at).since,
    null,
    'no table yet: an empty report, not an error',
  );
  initEthSelector(db);
  const signal = (
    scanner: string,
    tf: string,
    side: string,
    when: number,
    symbol = 'ETHUSD',
    kind = 'entry',
  ) =>
    Number(
      db.run(
        `INSERT INTO signals(at,bar_time,scanner_id,scanner_name,symbol,tf,kind,side,label,message,source,action)
         VALUES(?,?,?,?,?,?,?,?,'l','','alert','received')`,
        when,
        when,
        scanner,
        scanner,
        symbol,
        tf,
        kind,
        side,
      ).lastInsertRowid,
    );
  for (const [i, s] of ['b', 'c', 'd', 'e', 'f', 'g'].entries())
    signal(s, i % 2 ? '5m' : '1m', 'short', at - 60_000 * (i + 1));
  signal('old', '5m', 'short', at - 16 * 60_000); // outside the window
  signal('btc', '5m', 'short', at - 60_000, 'BTCUSD'); // another market
  signal('x', '5m', 'short', at - 60_000, 'ETHUSD', 'exit'); // not an entry
  const id = signal('a', '15m', 'short', at);
  const sig = { signalId: id, scannerId: 'a', tf: '15m', side: 'short' as const, at };
  assert.deepEqual(recordEthSelector(db, sig, hours(150, 1)), { same: 6, opposite: 0, frames: 2, trend: -2 });
  assert.equal(recordEthSelector(db, sig, hours(150, 1)), null, 'a redelivered signal is not scored twice');
  const lone = signal('z', '1m', 'long', at + 20 * 60_000);
  recordEthSelector(db, { signalId: lone, scannerId: 'z', tf: '1m', side: 'long', at: at + 20 * 60_000 }, []);
  // The candidate signal became a closed winning trade; the lone one was never taken.
  db.run(
    `INSERT INTO positions(id,status,scanner_id,scanner_name,symbol,tf,side,qty,qty_open,contract_value,entry_price,entry_at,
      exit_at,exit_price,realized_pnl,fees,signal_id,fills,bt) VALUES(900,'closed','a','a','ETHUSD','15m','short',1,0,1,100,?,?,99,1.5,0.3,?,'[]',0)`,
    at,
    at + HOUR,
    id,
  );
  const r = ethSelectorReport(db, at - HOUR, at + 2 * HOUR, at + 2 * HOUR);
  assert.equal(r.since, at);
  assert.deepEqual(
    [
      r.candidate.signals,
      r.candidate.opened,
      r.candidate.closed,
      r.candidate.wins,
      +r.candidate.net.toFixed(2),
    ],
    [1, 1, 1, 1, 1.2],
  );
  const by = (rows: typeof r.agreement, key: string) => rows.find((b) => b.key === key)!;
  assert.deepEqual([by(r.agreement, '6-9').signals, by(r.agreement, 'none').signals], [1, 1]);
  assert.deepEqual(
    [by(r.trend, 'against').closed, by(r.trend, 'unknown').signals, by(r.trend, 'unknown').opened],
    [1, 1, 0],
  );
  assert.equal(ethSelectorReport(db, at + 3 * HOUR, at + 4 * HOUR, at).candidate.signals, 0);
});

test('hourly closes come from 1h candles when held, otherwise from the 30m or 15m candle that ends on the hour', () => {
  const end = Math.floor(at / HOUR) * HOUR;
  /** `n` closed candles of `minutes`, ending at the top of the current hour, close = minutes since the first. */
  const frame = (minutes: number, n: number) =>
    Array.from({ length: n }, (_, i) => ({
      time: end - (n - i) * minutes * 60_000,
      close: 1000 + i,
    }));
  const held = (frames: Record<string, { time: number; close: number }[]>) => (tf: string) =>
    frames[tf] ?? [];
  const direct = hourlyBars(held({ '1h': hours(150, 1), '30m': frame(30, 400) }));
  assert.equal(direct.length, 150, 'real 1h candles win');
  const from30 = hourlyBars(held({ '30m': frame(30, 400) }));
  assert.equal(from30.length, 200);
  assert.deepEqual(
    [from30.at(-1)!.time, from30.at(-1)!.close, from30.at(-2)!.time],
    [end - HOUR, 1399, end - 2 * HOUR],
    'the last hour opens an hour before the boundary and closes with the :30 candle',
  );
  assert.equal(hourlyTrend(from30, at), 2, 'and it reads as a trend');
  const from15 = hourlyBars(held({ '30m': frame(30, 50), '15m': frame(15, 480) }));
  assert.deepEqual(
    [from15.length, from15.at(-1)!.close],
    [120, 1479],
    'too few 30m candles: fall back to 15m',
  );
  assert.deepEqual(
    hourlyBars(held({ '15m': frame(15, 40) })),
    [],
    'nothing long enough: no trend, never a guess',
  );
  assert.equal(hourlyTrend(hourlyBars(held({})), at), null);
});

test('reward after costs: fees come off the target and are added to the risk', () => {
  const paper = { feeRatePct: 0.05, makerFeeRatePct: 0.02, feeTaxPct: 18 };
  assert.equal(
    +(ethRoundTripCost(paper, ['15m', '30m'], '1m') * 1e4).toFixed(2),
    11.8,
    'market in, market out',
  );
  assert.equal(
    +(ethRoundTripCost(paper, ['15m', '30m'], '15m') * 1e4).toFixed(2),
    8.26,
    'limit in, market out',
  );
  // Long from 1000, stop 990, target 1030, costs 0.1% = 1 point: (30 - 1) / (10 + 1).
  assert.equal(+netReward('long', 1000, 990, 1030, 0.001)!.toFixed(4), +(29 / 11).toFixed(4));
  assert.equal(+netReward('short', 1000, 1010, 970, 0.001)!.toFixed(4), +(29 / 11).toFixed(4));
  assert.ok(netReward('long', 1000, 999, 1000.5, 0.001)! < 0, 'a target closer than the fees is negative');
  assert.equal(netReward('long', 1000, 990, null, 0.001), null);
  assert.equal(netReward('long', 1000, null, 1030, 0.001), null);
  assert.equal(netReward('long', 1000, 1005, 1030, 0.001), null, 'a stop on the wrong side is not a plan');
});

test('skipped signals are followed to their stop, target or expiry; taken ones and gaps are not judged', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  new PaperEngine(db, () => structuredClone(DEFAULT_CONFIG));
  // An engine that ran the first version left a table without the new columns.
  db.run(`CREATE TABLE eth_selector (signal_id INTEGER PRIMARY KEY, at INTEGER NOT NULL, scanner_id TEXT NOT NULL,
    tf TEXT NOT NULL, side TEXT NOT NULL, same INTEGER NOT NULL, opposite INTEGER NOT NULL, frames INTEGER NOT NULL,
    trend INTEGER, version INTEGER NOT NULL)`);
  db.run("INSERT INTO eth_selector VALUES(1,?, 'old','1m','long',0,0,0,NULL,1)", at - 86_400_000);
  initEthSelector(db);
  initEthSelector(db); // idempotent
  const M = 60_000;
  const base = Math.floor(at / M) * M;
  let next = 100;
  const add = (side: 'long' | 'short', sl: number, tp1: number | null, when = base, scanner = 's' + next) => {
    const id = next++;
    db.run(
      `INSERT INTO signals(id,at,bar_time,scanner_id,scanner_name,symbol,tf,kind,side,label,message,source,action)
       VALUES(?,?,?,?,?,'ETHUSD','5m','entry',?,'l','','alert','rejected:x')`,
      id,
      when,
      when,
      scanner,
      scanner,
      side,
    );
    recordEthSelector(
      db,
      { signalId: id, scannerId: scanner, tf: '5m', side, at: when, price: 1000, sl, tp1, costFrac: 0.001 },
      [],
    );
    return id;
  };
  const stopped = add('long', 990, 1030);
  const won = add('long', 985, 1012);
  const both = add('short', 1012, 985); // one candle reaches the stop and the target: counted as the stop
  const drifts = add('long', 900, 1200);
  const noTarget = add('short', 1012, null);
  const taken = add('long', 990, 1030);
  db.run(
    `INSERT INTO positions(id,status,scanner_id,scanner_name,symbol,tf,side,qty,qty_open,contract_value,entry_price,entry_at,signal_id,fills,bt)
     VALUES(950,'open','a','a','ETHUSD','5m','long',1,1,1,1000,?,?,'[]',0)`,
    base,
    taken,
  );
  // Minute 0 is quiet, minute 1 spikes to 1013 (target for `won`, stop for the shorts), minute 2 falls to 989.
  const path = [
    { high: 1002, low: 998, close: 1001 },
    { high: 1013, low: 984, close: 1005 },
    { high: 1004, low: 989, close: 995 },
  ];
  const bars = [
    ...path.map((b, i) => ({ time: base + i * M, ...b })),
    ...Array.from({ length: 245 }, (_, i) => ({
      time: base + (3 + i) * M,
      high: 1006,
      low: 994,
      close: 1003,
    })),
  ];
  assert.equal(
    resolveSkippedOutcomes(db, bars.slice(0, 1), base + 2 * M),
    0,
    'nothing touched yet: still open',
  );
  resolveSkippedOutcomes(db, bars, base + 250 * M);
  const note = (id: number) => selectorNotes(db, [id]).get(id)!;
  assert.deepEqual(
    [note(stopped).outcome, note(stopped).outcomeR],
    ['stop', -1],
    'minute 1 reached 990 before 1030',
  );
  assert.equal(+note(stopped).reward!.toFixed(4), +(29 / 11).toFixed(4));
  assert.deepEqual([note(both).outcome, note(both).outcomeR], ['stop', -1]);
  assert.equal(note(noTarget).outcome, 'stop');
  assert.equal(note(noTarget).reward, null);
  // `won` has its stop at 985 and its target at 1012; minute 1 touches both, so it is a stop too.
  assert.equal(note(won).outcome, 'stop');
  // Four hours pass without 900 or 1200: marked at the last close before the horizon, net of costs.
  assert.equal(note(drifts).outcome, 'expired');
  assert.equal(+note(drifts).outcomeR!.toFixed(4), +((1003 - 1000 - 1) / 101).toFixed(4));
  assert.equal(note(taken).outcome, null, 'a signal the desk took has a real result instead');
  // A signal older than the candles held is unknown once its horizon has passed, never judged from later bars.
  const lost = add('long', 990, 1030, base - 600 * M);
  resolveSkippedOutcomes(db, bars, base + 250 * M);
  assert.equal(note(lost).outcome, 'unknown');
  // A missing minute inside the path stops the walk.
  const gap = add('long', 990, 1030, base + 300 * M);
  resolveSkippedOutcomes(
    db,
    [
      { time: base + 300 * M, high: 1001, low: 999, close: 1000 },
      { time: base + 302 * M, high: 1050, low: 999, close: 1040 },
    ],
    base + 305 * M,
  );
  assert.equal(note(gap).outcome, 'unknown');
  const r = ethSelectorReport(db, base - 1000 * M, base + 400 * M, base + 400 * M);
  const by = (key: string) => r.reward.find((b) => b.key === key)!;
  assert.equal(
    by('none').signals,
    1,
    'the signal without a target; the first-version row is outside the range',
  );
  // 29/11 = 2.6R: the two long 990/1030 plans, the taken one and the two with unknown outcomes.
  assert.deepEqual(
    [by('2+').signals, by('2+').opened, by('2+').skipped.resolved, by('2+').skipped.stops],
    [4, 1, 1, 1],
  );
  const all = r.reward.reduce((n, b) => n + b.skipped.resolved, 0);
  assert.equal(all, 5, 'stopped, won, both, drifts and noTarget; unknown outcomes are not counted');
  assert.equal(selectorNotes(db, []).size, 0);
});
