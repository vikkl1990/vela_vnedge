import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../config.ts';
import { commonWindow, pairedByDay, replayAccount, rulesFromConfig, type ReplayRules, type ReplayTrade } from './accountReplay.ts';

const MIN = 60_000, H = 60 * MIN, T0 = Date.UTC(2026, 10, 1);
const off: ReplayRules = { maxTotal: 0, maxPerSymbol: 0, maxPerScanner: 0, burstWindowMs: 0, reentryCooldownMs: 0, maxSameSide: 0, maxPerSymbolSide: 0 };
const tr = (o: Partial<ReplayTrade> & { at: number; hold?: number }): ReplayTrade =>
  ({ scannerId: 's', symbol: 'A', tf: '5m', side: 1, r: 1, entryAt: T0 + o.at * MIN, exitAt: T0 + (o.at + (o.hold ?? 30)) * MIN, ...o });

test('with every rule off the replay takes every trade and sums its R', () => {
  const x = replayAccount([tr({ at: 0, r: 1 }), tr({ at: 5, r: -1, symbol: 'B' }), tr({ at: 10, r: 2, symbol: 'C' })], off);
  assert.equal(x.taken, 3); assert.equal(x.totalR, 2);
  assert.deepEqual(Object.values(x.refused).reduce((a, b) => a + b, 0), 0);
});

test('a full account refuses the next trade until a position closes (decision 345: held slots crowd out trades)', () => {
  const trades = [tr({ at: 0, hold: 60, symbol: 'A' }), tr({ at: 5, hold: 60, symbol: 'B' }), tr({ at: 10, symbol: 'C', r: 3 }), tr({ at: 70, symbol: 'D', r: 3 })];
  const x = replayAccount(trades, { ...off, maxTotal: 2 });
  assert.equal(x.taken, 3); assert.equal(x.refused.total, 1); assert.equal(x.totalR, 5, 'C was crowded out, D entered after A and B closed');
});

test('per-market, per-scanner and same-side caps each refuse on their own count', () => {
  const two = [tr({ at: 0 }), tr({ at: 5, scannerId: 't' })];
  assert.equal(replayAccount(two, { ...off, maxPerSymbol: 1 }).refused.symbol, 1);
  assert.equal(replayAccount([tr({ at: 0 }), tr({ at: 5, symbol: 'B' })], { ...off, maxPerScanner: 1 }).refused.scanner, 1);
  assert.equal(replayAccount([tr({ at: 0 }), tr({ at: 5, symbol: 'B' })], { ...off, maxSameSide: 1 }).refused.sameSide, 1);
  assert.equal(replayAccount([tr({ at: 0 }), tr({ at: 5, symbol: 'B', side: -1 })], { ...off, maxSameSide: 1 }).taken, 2, 'the other side is free');
  assert.equal(replayAccount(two, { ...off, maxPerSymbolSide: 1 }).refused.symbolSide, 1);
});

test('the burst window allows one entry per side; the cooldown blocks a market after a stop', () => {
  const burst = replayAccount([tr({ at: 0 }), tr({ at: 1, symbol: 'B' }), tr({ at: 1, symbol: 'C', side: -1 }), tr({ at: 3, symbol: 'D' })], { ...off, burstWindowMs: 2 * MIN });
  assert.equal(burst.refused.burst, 1); assert.equal(burst.taken, 3);
  const stopped = [tr({ at: 0, hold: 10, r: -1.02 }), tr({ at: 30, scannerId: 't', r: 2 }), tr({ at: 80, scannerId: 't', r: 2 })];
  const cool = replayAccount(stopped, { ...off, reentryCooldownMs: H });
  assert.equal(cool.refused.cooldown, 1, 'the entry 20 minutes after the stop'); assert.equal(cool.taken, 2);
  assert.equal(replayAccount([tr({ at: 0, hold: 10, r: -0.4 }), tr({ at: 30, r: 2 })], { ...off, reentryCooldownMs: H }).taken, 2, 'a small loss is not a stop');
});

test('drawdown follows exits in time order, and the worst day is the worst UTC day of closed R', () => {
  // exits in time order: +2, -1, -1, +3 (equity 2, 1, 0, 3), then -1.5 and -1 the next day (1.5, 0.5)
  const trades = [tr({ at: 0, hold: 100, r: -1, symbol: 'A' }), tr({ at: 1, hold: 10, r: 2, symbol: 'B' }), tr({ at: 2, hold: 120, r: -1, symbol: 'C' }), tr({ at: 3, hold: 200, r: 3, symbol: 'D' }),
    tr({ at: 24 * 60 + 5, hold: 10, r: -1.5, symbol: 'E' }), tr({ at: 24 * 60 + 10, hold: 10, r: -1, symbol: 'F' })];
  const x = replayAccount(trades, off);
  assert.equal(x.totalR, 0.5); assert.equal(x.maxDdR, 2.5, 'from the 3R peak to 0.5R on the second day'); assert.equal(x.worstDayR, -2.5);
  assert.equal(x.returnOverDd, 0.2);
});

test('the window opens at the latest first trade of any timeframe and closes at the last trade of all', () => {
  const trades = [tr({ at: -5000, tf: '1h', r: 9 }), tr({ at: 0, tf: '5m' }), tr({ at: 30, tf: '1h', symbol: 'B' }), tr({ at: 60, tf: '5m', symbol: 'C' }), tr({ at: 5000, tf: '5m', r: 2, symbol: 'D' })];
  assert.deepEqual(commonWindow(trades), { from: T0, to: T0 + 5000 * MIN }, 'the 1h cell not trading late does not end the window');
  const x = replayAccount(trades, off);
  assert.equal(x.candidates, 4); assert.equal(x.totalR, 5, 'the 1h trade before the 5m history starts is left out');
});

test('the burst window can let same-market agreement in, or allow more than one entry per side (decision 349)', () => {
  // one bar: scanner s long A, scanner t long A (agreement), scanner u long B
  const bar = [tr({ at: 0, r: 1 }), tr({ at: 0, scannerId: 't', r: 2 }), tr({ at: 0, scannerId: 'u', symbol: 'B', r: 4 })];
  const burst = { ...off, burstWindowMs: 2 * MIN };
  const strict = replayAccount(bar, burst);
  assert.equal(strict.taken, 1); assert.equal(strict.refused.burst, 2); assert.equal(strict.refusedR.burst, 6, 'what the rule gave up, at each trade\'s own R');
  assert.deepEqual(strict.refusedTrades.map(r => [r.rule, r.trade.scannerId]), [['burst', 't'], ['burst', 'u']]);
  const agree = replayAccount(bar, { ...burst, burstSameMarketFree: true });
  assert.equal(agree.totalR, 3, 'the second scanner on A joins; B is still a burst'); assert.equal(agree.refused.burst, 1);
  assert.equal(replayAccount(bar, { ...burst, burstSameMarketFree: true, maxPerSymbol: 1 }).refused.symbol, 1, 'the per-market cap still bounds agreement');
  assert.equal(replayAccount(bar, { ...burst, burstMax: 2 }).totalR, 3, 'two per side: the first two of the bar');
  assert.equal(rulesFromConfig({ risk: { ...DEFAULT_CONFIG.risk, burstSameMarketFree: true } }).burstSameMarketFree, true);
});

test('pairedByDay compares two rule sets day by day', () => {
  const day = 24 * 60;
  const trades = [0, 1, 2, 3].flatMap(d => [tr({ at: d * day, hold: 10, r: 1 }), tr({ at: d * day, hold: 10, scannerId: 't', symbol: 'B', r: d === 3 ? -0.5 : 0.5 })]);
  const a = replayAccount(trades, { ...off, burstWindowMs: 2 * MIN }), b = replayAccount(trades, off);
  const p = pairedByDay(a, b);
  assert.equal(p.days, 4); assert.equal(p.better, 3); assert.equal(p.worse, 1); assert.equal(p.meanDiff, 0.25);
  assert.ok(p.t > 0 && p.t < 2, `one bad day in four keeps t low (${p.t})`);
  assert.equal(pairedByDay(a, a).t, 0);
});

test('rules come from config.risk; the study-only caps start off', () => {
  assert.deepEqual(rulesFromConfig(DEFAULT_CONFIG), { maxTotal: 8, maxPerSymbol: 2, maxPerScanner: 4, burstWindowMs: 120_000, reentryCooldownMs: 3_600_000, maxSameSide: 0, maxPerSymbolSide: 0 });
});
