// ETH Paper research. These functions have no order routing or settings writes.
import assert from 'node:assert/strict';
import {
  feeFor,
  impactOnly,
  leverageForStop,
  resolveLevels,
  slip,
  splitLegs,
} from '../server/src/paper/logic.ts';
import { nativeGeometryError } from '../server/src/scanners/plotLifecycle.ts';
import { priceExit } from '../server/src/paper/exitExecution.ts';
import { sign, near } from './eth-exit-controls.mjs';
import { stressMove, stressMs } from './eth-momentum.mjs';

export const higher = Object.freeze({ '1m': '5m', '3m': '15m', '5m': '15m', '15m': '30m', '30m': '1h' });
export const strategies = ['entry', 'partial', 'retreat', 'managed', 'fixed', 'runner', 'combined'];
export const frameMs = (tf) => (tf === '1h' ? 3600000 : Number.parseInt(tf) * 60000);
export const scope = (c) => JSON.stringify([c.scanner, c.tf, c.side, c.source, c.policy, c.model]);

// Rebuild just the as-of view. A correction arriving later cannot alter a decision.
// The 30m scanner gets a real hourly context assembled from aligned closed halves.
export function contextAt(candles, tf, side, at) {
  const frame = higher[tf],
    input = frame === '1h' ? '30m' : frame;
  assert(frame && ['long', 'short'].includes(side) && Number.isSafeInteger(at));
  const ms = frameMs(frame),
    step = frameMs(input),
    known = new Map();
  const end = Math.floor(at / ms) * ms;
  const unknown = { frame, direction: 'unknown', end: null };
  for (const e of candles) {
    const v = e.payload,
      b = v?.bar;
    if (
      e.kind !== 'candle_closed' ||
      e.source !== 'execution-candles' ||
      e.symbol !== 'ETHUSD' ||
      v?.symbol !== 'ETHUSD' ||
      v.tf !== input ||
      v.historical !== false ||
      !Number.isSafeInteger(e.receivedAt) ||
      e.receivedAt >= at ||
      !Number.isSafeInteger(b?.time) ||
      b.time % step ||
      b.time + step > e.receivedAt ||
      b.time + step > end ||
      !(b.close > 0 && Number.isFinite(b.close))
    )
      continue;
    if ((known.get(b.time)?.at ?? 0) < e.receivedAt) known.set(b.time, { at: e.receivedAt, close: b.close });
  }
  // Allow one period for the boundary candle still being published.
  const last = known.has(end - step) ? end : end - ms;
  const closes = [];
  for (let time = last - 21 * ms; time < last; time += ms) {
    if (!known.has(time) || !known.has(time + ms - step)) return unknown;
    closes.push(known.get(time + ms - step).close);
  }
  const ema = (n) => closes.slice(1).reduce((v, c) => v + ((c - v) * 2) / (n + 1), closes[0]);
  const fast = ema(8),
    slow = ema(21),
    lastPrice = closes.at(-1);
  const bias = lastPrice > fast && fast > slow ? 1 : lastPrice < fast && fast < slow ? -1 : 0;
  return { frame, end: last, direction: !bias ? 'neutral' : bias === sign({ side }) ? 'aligned' : 'opposed' };
}

export function management(qty, direction) {
  const [first, second, arm, retain] = {
    aligned: [0.25, 0.25, 0.25, 0.45],
    opposed: [0.5, 0.25, 0.12, 0.7],
    neutral: [1 / 3, 1 / 3, 0.18, 0.55],
    unknown: [1 / 3, 1 / 3, 0.18, 0.55],
  }[direction];
  return { legs: splitLegs(qty, [first, second, 1 - first - second], 3), arm, retain };
}

// Require separate executable observations for the peak and the retreat.
// An underwater mark is never booked as a profitable exit.
export function retreat(state, plan, exchange, r) {
  if (!(exchange > (state.exchange ?? 0)) || !Number.isFinite(r)) return false;
  state.exchange = exchange;
  state.peak = Math.max(state.peak ?? 0, r);
  return state.peak >= plan.arm && r > 0 && r <= state.peak * plan.retain;
}

// Only try to improve delivery of a funded native order. No waiting for a
// better historical price. No comparison with the subsequent native fill.
export function early(item, pending, e, used, stressed) {
  const { p, cfg } = item,
    { book, quote, at } = e,
    { reference, stop, targets, tick } = pending;
  const ready = pending.ready + (stressed ? stressMs : 0);
  if (
    !book ||
    !quote ||
    !(
      reference > 0 &&
      stop > 0 &&
      tick > 0 &&
      targets?.length &&
      quote.bestBid > 0 &&
      quote.bestAsk > quote.bestBid
    ) ||
    ![
      quote.timeMs,
      quote.bookTimeMs ?? quote.timeMs,
      quote.receivedAt,
      book.exchangeAt,
      book.receivedAt,
    ].every(
      (t) => Number.isSafeInteger(t) && t >= ready && t <= at && at - t <= Math.min(1000, cfg.quoteMaxAgeMs),
    )
  )
    return null;
  const dir = sign(p),
    units = p.qty * p.contractValue,
    lev = p.marginLeverage,
    caps = cfg.ethScannerPaper;
  const walk = priceExit(book, dir > 0 ? 'short' : 'long', p.qty, at, 1000, used);
  if (walk.error || walk.qty !== p.qty) return null;
  const ref = dir > 0 ? Math.max(walk.price, quote.bestAsk) : Math.min(walk.price, quote.bestBid);
  const px =
    impactOnly(ref, dir > 0 ? 'buy' : 'sell', cfg, ref * units) * (1 + dir * (stressed ? stressMove : 0));
  if (!(
    dir * (reference - stop) > 0 &&
    dir * (px - reference) <= 0.1 * Math.abs(reference - stop) &&
    dir * (px - stop) > 0 &&
    targets.every((t) => dir * (t - px) > 0)
  ))
    return null;
  // Reuse only the quoted reservation. A better short price would spend
  // additional collateral, so fall through to the normal path if that is needed.
  if (!(
    cfg.requireQuote &&
    cfg.useSpread &&
    pending.ask > pending.bid &&
    pending.bid > 0 &&
    [pending.quote_at, pending.exchange_at].every(
      (t) =>
        Number.isSafeInteger(t) && t <= pending.at && pending.at - t <= Math.min(1000, cfg.quoteMaxAgeMs),
    )
  ))
    return null;
  const reserved = dir > 0 ? pending.ask : pending.bid;
  if (px > reserved + 1e-8 || dir * (px - reserved) > 1e-8) return null;
  if (
    nativeGeometryError(p.scannerId, p.side, px, stop, targets) ||
    nativeGeometryError(p.scannerId, p.side, px, p.slOriginal, p.tp)
  )
    return null;
  const levels = resolveLevels({ side: p.side, price: px, sl: stop, tp: targets }, cfg, tick);
  const margin = (px * units) / lev;
  if (
    !caps ||
    !near(levels.sl, p.slOriginal) ||
    targets.length !== levels.tp.length ||
    levels.tp.length !== p.tp.length ||
    levels.tp.some((t, i) => !near(t, p.tp[i])) ||
    !(
      margin >= caps.minMarginUsd &&
      margin <= caps.maxMarginUsd &&
      lev >= caps.minLeverage &&
      lev <= Math.min(cfg.maxLeverage, caps.maxLeverage) &&
      leverageForStop(px, p.slOriginal, lev, cfg, p.maintenanceMarginPct) >= lev
    )
  )
    return null;
  const fee = feeFor(px, p.qty, p.contractValue, cfg);
  const worst = slip(p.slOriginal, dir > 0 ? 'sell' : 'buy', cfg, units * p.slOriginal);
  const risk = dir * (px - worst) * units + fee + feeFor(worst, p.qty, p.contractValue, cfg);
  return { px, fee, margin, risk, at, ready, exchange: book.exchangeAt, used };
}

export function install(run, fill) {
  const x = run.x;
  x.entryPrice = fill.px;
  x.entryAt = x.openedAt = fill.at;
  x.fees = fill.fee;
  x.riskAmount = fill.risk;
  x.fills = [
    { ...x.fills[0], at: fill.at, price: fill.px, fee: fill.fee, feeGross: fill.fee, orderId: undefined },
  ];
  run.early = fill;
}

export function coverage({ start, cutoff, assigned, runs, signals }) {
  const end = cutoff - 15000;
  return assigned.map(([scanner, tf]) => {
    assert(higher[tf]);
    const ms = frameMs(tf),
      filter = (r) => r.scanner_id === scanner && r.tf === tf;
    const jobs = runs.filter((r) => filter(r) && r.bar_closed_at <= end);
    const success = jobs.filter((r) => r.ok && r.delivered_at >= r.bar_closed_at && r.delivered_at < cutoff);
    const fired = signals.filter(filter);
    const delivered = new Set(success.map((r) => r.bar_closed_at));
    let expected = 0,
      missed = 0;
    for (let t = Math.ceil(start / ms) * ms; t <= end; t += ms) {
      expected++;
      if (!delivered.has(t)) missed++;
    }
    return {
      scanner,
      tf,
      expected,
      delivered: expected - missed,
      missed,
      duplicates: success.length - delivered.size,
      failed: jobs.length - success.length,
      signals: fired.length,
      longs: fired.filter((s) => s.side === 'long').length,
      shorts: fired.filter((s) => s.side === 'short').length,
      opened: fired.filter((s) => s.action === 'opened').length,
      capacity: fired.filter((s) => /^rejected:.*(margin|leverage)/.test(s.action)).length,
      occupied: fired.filter((s) => s.action === 'ignored:already in position').length,
      other: fired.filter(
        (s) =>
          s.action !== 'opened' &&
          s.action !== 'ignored:already in position' &&
          !/^rejected:.*(margin|leverage)/.test(s.action),
      ).length,
    };
  });
}
