import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { DEFAULT_CONFIG } from '../config.ts';
import { PaperEngine } from './engine.ts';
import {
  ethSelectorReport,
  hourlyBars,
  hourlyTrend,
  initEthSelector,
  isCandidate,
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
