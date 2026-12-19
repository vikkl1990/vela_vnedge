// Conditional on an actual final TP3 print. These are isolated continuation
// measurements, never additional orders or portfolio returns.
import assert from 'node:assert/strict';
import { sign, net } from './eth-exit-controls.mjs';
import { fillExit } from '../server/src/paper/logic.ts';
import { priceExit } from '../server/src/paper/exitExecution.ts';
import { isExecutableTrade } from '../server/src/execution/tradeFreshness.ts';
import { stressMove, stressMs } from './eth-momentum.mjs';

export const extensions = Object.freeze({
  tp4: { rungs: 1, ms: 60000 },
  tp5: { rungs: 2, ms: 60000 },
  burst: { rungs: 2, ms: 15000 },
  surge: { rungs: 2, ms: 15000 },
  lead: { rungs: 2, ms: 15000 },
  flow: { rungs: 2, ms: 15000 },
});
export function launch({ p, cfg }, key, stressed) {
  const f = p.fills.at(-1),
    side = sign(p),
    spec = extensions[key];
  if (
    !spec ||
    p.exitReason !== 'tp3' ||
    f.reason !== 'tp3' ||
    f.liquidity !== 'maker' ||
    p.tp.length !== 3 ||
    !p.tp.every((t, i) => Number.isFinite(t) && side * (t - (i ? p.tp[i - 1] : p.entryPrice)) > 0) ||
    f.price !== p.tp[2] ||
    f.at !== p.exitAt
  )
    return null;
  const qty = Math.min(Math.floor(p.qty / 2), f.qty);
  if (!Number.isSafeInteger(qty) || qty <= 0) return null;
  // Preserve all earlier fills and their fees. Hold back at most half of
  // original size on the delivery that would have completed the TP3 order.
  const x = {
    ...p,
    status: 'open',
    exitAt: undefined,
    exitPrice: undefined,
    exitReason: undefined,
    qtyOpen: qty,
    realizedPnl: p.realizedPnl - (f.pnl * qty) / f.qty,
    fees: p.fees - (f.fee * qty) / f.qty,
    fills: [],
  };
  const target = Number((p.tp[2] + spec.rungs * (p.tp[2] - p.tp[1])).toFixed(10));
  const latency = cfg.latencyMs + (stressed ? stressMs : 0);
  if (side * (target - f.price) <= 0 || target <= 0 || !Number.isFinite(p.sl)) return null;
  return {
    x,
    qty,
    receipts: [],
    key,
    stressed,
    target,
    start: f.at,
    last: f.at,
    activation: f.at + latency,
    deadline: f.at + spec.ms,
    latency,
    stop: side * Math.max(side * p.tp[1], side * p.sl),
  };
}
function request(r, at, reason) {
  r.trigger = at;
  r.ready = at + r.latency;
  r.reason = reason;
}
function complete(r, cfg, at, price, qty, reason, receipt) {
  if (Math.floor(r.start / 28800000) !== Math.floor(at / 28800000)) {
    r.error = 'Funding boundary';
    return;
  }
  const maker = reason === 'target';
  const f = fillExit(r.x, price, qty, maker ? 'tp3' : 'extension', at, cfg, maker ? false : 'depth');
  assert(f.qty === qty && f.price === price);
  r.receipts.push({ at, price, qty, fee: f.fee, waiver: f.feeDiscount, reason, ...receipt });
  if (r.x.qtyOpen) return;
  assert(r.receipts.reduce((n, x) => n + x.qty, 0) === r.qty);
  r.out = {
    at,
    qty: r.qty,
    reason,
    net: net(r.x),
    receipts: r.receipts,
    target: r.target,
    stop: r.stop,
    trigger: r.trigger,
    ready: r.ready,
  };
}
export function observe(r, cfg, e, balance) {
  if (r.error || r.out || e.at <= r.start) return;
  const dir = sign(r.x),
    left = r.x.qtyOpen;
  if (e.kind === 'gap' || e.at - r.last > 3000) {
    r.error = 'Interrupted depth';
    return;
  }
  if (!r.ready && e.at >= r.deadline) request(r, r.deadline, 'time');
  if (e.kind === 'book') {
    const b = e.book,
      side = r.x.side;
    const q = priceExit(b, side, left, e.at, 1000);
    if (q.qty === left && b.exchangeAt >= r.start) r.last = e.at;
    if (!r.ready || e.at < r.ready) return;
    if (e.at - r.ready > 3000) {
      r.error = 'Missing post-ready exit book';
      return;
    }
    if (b.exchangeAt < r.ready || b.receivedAt < r.ready) return;
    const k = [r.key, r.stressed, side].join('/');
    const used = balance.get(k) ?? (side === 'long' ? e.bidUsed : e.askUsed);
    const actual = priceExit(b, side, left, e.at, 1000, used);
    if (actual.qty !== left) {
      r.error = 'Insufficient residual liquidity';
      return;
    }
    const px = actual.price * (1 - dir * (r.stressed ? stressMove : 0));
    complete(r, cfg, e.at, px, left, r.reason, { exchange: b.exchangeAt, receipt: b.receivedAt, used });
    balance.set(k, used + left);
    return;
  }
  if (r.ready || e.kind !== 'trade') return;
  const t = e.trade;
  if (t.timeMs <= r.start || t.timeMs > e.at || !isExecutableTrade(t, e.at)) return;
  const active = t.timeMs >= r.activation;
  if (dir * (t.price - (active ? r.stop : r.x.sl)) <= 0) {
    request(r, e.at, 'stop');
    return;
  }
  if (
    !active ||
    t.aggressor !== (dir > 0 ? 'buy' : 'sell') ||
    dir * (t.price - r.target) <= (r.stressed ? r.target * stressMove : 0)
  )
    return;
  const k = r.key + Number(r.stressed);
  const used = balance.get(k) ?? e.reserved;
  const n = Math.min(left, t.qty - used);
  if (n <= 0) return;
  complete(r, cfg, e.at, r.target, n, 'target', {
    exchange: t.timeMs,
    receipt: e.at,
    used,
    print: t.price,
    available: t.qty,
  });
  balance.set(k, used + n);
}

// The signal is a scanner's original completion print, never the simulated
// extension outcome. Same-delivery observations cannot confirm each other.
export function priorBreakout(history, p) {
  return history.some(
    ({ p: q }) =>
      q.scannerId !== p.scannerId &&
      q.side === p.side &&
      q.exitReason === 'tp3' &&
      q.fills.at(-1)?.liquidity === 'maker' &&
      q.exitAt < p.exitAt &&
      q.exitAt >= p.exitAt - 15000,
  );
}
// Delay the decision independently of any extension fills. No amendment
// credit when TP3 has already started filling, or the exchange could have
// traded it before the stressed acknowledgement arrived. These are paired
// diagnostics conditional on original TP3 completion, never an order path.
export function earlyCue(item, key, history, prints, lastGap) {
  const { p, cfg, finalExchange } = item;
  if (!Number.isSafeInteger(finalExchange) || p.fills.filter((f) => f.reason === 'tp3').length !== 1)
    return null;
  const latest = finalExchange - cfg.latencyMs - stressMs;
  const earliest = Math.max(p.entryAt, p.exitAt - 15000, lastGap + 1);
  if (latest < earliest) return null;
  if (key === 'lead') {
    const peer = history.find(
      ({ p: q }) =>
        q.scannerId !== p.scannerId &&
        q.side === p.side &&
        q.exitReason === 'tp3' &&
        q.fills.at(-1)?.liquidity === 'maker' &&
        q.exitAt >= earliest &&
        q.exitAt <= latest,
    );
    return peer ? { at: peer.p.exitAt, peer: peer.p.id, latest, finalExchange } : null;
  }
  assert.equal(key, 'flow');
  const dir = sign(p),
    aggressor = dir > 0 ? 'buy' : 'sell';
  for (const e of prints) {
    const { at, trade: t } = e;
    if (
      at < earliest ||
      at > latest ||
      t.timeMs < p.entryAt ||
      t.aggressor !== aggressor ||
      dir * (t.price - p.tp[1]) < 0 ||
      dir * (t.price - p.tp[2]) >= 0
    )
      continue;
    let same = 0,
      opposite = 0;
    const distinct = new Set();
    for (const sample of prints) {
      if (sample.at >= at) break;
      if (sample.at < at - 15000 || sample.trade.timeMs < Math.max(lastGap + 1, at - 15000)) continue;
      if (sample.trade.aggressor === aggressor) {
        same += sample.trade.qty;
        distinct.add(sample.trade.timeMs);
      } else opposite += sample.trade.qty;
    }
    if (distinct.size >= 3 && same >= 2 * opposite)
      return { at, price: t.price, same, opposite, latest, finalExchange };
  }
  return null;
}
export function extensionStudy(items, data) {
  const exchange = new Map(data.paper_target_volume.map((v) => [v.print_key, v.exchange_at]));
  const orderTimes = new Map(
    data.paper_target_allocations.map((a) => [a.order_id, exchange.get(a.print_key)]),
  );
  const sorted = items
    .filter((o) => o.cell.verified && o.p.exitReason === 'tp3')
    .map((o) => ({ ...o, finalExchange: orderTimes.get(o.p.fills.at(-1).orderId) }))
    .sort((a, b) => a.p.exitAt - b.p.exitAt || a.p.id - b.p.id);
  const depth = new Map(),
    active = [],
    reviews = [],
    prints = [];
  let index = 0,
    previous,
    lastGap = 0;
  function consider(item, done) {
    const prior = sorted.slice(0, index - 1);
    for (const key of Object.keys(extensions)) {
      if (key === 'surge' && !priorBreakout(prior, item.p)) continue;
      const early = key === 'flow' || key === 'lead';
      const cue = early ? earlyCue(item, key, prior, prints, lastGap) : undefined;
      if (early && !cue) continue;
      const base = launch(item, key, false),
        stress = launch(item, key, true);
      const row = { id: item.p.id, from: item.p.exitAt, key, actual: item.cell.actual, cue };
      reviews.push(row);
      if (!base) {
        row.error = 'No resting TP3 receipt';
        continue;
      }
      if (done) {
        row.error = 'Incomplete window';
        continue;
      }
      active.push({ base, stress, item, row });
    }
  }
  return {
    tick(e) {
      while (index < sorted.length && sorted[index].p.exitAt < e.at) {
        consider(sorted[index++], false);
      }
      if (e.kind === 'gap') {
        lastGap = e.at;
        prints.length = 0;
      }
      if (e.kind === 'trade') {
        while (prints.length && prints[0].at < e.at - 30000) prints.shift();
        prints.push(e);
      }
      if (!active.length) return;
      if (e.kind === 'book') {
        const k = e.book.exchangeAt + '/' + e.book.seq;
        if (previous !== k) depth.clear();
        previous = k;
      }
      const balance = e.kind === 'book' ? depth : new Map();
      for (const t of active) {
        for (const leg of [t.base, t.stress]) observe(leg, t.item.cfg, e, balance);
      }
      for (let i = active.length - 1; i >= 0; i--) {
        const { row, base, stress } = active[i];
        if (base.error || stress.error) row.error = base.error || stress.error;
        else if (base.out && stress.out) {
          row.base = base.out;
          row.stress = stress.out;
          row.overlap = items.some(
            (o) => o.p.entryAt >= row.from && o.p.entryAt <= Math.max(row.base.at, row.stress.at),
          );
        } else continue;
        active.splice(i, 1);
      }
    },
    finish() {
      for (const t of active) t.row.error = 'Incomplete window';
      while (index < sorted.length) consider(sorted[index++], true);
      return reviews;
    },
  };
}
