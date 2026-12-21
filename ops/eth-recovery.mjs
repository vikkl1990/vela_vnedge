// Decision-time ETH Paper tests. No execution hooks or changes to the scanner schedule.
import assert from 'node:assert/strict';
import { priceExit } from '../server/src/paper/exitExecution.ts';
import { ETH_STRAT } from '../server/src/scanners/ethStrat.ts';
import { frameMs } from './eth-combined.mjs';
import { limits, persistentFade } from './eth-runner.mjs';

export const tests = Object.freeze({
  protection: [null, null, 'failure'],
  cap: ['trial', 'chase'],
  stratLongCap: ['trial', 'stratLongChase'],
  stratLongAndProtect: ['trial', 'stratLongChase', 'failure'],
  pullback: ['trial', 'noImprovement'],
  breakout: ['trial', 'failedLevel'],
  breakoutTwice: ['trial', 'lostTwice'],
  capAndProtect: ['trial', 'chase', 'failure'],
  pullbackAndProtect: ['trial', 'noImprovement', 'failure'],
  breakoutAndProtect: ['trial', 'failedLevel', 'failure'],
  breakoutTwiceAndProtect: ['trial', 'lostTwice', 'failure'],
});

// A later backfill or revised close must not change the decision.
export function closedBar(events, tf, time, decisionAt) {
  const step = frameMs(tf);
  if (!Number.isSafeInteger(time) || time % step || time + step > decisionAt) return null;
  let bar,
    seen = 0;
  for (const e of events) {
    const v = e.payload,
      b = v?.bar;
    if (
      e.kind !== 'candle_closed' ||
      e.source !== 'execution-candles' ||
      e.symbol !== 'ETHUSD' ||
      v?.symbol !== 'ETHUSD' ||
      v.tf !== tf ||
      v.historical !== false ||
      b?.time !== time ||
      !Number.isSafeInteger(e.receivedAt) ||
      e.receivedAt !== v.receivedAt ||
      e.receivedAt < time + step ||
      e.receivedAt >= decisionAt
    )
      continue;
    if (
      e.receivedAt === seen &&
      (b.high !== bar.high || b.low !== bar.low || b.open !== bar.open || b.close !== bar.close)
    )
      return null;
    if (e.receivedAt <= seen) continue;
    if (
      ![b.open, b.high, b.low, b.close].every((n) => n > 0 && Number.isFinite(n)) ||
      b.low > Math.min(b.open, b.close) ||
      b.high < Math.max(b.open, b.close)
    )
      return null;
    bar = b;
    seen = e.receivedAt;
  }
  return bar ?? null;
}

// A STRAT trigger broke the setup high/low intrabar. A trap swept the
// previous bar's opposite extreme. Both are tested at the actual quote clock.
export function levelAt(signal, events, decisionAt) {
  const { tf, side, price, bar_time: time } = signal,
    long = side === 'long';
  if (signal.scanner_id !== ETH_STRAT) return { kind: 'signal', level: price };
  const a = JSON.parse(signal.setup ?? 'null');
  const current = closedBar(events, tf, time, decisionAt);
  if (a?.version !== '1.9.0' || !current || Math.abs(current.close - price) > 1e-7) return null;
  if (a.event === (long ? 'trap_long' : 'trap_short')) {
    const prior = closedBar(events, tf, time - frameMs(tf), decisionAt);
    if (
      !prior ||
      !(long
        ? current.low < prior.low && current.close > current.open
        : current.high > prior.high && current.close < current.open)
    )
      return null;
    return { kind: 'sweep', level: long ? prior.low : prior.high };
  }
  if (a.event !== (long ? 'trigger_bull' : 'trigger_bear') || !(a.origin < time)) return null;
  const setup = closedBar(events, tf, a.origin, decisionAt);
  if (!setup || !(long ? current.high > setup.high : current.low < setup.low)) return null;
  return { kind: 'breakout', level: long ? setup.high : setup.low };
}

export function entryCheck(signal, d, q, ready, at, events) {
  const side = signal.side,
    dir = side === 'long' ? 1 : -1;
  const plan = limits(side, signal.price, d.stop, d.tick);
  const pair = persistentFade(plan, d, q, ready, at);
  if (pair.status !== 'checked') return pair;
  const anchor = levelAt(signal, events, d.at);
  const slipped = dir * (pair.final - signal.price);
  // Only use quotes for a veto. A kept order retains the exact native receipt.
  const price = {
    status: 'checked',
    initial: pair.initial,
    final: pair.final,
    chase: slipped > 1e-8,
    stratLongChase: signal.scanner_id === ETH_STRAT && side === 'long' && slipped > 1e-8,
    noImprovement: slipped > -d.tick + 1e-8,
  };
  if (!anchor) return { ...price, levelStatus: 'missing setup' };
  const failedLevel = dir * (pair.final - anchor.level) < -1e-8;
  return {
    ...price,
    ...anchor,
    levelStatus: 'checked',
    failedLevel,
    lostTwice: failedLevel && dir * (pair.initial - anchor.level) < -1e-8,
  };
}

export function attachTests(data, cells, candles) {
  const signals = new Map(data.signals.map((v) => [v.id, v]));
  const decisions = new Map(data.decisions.map((v) => [v.signal_id, v]));
  const quotes = new Map(data.entry_execution.map((v) => [v.position_id, v]));
  return cells.map((c) => {
    const s = signals.get(c.signalId),
      d = decisions.get(c.signalId),
      q = quotes.get(c.id);
    assert(
      s.position_id === c.id &&
        s.action === 'opened' &&
        s.side === c.side &&
        s.tf === c.tf &&
        s.scanner_id === c.scanner &&
        s.at <= d.at &&
        d.at === c.decisionAt &&
        d.policy === c.policy &&
        q.entry_at === c.entryAt,
    );
    const trial = entryCheck(s, d, q, c.readyAt, c.entryAt, candles);
    if (trial.status === 'checked') assert(trial.initial === c.pair.initial && trial.final === c.pair.final);
    return { ...c, trial, signalPrice: s.price };
  });
}

export function withLevel(c) {
  return c.trial.levelStatus === 'checked'
    ? c
    : { ...c, trial: { status: c.trial.levelStatus ?? c.trial.status } };
}

// First interruption during the original pre-exit interval. Preserve all
// original exclusions and report the earliest point where proof failed.
export function firstBreak(c, observations, until) {
  let last = c.entryAt;
  for (const e of observations) {
    if (e.at < c.entryAt) continue;
    if (e.at >= until) break;
    if (e.at - last > 3000) return { last, at: last + 3001, kind: 'silence' };
    if (e.kind === 'gap') return { last, at: e.at, kind: 'invalidation' };
    if (
      e.kind === 'book' &&
      e.book.exchangeAt >= c.entryAt &&
      priceExit(e.book, c.side, c.qty, e.at, 1000).qty === c.qty
    )
      last = e.at;
  }
  return until - last > 3000 ? { last, at: last + 3001, kind: 'silence' } : null;
}
