// ETH Paper research only. Every policy starts from the original funded entry.
// The module has no broker, settings, store or routing dependencies.
import assert from 'node:assert/strict';
import {
  economicFills,
  feeFor,
  fillExit,
  impactOnly,
  leverageForStop,
  slip,
  splitLegs,
} from '../server/src/paper/logic.ts';
import { priceExit } from '../server/src/paper/exitExecution.ts';
import { isExecutableTrade } from '../server/src/execution/tradeFreshness.ts';
import { fresh, sign, net, applyFunding } from './eth-exit-controls.mjs';

export const variants = Object.freeze([
  'all',
  'all-reload',
  'agreement',
  'agreement-reload',
  'wide',
  'wide-reload',
]);
export const stressMs = 3000;
export const stressMove = 5 / 10000;
const usd = (p, px, n) => px * p.contractValue * n;
export function eligible(p) {
  return (
    p.tp.length === 3 &&
    p.legs.length === 3 &&
    p.legs[0] === 0 &&
    p.legs[1] === 0 &&
    p.legs[2] === p.qty &&
    p.qty >= 4 &&
    p.tp.every((x, i) => Number.isFinite(x) && x > 0 && sign(p) * (x - (i ? p.tp[i - 1] : p.entryPrice)) > 0)
  );
}
export function enabled(key, p, agree) {
  assert(variants.includes(key));
  if (!eligible(p)) return false;
  if (key.startsWith('agreement')) return agree >= 3;
  if (key.startsWith('wide')) return Math.abs(p.tp[0] - p.entryPrice) >= 0.005 * p.entryPrice;
  return true;
}
// A complete TP1 clip can be reused only after a pullback followed by a
// distinct, favorable print. No new entry while the original exit is pending.
export function createRun(p, key, stressed = false) {
  assert(eligible(p) && variants.includes(key));
  const [clip, second, runner] = splitLegs(p.qty, [0.5, 0.25, 0.25], 3);
  return {
    key,
    stressed,
    x: fresh(p),
    clip,
    remaining: [clip, second],
    runner,
    cycles: 0,
    wait: null,
    pullback: null,
    lastTake: null,
    events: [],
    attempts: 0,
    rejections: {},
    armed: false,
  };
}
function cancel(run, reason) {
  run.wait = null;
  run.pullback = null;
  run.rejections[reason] = (run.rejections[reason] ?? 0) + 1;
}
export function onPrint(run, item, t, at, left, stop) {
  const { p, cfg } = item,
    dir = sign(p),
    x = run.x;
  if (
    !isExecutableTrade(t, at) ||
    t.timeMs > at ||
    t.timeMs < p.entryAt ||
    !Number.isSafeInteger(t.qty) ||
    !Number.isSafeInteger(left) ||
    left < 0 ||
    left > t.qty ||
    !Number.isFinite(stop)
  )
    return 0;
  if (dir * (t.price - stop) <= 0) {
    if (run.wait) cancel(run, 'Stop crossed');
    run.pullback = null;
    return 0;
  }
  const favorable = t.aggressor === (dir > 0 ? 'buy' : 'sell');
  const crossed = (px) => dir * (t.price - px) > (run.stressed ? px * stressMove : 0);
  if (run.wait && dir * (t.price - p.tp[0]) >= 0) cancel(run, 'Move already reached TP1');
  let used = 0;
  if (
    favorable &&
    t.timeMs >= p.entryAt + cfg.latencyMs + (run.stressed ? stressMs : 0) &&
    (run.reloadedAt == null || t.timeMs > run.reloadedAt)
  ) {
    for (let i = 0; i < 2 && used < left; i++) {
      if (!run.remaining[i]) continue;
      if (!crossed(p.tp[i])) break;
      const n = Math.min(run.remaining[i], left - used);
      assert(x.qtyOpen - n >= run.runner);
      const fill = fillExit(x, p.tp[i], n, 'tp' + (i + 1), at, cfg, false);
      assert(fill.qty === n && fill.price === p.tp[i] && fill.reason === 'tp' + (i + 1));
      run.events.push({
        reason: fill.reason,
        at,
        price: fill.price,
        qty: n,
        fee: fill.fee,
        waiver: fill.feeDiscount,
        exchange: t.timeMs,
        print: t.price,
        available: t.qty,
        usedBefore: t.qty - left + used,
      });
      used += n;
      run.remaining[i] -= n;
      if (i === 0 && !run.remaining[0]) {
        run.armed = true;
        run.lastTake = at;
      }
    }
  }
  if (!run.key.endsWith('-reload') || !run.armed || run.wait || run.remaining[0] || t.timeMs <= run.lastTake)
    return used;
  const progress = (t.price - p.entryPrice) / (p.tp[0] - p.entryPrice);
  if (progress <= 0.25) run.pullback = t.timeMs;
  if (progress >= 1) run.pullback = null;
  if (run.pullback != null && t.timeMs > run.pullback && favorable && progress >= 0.5 && progress < 1) {
    run.wait = {
      trigger: at,
      ready: at + cfg.latencyMs + (run.stressed ? stressMs : 0),
      cross: t.price,
      pullback: run.pullback,
    };
    run.pullback = null;
    run.attempts++;
  }
  return used;
}

// The replenishment is internal to one position. Keep the initial leverage,
// stop, maximum contracts, original margin allocation and original risk.
// Only previously realized proceeds can finance a higher cost basis.
// Entry fees are charged on fills. No fee-to-stop eligibility test is added.
export function room(run, item, px, stop) {
  const { p, cfg } = item,
    x = run.x,
    dir = sign(p),
    lev = p.marginLeverage,
    n = run.clip;
  const bounds = cfg.ethScannerPaper;
  if (
    !bounds ||
    ![
      lev,
      cfg.maxLeverage,
      bounds.minLeverage,
      bounds.maxLeverage,
      bounds.minMarginUsd,
      bounds.maxMarginUsd,
      p.riskAmount,
      px,
      stop,
    ].every((v) => Number.isFinite(v) && v > 0)
  )
    return 'Unverified exposure';
  if (!(
    px > 0 &&
    stop > 0 &&
    dir * (px - stop) > 0 &&
    dir * (p.tp[0] - px) > 0 &&
    dir * (stop - p.slOriginal) >= 0 &&
    dir * (px - p.entryPrice) >= 0
  ))
    return 'Outside reclaim';
  if (!Number.isSafeInteger(n) || n <= 0 || n + x.qtyOpen > p.qty) return 'Original size';
  const total = x.qtyOpen + n;
  const basis = (x.entryPrice * x.qtyOpen + px * n) / total;
  if (
    lev < bounds.minLeverage ||
    lev > bounds.maxLeverage ||
    lev > cfg.maxLeverage ||
    leverageForStop(basis, stop, lev, cfg, p.maintenanceMarginPct) < lev
  )
    return 'Liquidation buffer';
  const margin = usd(p, basis, total) / lev;
  const initial = usd(p, p.entryPrice, p.qty) / lev;
  if (
    margin < bounds.minMarginUsd - 1e-8 ||
    margin > bounds.maxMarginUsd + 1e-8 ||
    margin > initial + Math.max(0, net(x)) + 1e-8
  )
    return 'Original margin';
  const worst = slip(stop, dir > 0 ? 'sell' : 'buy', cfg, usd(p, stop, total));
  const risk =
    usd(p, dir * (basis - worst), total) +
    feeFor(worst, total, p.contractValue, cfg) +
    feeFor(px, n, p.contractValue, cfg) -
    net(x);
  if (!Number.isFinite(risk) || risk > p.riskAmount + 1e-8) return 'Original stop risk';
  return null;
}

export function onBook(run, item, event, used, stop) {
  if (!run.wait) return 0;
  const { book, at, quote } = event,
    { p, cfg } = item,
    x = run.x;
  const { ready, trigger, pullback, cross } = run.wait,
    dir = sign(p);
  if (at > ready + 3000) {
    cancel(run, 'Order expired');
    return 0;
  }
  if (at < ready || !book || !quote || !Number.isSafeInteger(used) || used < 0) return 0;
  if (
    ![
      book.receivedAt,
      book.exchangeAt,
      quote.receivedAt,
      quote.timeMs,
      quote.bookTimeMs ?? quote.timeMs,
    ].every((t) => Number.isFinite(t) && t >= ready && t <= at && at - t <= Math.min(1000, cfg.quoteMaxAgeMs))
  )
    return 0;
  if (!(quote.bestBid > 0 && quote.bestAsk > quote.bestBid)) return 0;
  const depth = priceExit(book, p.side === 'long' ? 'short' : 'long', run.clip, at, 1000, used);
  if (depth.error || depth.qty !== run.clip) return 0;
  const reference = dir > 0 ? Math.max(quote.bestAsk, depth.price) : Math.min(quote.bestBid, depth.price);
  const px =
    impactOnly(reference, dir > 0 ? 'buy' : 'sell', cfg, usd(p, reference, run.clip)) *
    (1 + dir * (run.stressed ? stressMove : 0));
  const refusal = room(run, item, px, stop);
  if (refusal) {
    cancel(run, refusal);
    return 0;
  }
  const qty = run.clip,
    fee = feeFor(px, qty, p.contractValue, cfg);
  x.entryPrice = (x.entryPrice * x.qtyOpen + px * qty) / (x.qtyOpen + qty);
  x.qtyOpen += qty;
  x.fees += fee;
  run.remaining[0] = qty;
  run.armed = false;
  run.reloadedAt = at;
  run.wait = null;
  run.cycles++;
  run.events.push({
    reason: 'reload',
    trigger,
    ready,
    pullback,
    cross,
    at,
    qty,
    price: px,
    fee,
    stop,
    usedBefore: used,
    exchange: book.exchangeAt,
    received: book.receivedAt,
    quoteAt: quote.timeMs,
    quoteBookAt: quote.bookTimeMs ?? quote.timeMs,
    quoteReceived: quote.receivedAt,
    vwap: depth.price,
    reference,
    size: x.qtyOpen,
  });
  return qty;
}

export function settleOriginal(run, item, from = 1) {
  const { x } = run,
    { p, cfg, market } = item;
  let original = p.qty;
  // Funding reconciled after a later execution is settled where it took effect.
  for (const f of economicFills(p.fills, p.entryAt).slice(from)) {
    if (f.reason === 'funding') {
      if (x.qtyOpen) applyFunding(x, f, original);
      continue;
    }
    original -= f.qty;
    const n = Math.min(x.qtyOpen, f.qty);
    if (!n) continue;
    let px = f.price;
    if (f.liquidity !== 'maker') {
      const { book } = market.get(f.orderId);
      const q = priceExit(book, p.side, n, f.at, 1000, book.consumedQty);
      assert(q.qty === n && q.price != null, 'Unpriced terminal quantity');
      px = q.price;
    }
    const fill = fillExit(x, px, n, f.reason, f.at, cfg, f.liquidity === 'maker' ? false : 'depth');
    assert(fill.qty === n && fill.reason === f.reason);
    run.events.push({
      reason: f.reason,
      at: f.at,
      order: f.orderId,
      qty: n,
      price: px,
      fee: fill.fee,
      waiver: fill.feeDiscount,
    });
  }
  assert(!x.qtyOpen && original === 0 && Number.isFinite(net(x)), 'Unbalanced exit');
  return net(x);
}
