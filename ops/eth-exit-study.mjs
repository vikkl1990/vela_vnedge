// Phase 3 diagnostics. Input is a private snapshot, never an application DB.
// Run with Node 24. See docs/ETH_EXIT_STUDY.md.
import assert from 'node:assert/strict';
import { createReadStream, readFileSync } from 'node:fs';
import { createGunzip, gunzipSync } from 'node:zlib';
import { createInterface } from 'node:readline';
import { Db } from '../server/src/db.ts';
import { DepthRecorder } from '../server/src/execution/depthRecorder.ts';
import { isExecutableTrade } from '../server/src/execution/tradeFreshness.ts';
import { priceExit } from '../server/src/paper/exitExecution.ts';
import { depthBookKey } from '../server/src/paper/depthLiquidity.ts';
import { feeFor, fillExit, closingFeeWaived, pnlOf, splitLegs } from '../server/src/paper/logic.ts';
import { sign, net, fresh, loadControls, applyFunding, near } from './eth-exit-controls.mjs';

export const guards = ['be25', 'be50'];
export const partials = ['thirds', 'halfRunner'];
const stressDelay = 3000,
  stressMove = 5 / 10000;

export function projected(p, price, at, cfg) {
  const fee = closingFeeWaived(p, at, 'be', cfg) ? 0 : feeFor(price, p.qtyOpen, p.contractValue, cfg);
  return net(p) + pnlOf(p, price, p.qtyOpen) - fee;
}
export function feeFloor(p, cfg, at, tick = 0.05) {
  // Solve total realized net + remaining gross - remaining cash fee = 0.
  // Use the earliest possible *fill* time. An expiring waiver can tighten this stop.
  const dir = sign(p),
    units = p.qtyOpen * p.contractValue;
  const rate = closingFeeWaived(p, at, 'be', cfg) ? 0 : feeFor(1, 1, 1, cfg);
  const px = (p.entryPrice - (dir * net(p)) / units) / (1 - dir * rate);
  assert(units > 0 && tick > 0 && Number.isFinite(px));
  return Number((dir * Math.ceil((dir * px) / tick - 1e-9) * tick).toFixed(10));
}
export function requestFloor(b, p, cfg, at, price) {
  const dir = sign(p),
    floor = feeFloor(p, cfg, at + 2 * cfg.latencyMs);
  if (
    dir * (price - floor) <= 0 ||
    dir * (floor - p.sl) <= 0 ||
    b.pending ||
    (b.stop != null && dir * (floor - b.stop) <= 0)
  )
    return;
  b.pending = { stop: floor, at: at + cfg.latencyMs };
}
export function crossed(b, p, time, price) {
  if (b.pending && time >= b.pending.at) {
    b.stop = b.pending.stop;
    b.pending = null;
  }
  const dir = sign(p);
  return (
    b.stop != null && dir * (b.stop - p.sl) > 0 && dir * (price - b.stop) <= 0 && dir * (price - p.sl) > 0
  );
}
export function allocate(p, plan, t, at, available, stressed = false) {
  const dir = sign(p);
  if (
    t.aggressor !== (dir > 0 ? 'buy' : 'sell') ||
    !Number.isSafeInteger(available) ||
    available <= 0 ||
    available > t.qty ||
    !isExecutableTrade(t, at) ||
    t.timeMs < p.entryAt + (stressed ? stressDelay : 0) ||
    t.timeMs > at
  )
    return 0;
  let left = available;
  for (let i = 0; i < 2 && left > 0; i++) {
    if (!plan.remaining[i]) continue;
    if (dir * (t.price - p.tp[i]) <= (stressed ? p.tp[i] * stressMove : 0)) break;
    const qty = Math.min(left, plan.remaining[i]);
    plan.fills.push({ at, exchange: t.timeMs, qty, price: p.tp[i], reason: 'tp' + (i + 1), print: t.price });
    plan.remaining[i] -= qty;
    left -= qty;
  }
  return available - left;
}
export function planFor(p, key) {
  if (
    p.tp.length !== 3 ||
    p.legs.length !== 3 ||
    p.legs.reduce((a, b) => a + b, 0) !== p.qty ||
    p.tp.some(
      (x, i) => !Number.isFinite(x) || x <= 0 || sign(p) * (x - (i ? p.tp[i - 1] : p.entryPrice)) <= 0,
    )
  )
    return null;
  const [first, second, last] = p.legs;
  // Only move contracts from the final runner. Never borrow a native partial.
  const thirds = splitLegs(p.qty, [1 / 3, 1 / 3, 1 / 3], 3);
  const remaining = key === 'thirds' ? [thirds[0] - first, thirds[1] - second] : [Math.floor(last / 2), 0];
  const n = remaining[0] + remaining[1];
  if (remaining.some((x) => !Number.isSafeInteger(x) || x < 0) || n === 0 || n >= last) return null;
  return { remaining, fills: [] };
}
export function replayPartial(item, plan) {
  const { p, cfg, market } = item;
  const x = fresh(p);
  let original = p.qty,
    k = 0;
  const take = (f) => fillExit(x, f.price, f.qty, f.reason, f.at, cfg, false);
  for (const f of p.fills.slice(1)) {
    while (k < plan.fills.length && plan.fills[k].at < f.at) take(plan.fills[k++]);
    if (f.reason === 'funding') {
      applyFunding(x, f, original);
      continue;
    }
    original -= f.qty;
    if (!x.qtyOpen) break;
    const qty = Math.min(x.qtyOpen, f.qty);
    if (f.liquidity === 'maker') {
      // Native TP1/2 allocations are reserved. TP3 releases any unused remainder.
      take({ ...f, qty });
    } else {
      const { book } = market.get(f.orderId);
      const q = priceExit(book, x.side, qty, f.at, 1000, book.consumedQty);
      if (q.qty !== qty) return null;
      fillExit(x, q.price, qty, f.reason, f.at, cfg, 'depth');
    }
  }
  if (x.qtyOpen || k !== plan.fills.length) return null;
  return net(x);
}
function scenario(item) {
  const { p, market, cfg } = item;
  const firstAction = Math.min(
    p.exitAt,
    ...[...market.values()].map((m) => m.trigger),
    ...p.fills.filter((f) => f.reason === 'tp3').map((f) => f.at),
  );
  const budgets = Object.fromEntries(partials.map((k) => [k, [planFor(p, k), planFor(p, k)]]));
  return {
    item,
    x: fresh(p),
    next: 1,
    stopIndex: 0,
    last: p.entryAt,
    firstAction,
    budgets,
    partialError:
      cfg.breakEvenAfterTp1 || p.fills.some((f) => /^tp[12]$/.test(f.reason) && f.liquidity !== 'maker')
        ? 'Native partial changes control path'
        : null,
    guards: guards.map((key, i) => ({ key, threshold: [0.25, 0.5][i] })),
  };
}
function advance(s, at) {
  const { p, stops } = s.item,
    x = s.x;
  while (s.next < p.fills.length && p.fills[s.next].at <= at) {
    const f = p.fills[s.next++];
    x.realizedPnl += f.pnl;
    x.fees += f.fee;
    if (f.reason !== 'funding') x.qtyOpen -= f.qty;
  }
  while (stops[s.stopIndex]?.active_at <= at) x.sl = stops[s.stopIndex++].stop;
}
// Reserve the historical book first. Separate hypotheses spend independently,
// but simultaneous ETH candidates within one hypothesis share every level.
export function reserveDepth(data) {
  const reserved = new Map();
  function add(book, side, n) {
    const id = side + '/' + depthBookKey(book);
    reserved.set(id, Math.max(reserved.get(id) ?? 0, (book.consumedQty ?? 0) + n));
  }
  for (const r of data.entry_fill_evidence)
    if (r.depth) {
      const d = JSON.parse(r.depth);
      add(d, d.side === 'long' ? 'short' : 'long', r.qty);
    }
  const intents = new Map(data.paper_exit_intents.map((i) => [i.id, i]));
  for (const r of data.paper_exit_reports)
    add(JSON.parse(r.depth), intents.get(r.intent_id).side, r.market_qty);
  return reserved;
}
export function settle(b, s, book, at, usage, stressed) {
  const {
    x,
    item: { cfg, p },
  } = s;
  const ready = b.trigger + cfg.latencyMs + (stressed ? stressDelay : 0);
  const key = stressed ? 'stress' : 'base';
  if (at < ready || b[key] || b.error) return;
  if (at > ready + 3000) {
    b.error = 'No fresh post-arrival depth';
    return;
  }
  if (!book || book.exchangeAt < ready || book.receivedAt < ready) return;
  const observation = x.side + '/' + depthBookKey(book);
  const id = [b.key, key, observation].join('/');
  const used = usage.get(id) ?? usage.get(observation) ?? 0;
  const q = priceExit(book, x.side, b.position.qtyOpen, at, 1000, used);
  if (q.error) return;
  if (q.qty !== b.position.qtyOpen) {
    b.error = 'Insufficient shared market depth';
    return;
  }
  const price = q.price * (1 - sign(x) * (stressed ? stressMove : 0));
  const held = { ...b.position, fills: [] };
  // A funding change after the counterfactual diverges cannot be silently discarded.
  if (
    p.fills.some((f) => f.reason === 'funding' && f.at > b.trigger && f.at <= at) ||
    Math.floor(at / 28800000) !== Math.floor(b.trigger / 28800000)
  ) {
    b.error = 'Funding boundary during fill delay';
    return;
  }
  const f = fillExit(held, price, q.qty, 'be', at, cfg, 'depth');
  usage.set(id, used + q.qty);
  b[key] = {
    at,
    ready,
    price,
    qty: q.qty,
    received: book.receivedAt,
    exchange: book.exchangeAt,
    used,
    fee: f.fee,
    net: net(held),
  };
}
function sample(s, book, at, usage, cache) {
  const {
    x,
    item: { cfg },
  } = s;
  for (const b of s.guards)
    if (b.trigger) {
      settle(b, s, book, at, usage, false);
      settle(b, s, book, at, usage, true);
    }
  if (at >= s.firstAction || !(x.qtyOpen > 0) || at % 1000 !== 0) return;
  const id = x.side + '/' + x.qtyOpen;
  if (!cache.has(id)) cache.set(id, priceExit(book, x.side, x.qtyOpen, at, 1000));
  const q = cache.get(id);
  if (!q.error && q.qty === x.qtyOpen && book.exchangeAt >= x.entryAt) {
    if (at - s.last > 3000) s.gap = true;
    s.last = at;
    const r = projected(x, q.price, at + cfg.latencyMs, cfg) / x.riskAmount;
    for (const b of s.guards) {
      if (b.trigger) continue;
      if (r >= b.threshold) b.armed ??= at;
      if (b.armed) requestFloor(b, x, cfg, at, q.price);
    }
  } else if (at - s.last > 3000) s.gap = true;
}
function trade(active, t, at, reserved) {
  const left = {};
  for (const s of active.values()) {
    const {
      x,
      item: { p },
    } = s;
    if (at >= s.firstAction || t.timeMs < p.entryAt) continue;
    for (const b of s.guards) {
      if (!b.trigger && crossed(b, x, t.timeMs, t.price) && !s.gap && at - s.last <= 3000) {
        b.trigger = at;
        b.position = { ...x, fills: [] };
        b.price = t.price;
      }
    }
    if (s.partialError || s.gap) continue;
    for (const key of partials)
      for (let j = 0; j < 2; j++) {
        const plan = s.budgets[key][j];
        if (!plan) continue;
        const id = key + j;
        left[id] ??= t.qty - reserved;
        left[id] -= allocate(p, plan, t, at, left[id], j === 1);
      }
  }
}
function finish(s) {
  const {
    item: { p, cell },
    gap,
    firstAction,
  } = s;
  const missing = gap || firstAction - s.last > 3000;
  const results = {};
  for (const b of s.guards) {
    const { key, armed, trigger, stop, base, stress, price } = b;
    const error =
      b.error ||
      (missing && !trigger
        ? 'Interrupted depth or gap over 3s'
        : trigger && (!base || !stress)
          ? 'Incomplete exit pair'
          : null);
    results[key] = {
      armed,
      trigger,
      stop,
      price,
      base,
      stressed: stress,
      error,
      candidate: trigger ? base?.net : cell.actual,
      stress: trigger ? stress?.net : cell.actual,
    };
  }
  for (const key of partials) {
    const [a, b] = s.budgets[key];
    const error =
      s.partialError ||
      (!a ? 'No eligible TP3 redistribution' : missing ? 'Interrupted depth or gap over 3s' : null);
    if (error) {
      results[key] = { error };
      continue;
    }
    const candidate = replayPartial(s.item, a),
      stress = replayPartial(s.item, b);
    results[key] = {
      trigger: a.fills[0]?.at,
      fills: a.fills,
      stressFills: b.fills,
      candidate,
      stress,
      error: candidate == null || stress == null ? 'Unverified remaining quantity' : null,
    };
    if (!a.fills.length) assert(near(candidate, cell.actual), 'Unchanged trade did not match original');
  }
  cell.results = results;
}

export async function replay(data, tape) {
  const controls = loadControls(data);
  const selected = controls.filter(
    (o) => o.cell.verified && o.cell.actual != null && o.cell.reason !== 'manual',
  );
  assert(selected.length, 'No automatic ETH Paper controls');
  const db = new Db(':memory:'),
    recorder = new DepthRecorder(db, ['ETHUSD'], () => {}, false);
  const active = new Map(),
    usage = reserveDepth(data),
    seen = new Set(),
    receipts = new Map(data.paper_target_volume.map((v) => [v.print_key, v]));
  let at = Math.floor(selected[0].p.entryAt / 1000) * 1000,
    next = 0,
    last = 0,
    tradeClock = 0,
    prior = null;
  const stats = { depth: 0, prints: 0, reordered: 0, gaps: 0, rejected: 0, duplicates: 0, matched: 0 };
  const through = Math.max(...selected.map((c) => c.p.exitAt));
  const gap = () => {
    stats.gaps++;
    for (const s of active.values()) if (last < s.firstAction) s.gap = true;
  };
  recorder.addCapture((_, kind) => {
    if (kind === 'gap') gap();
  });
  function sync(now) {
    while (next < selected.length && selected[next].p.entryAt <= now) {
      const o = selected[next++];
      active.set(o.p.id, scenario(o));
    }
    for (const [id, s] of active) {
      if (now < s.firstAction) advance(s, now);
      if (now >= s.firstAction && !s.guards.some((b) => b.trigger && !b.error && (!b.base || !b.stress))) {
        finish(s);
        active.delete(id);
      }
    }
  }
  function step(now) {
    sync(now);
    if (
      !active.size ||
      (now % 1000 &&
        ![...active.values()].some((s) =>
          s.guards.some((b) => b.trigger && !b.error && (!b.base || !b.stress)),
        ))
    )
      return;
    let book = recorder.bookAt('ETHUSD', now, 1000);
    if (
      book &&
      prior &&
      (book.exchangeAt < prior.exchangeAt || (book.exchangeAt === prior.exchangeAt && book.seq < prior.seq))
    )
      book = null;
    if (book) prior = book;
    const cache = new Map();
    for (const s of active.values()) sample(s, book, now, usage, cache);
  }
  try {
    const stream = createReadStream(tape),
      gzip = createGunzip();
    stream.on('error', (e) => gzip.destroy(e));
    for await (const line of createInterface({ input: stream.pipe(gzip), crlfDelay: Infinity })) {
      const e = JSON.parse(line),
        now = e.receivedAt;
      assert(e.symbol === 'ETHUSD' && e.source === 'maker-execution-depth' && Number.isSafeInteger(now));
      if (now < last) {
        stats.reordered++;
        recorder.disconnect(last);
        continue;
      }
      while (at < now) {
        step(at);
        at += 250;
      }
      last = now;
      if (e.kind === 'trade') {
        const t = e.payload;
        if (
          !isExecutableTrade(t, now) ||
          !Number.isSafeInteger(t.qty) ||
          t.timeMs > now ||
          t.timeMs < tradeClock
        ) {
          stats.rejected++;
          continue;
        }
        if (t.timeMs > tradeClock) {
          seen.clear();
          tradeClock = t.timeMs;
        }
        const key = t.id ? 'id:' + t.id : JSON.stringify([t.timeMs, t.price, t.qty]);
        if (seen.has(key)) {
          stats.duplicates++;
          continue;
        }
        seen.add(key);
        const v = receipts.get(key);
        if (v) {
          assert(
            v.aggressor === t.aggressor &&
              v.available === t.qty &&
              v.price === t.price &&
              v.exchange_at === t.timeMs,
            'Contradictory execution tape',
          );
          receipts.delete(key);
          stats.matched++;
        }
        stats.prints++;
        sync(now);
        trade(active, t, now, v?.used ?? 0);
      } else if (['snapshot', 'checkpoint', 'update'].includes(e.kind)) {
        recorder.onDepth(e.payload, now);
        stats.depth++;
      } else recorder.disconnect(now);
      if (last > through && active.size === 0 && next === selected.length) break;
    }
    assert(last >= through && next === selected.length, 'Archive ends before control exit');
    assert(
      ![...receipts.values()].some((v) => v.received_at <= through),
      'Missing original resting execution on sealed tape',
    );
    for (const s of active.values()) finish(s);
    return {
      through,
      cutoff: data.cutoff,
      assigned: data.assigned,
      stats,
      controls: controls.map((x) => x.cell),
    };
  } finally {
    db.db.close();
  }
}
if (import.meta.main) {
  const [, , controls, tape] = process.argv;
  const data = JSON.parse(gunzipSync(readFileSync(controls)));
  const report = await replay(data, tape);
  console.log(JSON.stringify(report));
}
