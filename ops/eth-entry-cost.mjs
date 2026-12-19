// Execution-cost benchmark only. Model a two-second passive order at the
// original arrival touch, then cross residual size after market latency.
// No simulated exits, no savings assigned to partial or missed entries.
import assert from 'node:assert/strict';
import { priceExit } from '../server/src/paper/exitExecution.ts';
import { feeFor, impactOnly, leverageForStop, slip } from '../server/src/paper/logic.ts';
import { isExecutableTrade } from '../server/src/execution/tradeFreshness.ts';
import { sign } from './eth-exit-controls.mjs';
import { stressMove, stressMs } from './eth-momentum.mjs';

export function join(item, q, b, stressed) {
  const { p, cfg, market } = item;
  const dir = sign(p);
  const limit =
    dir > 0
      ? Math.min(q.bid, Math.max(...b.bids.map((x) => x.price)))
      : Math.max(q.ask, Math.min(...b.asks.map((x) => x.price)));
  const expires = p.entryAt + 2000;
  const r = {
    stressed,
    limit,
    expires,
    ready: expires + cfg.latencyMs + (stressed ? stressMs : 0),
    until: Math.min(...[...market.values()].map((x) => x.trigger), ...p.fills.slice(1).map((f) => f.at)),
    events: [],
    left: p.qty,
    last: p.entryAt,
  };
  if (
    !(q.ask > q.bid && dir * (limit - p.slOriginal) > 0 && dir * (p.tp[0] - limit) > 0) ||
    ![q.quote_at, q.quote_exchange_at, b.receivedAt, b.exchangeAt].every(
      (t) => Number.isFinite(t) && p.entryAt >= t && p.entryAt - t <= 1000,
    )
  )
    r.error = 'Arrival evidence';
  return r;
}
function record(item, r, e, n, price, maker, extra) {
  const { p, cfg } = item;
  assert(Number.isSafeInteger(n) && n > 0 && n <= r.left && price > 0);
  const fee = feeFor(price, n, p.contractValue, cfg, maker);
  r.events.push({ at: e.at, price, qty: n, fee, maker, ...extra });
  r.left -= n;
  if (r.left) return;
  const px = r.events.reduce((v, f) => v + f.qty * f.price, 0) / p.qty;
  const fees = r.events.reduce((v, f) => v + f.fee, 0);
  const units = p.qty * p.contractValue,
    dir = sign(p);
  const feeSaving = p.fills[0].fee - fees;
  const priceSaving = dir * (p.entryPrice - px) * units;
  const margin = (px * units) / p.marginLeverage;
  const stop = slip(p.slOriginal, dir > 0 ? 'sell' : 'buy', cfg, p.slOriginal * units);
  const risk = dir * (px - stop) * units + fees + feeFor(stop, p.qty, p.contractValue, cfg);
  const bounds = cfg.ethScannerPaper;
  // Show the cost even if the price drift exceeds the original reservation.
  // Dropping expensive chases here would skew the benchmark.
  const inside =
    dir * (px - p.slOriginal) > 0 &&
    dir * (p.tp[0] - px) > 0 &&
    margin >= bounds.minMarginUsd &&
    margin <= bounds.maxMarginUsd &&
    p.marginLeverage >= bounds.minLeverage &&
    p.marginLeverage <= Math.min(bounds.maxLeverage, cfg.maxLeverage) &&
    leverageForStop(px, p.slOriginal, p.marginLeverage, cfg, p.maintenanceMarginPct) >= p.marginLeverage &&
    risk <= p.riskAmount + 1e-8;
  r.out = {
    px,
    fees,
    priceSaving,
    feeSaving,
    saving: feeSaving + priceSaving,
    inside,
    margin,
    risk,
    at: e.at,
    passive: r.events.filter((f) => f.maker).reduce((n, f) => n + f.qty, 0),
  };
}
export function costTick(item, r, e, pool) {
  if (r.out || r.error) return;
  const { p, cfg } = item,
    dir = sign(p),
    { at } = e;
  if (at >= r.until) {
    r.error = 'Original action first';
    return;
  }
  if (at > r.ready + 3000) {
    r.error = 'No timely fallback';
    return;
  }
  if (e.kind === 'gap' || at - r.last > 3000) {
    r.error = 'Interrupted depth';
    return;
  }
  if (e.kind === 'trade') {
    const t = e.trade;
    if (!isExecutableTrade(t, at) || t.timeMs <= p.entryAt || t.timeMs > at) return;
    if (dir * (t.price - p.slOriginal) <= 0 || dir * (t.price - p.tp[0]) >= 0) {
      r.error = 'Trade moved outside setup';
      return;
    }
    if (
      at >= r.expires ||
      at - t.timeMs > 1000 ||
      t.aggressor !== (dir > 0 ? 'sell' : 'buy') ||
      dir * (r.limit - t.price) <= (r.stressed ? r.limit * stressMove : 0)
    )
      return;
    const k = Number(r.stressed),
      used = pool.get(k) ?? e.reserved;
    const n = Math.min(t.qty - used, r.left);
    if (n <= 0) return;
    record(item, r, e, n, r.limit, true, { used, print: t.price, available: t.qty, exchange: t.timeMs });
    pool.set(k, used + n);
    return;
  }
  const { book: b, quote: q } = e;
  const k = Number(r.stressed) + p.side,
    used = pool.get(k) ?? (dir > 0 ? e.askUsed : e.bidUsed);
  const walk = priceExit(b, dir > 0 ? 'short' : 'long', r.left, at, 1000, used);
  if (walk.qty !== r.left || b.exchangeAt < p.entryAt) return;
  r.last = at;
  if (
    !q ||
    !(q.bestAsk > q.bestBid && q.bestBid > 0) ||
    ![q.timeMs, q.receivedAt, q.bookTimeMs ?? q.timeMs, b.exchangeAt, b.receivedAt].every(
      (t) => Number.isFinite(t) && t >= r.ready && t <= at && at - t <= Math.min(1000, cfg.quoteMaxAgeMs),
    )
  )
    return;
  const ref = dir > 0 ? Math.max(q.bestAsk, walk.price) : Math.min(q.bestBid, walk.price);
  const px =
    impactOnly(ref, dir > 0 ? 'buy' : 'sell', cfg, ref * r.left * p.contractValue) *
    (1 + dir * (r.stressed ? stressMove : 0));
  const n = r.left;
  record(item, r, e, n, px, false, {
    used,
    exchange: b.exchangeAt,
    receipt: b.receivedAt,
    quote: q.timeMs,
    quoteBook: q.bookTimeMs ?? q.timeMs,
    quoteReceipt: q.receivedAt,
    vwap: walk.price,
    ref,
  });
  pool.set(k, used + n);
}
export function entryCostStudy(data) {
  const quotes = new Map(data.entry_execution.map((q) => [q.position_id, q]));
  const books = new Map(data.entry_fill_evidence.map((b) => [b.position_id, b.depth]));
  const active = new Set(),
    depth = new Map();
  let previous;
  function finish(item) {
    for (const r of Object.values(item.cell.cost)) {
      if (!r.out && !r.error) r.error = 'Incomplete window';
      delete r.last;
      delete r.until;
    }
    active.delete(item);
  }
  return {
    start(item) {
      const { p, cell } = item;
      if (!cell.verified || cell.model !== 'coordinated-depth-v1') return;
      const build = (stressed) => join(item, quotes.get(p.id), JSON.parse(books.get(p.id)), stressed);
      cell.cost = { base: build(false), stress: build(true) };
      active.add(item);
    },
    tick(e) {
      if (e.kind === 'book') {
        const k = e.book.exchangeAt + '/' + e.book.seq;
        if (k !== previous) depth.clear();
        previous = k;
      }
      const pool = e.kind === 'book' ? depth : new Map();
      for (const item of active) {
        const runs = Object.values(item.cell.cost);
        for (const r of runs) costTick(item, r, e, pool);
        if (runs.every((r) => r.out || r.error)) finish(item);
      }
    },
    finish() {
      for (const item of active) finish(item);
    },
  };
}
