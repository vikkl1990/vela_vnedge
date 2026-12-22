// Offline counterfactual. No execution service imports this planner or these scores.
import assert from 'node:assert/strict';
import { priceForecasts } from './eth-forecast-execution.mjs';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  cashAt,
  continuous,
  quoteReady,
  loadMarginWindow,
  pendingAt,
  simulateOrder,
  atOrAfter,
} from './eth-margin-study.mjs';
import { loadControls, fresh, near } from './eth-exit-controls.mjs';
import { frameMs } from './eth-combined.mjs';
import { capitalRejection } from './eth-five-capital.mjs';
import { sizeAt } from './eth-reversal-study.mjs';
import { csv } from './eth-combined-report.mjs';
import { stressMs, stressMove } from './eth-momentum.mjs';
import { feeFor, fillExit } from '../server/src/paper/logic.ts';
import { priceExit } from '../server/src/paper/exitExecution.ts';
import { planCapital, fundedAfterSettlement } from '../server/src/research/ethDynamicCapital.ts';

const sum = (xs, fn) => xs.reduce((n, p) => n + fn(p), 0);
const net = (p) => sum(p.receipts, (f) => f.pnl - f.fee);
const qtyAt = (p, at) =>
  sum(p.receipts, (f) => (f.at >= at || f.reason === 'funding' ? 0 : f.reason === 'entry' ? f.qty : -f.qty));
const slot = (p) => [p.scanner_id, p.tf, p.side].join('/');
const done = (p) => qtyAt(p, Infinity) === 0;
const visible = (p, at) => p.receipts.filter((f) => f.at < at);
const key = (s, tf) => s + '/' + tf;
const normalFee = (p, cfg, px) => feeFor(px, 1, p.contract_value, cfg);
const isLong = (s) => s.side === 'long';

export function withTrim(p, fill) {
  // Later scanner reductions retain their observed order and prices. Only
  // the still-held contracts earn subsequent P&L or pay funding.
  let before = qtyAt(p, fill.at + 1),
    remaining = before - fill.qty;
  assert(fill.reason === 'capital' && fill.qty > 0 && remaining > 0 && Number.isSafeInteger(remaining));
  const receipts = [...visible(p, fill.at + 1), fill];
  for (const f of p.receipts) {
    if (f.at <= fill.at) continue;
    if (f.reason === 'funding') {
      if (remaining) receipts.push({ ...f, pnl: (f.pnl * remaining) / before });
      continue;
    }
    assert(f.qty > 0 && f.qty <= before);
    const q = Math.min(remaining, f.qty);
    if (q)
      receipts.push({
        ...f,
        qty: q,
        fee: (f.fee * q) / f.qty,
        pnl: (f.pnl * q) / f.qty,
        feeGross: ((f.feeGross ?? f.fee) * q) / f.qty,
        feeDiscount: ((f.feeDiscount ?? 0) * q) / f.qty,
      });
    remaining -= q;
    before -= f.qty;
  }
  return { ...p, receipts };
}
export function scoreAt(scores, at) {
  const i = atOrAfter(scores, at) - 1;
  const s = scores[i];
  if (!s || at - s.at > 20000 || !(s.trainEnd < s.fold && s.fold <= s.at)) return;
  return s;
}
function lotAt(p, j, ctx, ask) {
  const item = ctx.verified.get(p.id);
  if (
    !item ||
    !item.cell.verified ||
    item.p.side !== 'short' ||
    p.side !== 'short' ||
    item.cfg.latencyMs !== j.policy.paper.latencyMs ||
    item.p.legs.slice(0, -1).some((x) => x > 0)
  )
    return;
  const fs = visible(p, j.at),
    q = qtyAt(p, j.at);
  if (
    q <= 1 ||
    fs.some((f) => !['entry', 'capital', 'funding'].includes(f.reason)) ||
    ctx.intents.some((t) => t.position_id === p.id && t.trigger_at <= j.at)
  )
    return;
  const riskEach = item.p.riskAmount / p.qty;
  const netEach =
    (p.entry_price - ask) * p.contract_value -
    normalFee(p, item.cfg, ask) -
    fs[0].fee / p.qty +
    sum(
      fs.filter((f) => f.reason === 'funding'),
      (f) => Math.min(0, f.pnl),
    ) /
      q;
  return {
    id: p.id,
    entryAt: p.entry_at,
    frameMs: frameMs(p.tf),
    original: p.qty,
    remaining: q,
    reduced: p.qty - q,
    marginEach: (p.entry_price * p.contract_value) / p.lev,
    netEach,
    riskEach,
  };
}
function currentSetup(j, when) {
  return (
    when < j.s.bar_time + frameMs(j.s.tf) + (j.policy.paper.maxSignalAgeSec || 60) * 1000 &&
    !j.changes.some((s) => s.at > j.at && s.at <= when && s.bar_time > j.s.bar_time)
  );
}
function executable(j, b, ctx) {
  const { s, info, at, policy, ticket } = j,
    q = info.quote,
    r = policy.risk;
  if (
    !ticket ||
    j.leverage !== 5 ||
    !policy.paper.ethScannerPaper?.independentSides ||
    s.source !== 'alert' ||
    s.bar_time + frameMs(s.tf) > at ||
    !currentSetup(j, at) ||
    !(
      q.bestAsk > q.bestBid &&
      q.bestBid > 0 &&
      q.quoteExchangeAt <= q.quoteAt &&
      q.quoteAt <= at &&
      at - q.quoteExchangeAt <= 1000
    )
  )
    return 'source, price or age';
  if (b.held.some((p) => slot(p) === slot(s))) return 'slot';
  if (
    ctx.snap.halts.some((h) => h.at <= at && (!h.reset_at || at < h.reset_at)) ||
    (r.perScannerMaxPositions &&
      b.held.filter((x) => x.scanner_id === s.scanner_id).length >= r.perScannerMaxPositions) ||
    (r.maxPositionsTotal && b.held.length >= r.maxPositionsTotal) ||
    (r.maxPositionsPerSymbol && b.held.length >= r.maxPositionsPerSymbol) ||
    (b.margin + ticket.margin) * 5 > b.equity * policy.sizing.maxLeverage ||
    b.equity <= ctx.base * (1 - r.maxDailyLossPct / 100)
  )
    return 'risk';
  const provisional = sizeAt(j, j.signalPrice, Math.min(b.wallet, b.equity));
  if (!provisional || provisional.qty !== ticket.qty || provisional.marginLeverage !== 5) return 'size';
}
function release(ctx, j, plan, stress) {
  const { events } = ctx;
  const ready = j.at + j.policy.paper.latencyMs + (stress ? stressMs : 0);
  const books = events.slice(atOrAfter(events, j.at), atOrAfter(events, ready + 3001));
  const e = books.find(
    (t) =>
      t.kind === 'book' &&
      t.book.exchangeAt >= ready &&
      t.book.exchangeAt <= t.book.receivedAt &&
      t.book.receivedAt <= t.at &&
      quoteReady(t.quote, t.at, ready),
  );
  if (!e || !continuous(books, j.at, e.at)) return { error: 'no reduction depth' };
  if (!currentSetup(j, e.at) || ctx.pending.some((p) => p.at > j.at && p.at <= e.at))
    return { error: 'concurrent change' };
  const qty = sum(plan, (r) => r.qty);
  const depth = priceExit(e.book, 'short', qty, e.at, 1000, e.askUsed);
  if (depth.error || depth.qty !== qty) return { error: 'insufficient reduction volume' };
  const price = Math.max(depth.price, e.quote.bestAsk) * (1 + (stress ? stressMove : 0));
  const reductions = [];
  for (const order of plan) {
    const original = ctx.ledger.positions.find((p) => p.id === order.id);
    const item = ctx.verified.get(order.id);
    const stop = item.stops.findLast((x) => x.active_at <= e.at)?.stop ?? original.sl_original;
    if (
      price >= stop ||
      original.receipts.some((f) => f.at >= j.at && f.at <= e.at) ||
      ctx.intents.some((i) => i.position_id === order.id && i.trigger_at <= e.at)
    )
      return { error: 'native exit priority' };
    const p = fresh(item.p);
    p.qtyOpen = qtyAt(original, e.at);
    const fill = fillExit(p, price, order.qty, 'capital', e.at, item.cfg, 'depth');
    if (fill.qty !== order.qty || !(lotAt(original, j, ctx, price)?.netEach > 0))
      return { error: 'profit lost before trim' };
    reductions.push({
      ...order,
      price,
      at: e.at,
      ready,
      exchange: e.book.exchangeAt,
      used: e.askUsed,
      fill,
      position: withTrim(original, fill),
    });
  }
  return { reductions, at: e.at, mark: e.quote.bestAsk };
}
function referencePrice(events, end) {
  const i = atOrAfter(events, end);
  const b = events.slice(0, i).findLast((t) => t.kind === 'book');
  assert(b && end - b.at <= 3000);
  return { bid: b.book.bids[0].price, ask: b.book.asks[0].price };
}
function marked(p, px, conf) {
  const q = qtyAt(p, Infinity);
  if (!q) return net(p);
  const price = isLong(p) ? px.bid : px.ask;
  return (
    net(p) +
    (isLong(p) ? 1 : -1) * (price - p.entry_price) * p.contract_value * q -
    feeFor(price, q, p.contract_value, conf)
  );
}
function bounded(p, end) {
  return { ...p, receipts: visible(p, end) };
}
function simulate(raw, start, end, rule, stress, horizon) {
  const ledger = { ...raw.ledger, positions: [...raw.ledger.positions] };
  const ctx = { ...raw, ledger };
  const omit = new Set(),
    extra = [],
    audit = [],
    reductions = [],
    recent = new Map();
  let reservedUntil = 0,
    invalid = null;
  const jobs = ctx.jobs.filter((j) => j.at >= start && j.at < end);
  const stamps = { start, end, rule, stress, horizon };
  for (const job of jobs) {
    const { at, s, ticket, native, info } = job;
    const score = scoreAt(ctx.scores, at);
    const j = { ...job, until: at + (horizon === 'frame' ? frameMs(s.tf) : 900000) };
    const row = {
      ...stamps,
      at,
      id: s.id,
      scanner: s.scanner_id,
      tf: s.tf,
      side: s.side,
      action: s.action,
      regime: score?.regime ?? 'unscored',
      forecast: score?.at,
      probability: score?.probability,
      threshold: score?.threshold,
      result: 'unchanged',
      required: ticket?.cash,
      free: null,
      contracts: 0,
      released: 0,
      after: null,
      net: null,
    };
    audit.push(row);
    if (rule === 'actual') continue;
    if (invalid) {
      row.result = 'incomplete path';
      continue;
    }
    const mark = info.quote.markPrice ?? j.signalPrice;
    const b = cashAt(ledger, ctx.base, at, mark, omit, extra);
    if (!pendingAt(ctx, at, omit, b) || !ticket) {
      invalid = 'missing reservation';
      continue;
    }
    row.free = b.available;
    const same = b.held.some((p) => slot(p) === slot(s) && p.id < 0);
    if (native) {
      const ref = cashAt(raw.ledger, ctx.base, at, mark);
      pendingAt(ctx, at, new Set(), ref);
      if (same || (b.available < ticket.cash - 1e-8 && b.available + 1e-8 < ref.available)) {
        omit.add(s.id);
        row.result = same ? 'displaced slot' : 'displaced cash';
      }
      continue;
    }
    if (!isLong(s) || !capitalRejection(s.action)) continue;
    const reason = executable(j, b, ctx);
    if (reason) {
      row.result = reason;
      continue;
    }
    recent.set(s.scanner_id, at);
    const confirmations = [...recent.values()].filter((x) => x > at - 60000).length;
    if (
      at <= reservedUntil ||
      extra.some((p) => p.receipts.at(-1).at >= at) ||
      ctx.pending.some((t) => t.at <= at && t.end >= at && !omit.has(t.id))
    ) {
      row.result = 'already reserved';
      continue;
    }
    if (j.until + 11000 > Math.min(end, ctx.through)) {
      row.result = 'censored';
      continue;
    }
    if (ctx.snap.funding.some((f) => f.at <= at && at < f.at + 60000)) {
      row.result = 'settling';
      continue;
    }
    if (rule === 'ranked' && (!score?.accepted || score.probability <= 0.5)) {
      row.result = 'below forecast threshold';
      continue;
    }
    if (
      rule === 'quant' &&
      (!score?.accepted ||
        !(score.kelly > 0 && score.ev > 0 && score.es * ticket.margin * 5 <= j.ticket.margin))
    ) {
      row.result = 'no forecast edge';
      continue;
    }
    if (b.short < b.long * 2 || !b.short) {
      row.result = 'balanced';
      continue;
    }
    const donors = b.held.map((p) => lotAt(p, j, ctx, info.quote.bestAsk)).filter(Boolean);
    const plan = planCapital({
      rule: ['quant', 'ranked'].includes(rule) ? 'demand' : rule,
      at,
      side: s.side,
      independentPaper: true,
      available: b.available,
      ticket: ticket.cash,
      long: b.long,
      short: b.short,
      confirmations,
      donors,
    });
    let settled = at;
    if (plan.length) {
      const r = release(ctx, j, plan, stress);
      if (r.error) {
        row.result = r.error;
        continue;
      }
      for (const t of r.reductions) {
        const i = ledger.positions.findIndex((p) => p.id === t.id),
          p = ledger.positions[i];
        ledger.positions[i] = t.position;
        reductions.push({
          ...stamps,
          signal: s.id,
          short: p.id,
          scanner: p.scanner_id,
          tf: p.tf,
          qty: t.qty,
          price: t.price,
          fee: t.fill.fee,
          pnl: t.fill.pnl,
          ready: t.ready,
          exchange: t.exchange,
          at: t.at,
        });
        row.released += (t.qty * p.entry_price * p.contract_value) / p.lev;
        row.contracts += t.qty;
      }
      settled = r.at;
      reservedUntil = settled;
      const paid = cashAt(ledger, ctx.base, settled + 1, r.mark, omit, extra);
      row.after = paid.available;
      if (
        !fundedAfterSettlement(
          plan,
          r.reductions,
          r.reductions[0].ready,
          settled,
          paid.available,
          ticket.cash,
        )
      ) {
        row.result = 'trim only';
        continue;
      }
    } else if (
      !reductions.length ||
      b.available + 1e-8 < ticket.cash ||
      (rule === 'consensus' && confirmations < 2)
    ) {
      row.result = 'insufficient eligible collateral';
      continue;
    }
    const candidate = simulateOrder(j, b, ctx, stress, omit, extra, settled);
    if (candidate.error) {
      row.result = candidate.error;
      if (candidate.freeze) invalid = candidate.error;
      continue;
    }
    reservedUntil = candidate.entry_at;
    extra.push(candidate);
    row.result = 'additional long';
    row.net = net(candidate);
  }
  const all = [...ledger.positions.filter((p) => !omit.has(p.signal_id)), ...extra]
    .filter((p) => p.entry_at < end)
    .map((p) => bounded(p, end));
  const cohort = all.filter((p) => p.entry_at >= start);
  const original = raw.ledger.positions.filter((p) => p.entry_at < end).map((p) => bounded(p, end));
  const px = referencePrice(ctx.events, end);
  const policy = jobs[0].policy.paper;
  const delta = sum(all, (p) => marked(p, px, policy)) - sum(original, (p) => marked(p, px, policy));
  for (const p of cohort) {
    const state = cashAt(ledger, ctx.base, p.entry_at + 1, p.entry_price, omit, extra);
    if (state.wallet + Math.min(0, state.unrealized) + 1e-8 < state.margin) invalid ??= 'cash deficit';
    if (state.held.filter((q) => slot(p) === slot(q)).length > 1) invalid ??= 'duplicate slot';
  }
  const changed = new Set(reductions.map((t) => t.short));
  const costs = original
    .filter((p) => changed.has(p.id))
    .map((p) => {
      const q = all.find((v) => v.id === p.id);
      return {
        ...stamps,
        id: p.id,
        scanner: p.scanner_id,
        tf: p.tf,
        carried: p.entry_at < start,
        closed: done(p),
        trimmed: sum(
          reductions.filter((x) => x.short === p.id),
          (x) => x.qty,
        ),
        actual: marked(p, px, policy),
        changed: marked(q, px, policy),
        delta: marked(q, px, policy) - marked(p, px, policy),
      };
    });
  return { ...stamps, cohort, original, delta, invalid, audit, extra, omit, reductions, costs };
}
function summarize(g, scanner = 'All', tf = 'All', regime = 'All') {
  const filt = (x) => (scanner === 'All' || scanner === x.scanner_id) && (tf === 'All' || tf === x.tf);
  const decisions = g.audit.filter(
    (x) => filt({ ...x, scanner_id: x.scanner }) && (regime === 'All' || regime === x.regime),
  );
  const ids = new Set(decisions.map((r) => r.id));
  const closes = g.cohort.filter((p) => ids.has(p.signal_id) && done(p));
  const wins = closes.filter((p) => net(p) > 0);
  const more = closes.filter((p) => p.id < 0);
  const lost = g.original.filter((p) => ids.has(p.signal_id) && g.omit.has(p.signal_id));
  const trims = g.reductions.filter((r) => ids.has(r.signal));
  const pnl = sum(closes, net);
  return {
    start: g.start,
    end: g.end,
    rule: g.rule,
    stress: g.stress,
    horizon: g.horizon,
    scanner,
    tf,
    regime,
    complete: !g.invalid,
    reason: g.invalid,
    signals: ids.size,
    longRefusals: decisions.filter((r) => isLong(r) && capitalRejection(r.action)).length,
    closed: closes.length,
    wins: wins.length,
    wr: closes.length && !g.invalid ? (100 * wins.length) / closes.length : null,
    net: closes.length && !g.invalid ? pnl : null,
    fees: sum(closes, (p) => sum(p.receipts, (f) => f.fee)),
    extraLongs: more.length,
    extraWins: more.filter((p) => net(p) > 0).length,
    extraNet: sum(more, net),
    displaced: lost.length,
    missedWins: lost.filter((p) => done(p) && net(p) > 0).length,
    trimmedContracts: sum(trims, (r) => r.qty),
    reductionsWithoutEntry: decisions.filter((x) => x.contracts && x.result !== 'additional long').length,
    markedDelta: !g.invalid && scanner === 'All' && tf === 'All' && regime === 'All' ? g.delta : null,
  };
}
export function hourlyWindows(start, end) {
  const spans = [];
  for (let a = start; a < end;) {
    const b = Math.min(end, (Math.floor(a / 3600000) + 1) * 3600000);
    spans.push([a, b]);
    a = b;
  }
  return spans;
}
export async function run(dir, out, split) {
  const ctx = await loadMarginWindow(dir, dir);
  assert.equal(ctx.reconciled, ctx.ledger.receipts.length);
  const file = (n) => readFileSync(join(dir, n));
  ctx.verified = new Map(loadControls(JSON.parse(gunzipSync(file('verified.gz')))).map((x) => [x.p.id, x]));
  ctx.intents = ctx.data.paper_exit_intents;
  ctx.scores = JSON.parse(file('scores.json'));
  assert(
    ctx.scores.every((x, i) => x.trainEnd < x.fold && x.fold <= x.at && (!i || ctx.scores[i - 1].at < x.at)),
  );
  for (const p of ctx.ledger.positions.filter((p) => p.entry_at >= ctx.ledger.start)) {
    const c = ctx.verified.get(p.id);
    assert(
      c?.cell.verified &&
        c.cell.policy === p.policy_id &&
        p.qty === c.p.qty &&
        p.entry_at === c.p.entryAt &&
        near(p.entry_price, c.p.entryPrice),
    );
    assert.deepEqual(
      c.p.fills.filter((f) => f.at < ctx.ledger.end).map((f) => [f.at, f.qty, f.price, f.pnl, f.fee]),
      p.receipts.map((f) => [f.at, f.qty, f.price, f.pnl, f.fee]),
    );
  }
  assert(split > ctx.ledger.start && split < ctx.ledger.end && ctx.through === ctx.ledger.end - 1);
  csv(join(out, 'forecast-costs.csv'), priceForecasts(ctx));
  const groups = [],
    summary = [],
    slices = [];
  for (const [start, end] of [
    [ctx.ledger.start, split],
    [split, ctx.ledger.end],
    // Independent sensitivity windows. Reset to the actual book at each UTC hour,
    // including the two partial hours. Never splice them into a continuous return.
    ...hourlyWindows(split, ctx.ledger.end),
    [ctx.ledger.start, ctx.ledger.end],
  ]) {
    groups.push(simulate(ctx, start, end, 'actual', false, 'actual'));
    for (const rule of ['single', 'demand', 'consensus', 'ranked', 'quant'])
      for (const stress of [false, true])
        for (const horizon of ['frame', '15m']) groups.push(simulate(ctx, start, end, rule, stress, horizon));
  }
  for (const g of groups) {
    for (const [scanner, tf] of [
      ['All', 'All'],
      ...['1m', '3m', '5m', '15m', '30m'].map((x) => ['All', x]),
      ...ctx.data.assigned,
    ])
      summary.push(summarize(g, scanner, tf));
    for (const reg of ['trend', 'sideways', 'high-volatility', 'unscored'])
      slices.push(summarize(g, 'All', 'All', reg));
  }
  const totals = summary.filter((r) => r.tf === 'All');
  csv(join(out, 'totals.csv'), totals);
  csv(join(out, 'by-scanner.csv'), summary);
  csv(join(out, 'by-regime.csv'), slices);
  csv(
    join(out, 'decisions.csv'),
    groups.flatMap((g) => g.audit),
  );
  csv(
    join(out, 'short-opportunity.csv'),
    groups.flatMap((g) => g.costs),
  );
  csv(
    join(out, 'reductions.csv'),
    groups.flatMap((g) => g.reductions),
  );
  csv(
    join(out, 'simulated-longs.csv'),
    groups.flatMap((g) =>
      g.extra.flatMap((p) =>
        p.receipts.map((f) => ({
          start: g.start,
          end: g.end,
          rule: g.rule,
          stress: g.stress,
          horizon: g.horizon,
          id: p.signal_id,
          scanner: p.scanner_id,
          tf: p.tf,
          entryReady: p.entryReady,
          entryExchange: p.entryExchange,
          at: f.at,
          price: f.price,
          qty: f.qty,
          reason: f.reason,
          fee: f.fee,
          waived: f.feeWaived,
          pnl: f.pnl,
        })),
      ),
    ),
  );
  writeFileSync(
    join(out, 'study.json'),
    JSON.stringify(
      {
        start: ctx.ledger.start,
        split,
        end: ctx.ledger.end,
        reconciled: ctx.reconciled,
        signals: ctx.jobs.length,
        controls: ctx.data.positions.length,
        assigned: ctx.data.assigned.length,
        reviewReady: false,
        action: 'research-only',
      },
      null,
      2,
    ),
  );
  console.log(totals.length, summary.length, ctx.reconciled);
}
if (import.meta.main) await run(process.argv[2], process.argv[3], Number(process.argv[4]));
