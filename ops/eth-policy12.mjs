// Read-only ETH Paper study. Nothing in the execution engine imports this file.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, createReadStream } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { priceExit } from '../server/src/paper/exitExecution.ts';
import { depthBookKey } from '../server/src/paper/depthLiquidity.ts';
import { feeFor, fillExit } from '../server/src/paper/logic.ts';
import { assessRetreat } from '../server/src/research/retreatEvidence.ts';
import { loadControls, fresh, near, sign } from './eth-exit-controls.mjs';
import { loadMarginWindow, atOrAfter, cashAt, pendingAt, continuous } from './eth-margin-study.mjs';
import { coverage, scope, frameMs } from './eth-combined.mjs';
import { csv } from './eth-combined-report.mjs';
import { capitalRejection } from './eth-five-capital.mjs';
import { projected, settle } from './eth-exit-study.mjs';

const sum = (xs, fn) => xs.reduce((n, x) => n + fn(x), 0);
const frames = ['1m', '3m', '5m', '15m', '30m'];
const sides = ['long', 'short'];
const groupKey = (x) => [x.scanner, x.tf, x.side].join('/');
const nativeUsed = (e, p) => (p.side === 'long' ? e.bidUsed : e.askUsed);

async function fingerprint(dir) {
  const hash = createHash('sha256');
  for (const name of ['controls.gz', 'supplement.gz', 'ledger.gz', 'events.gz']) {
    for await (const bytes of createReadStream(join(dir, name))) hash.update(bytes);
  }
  return hash.digest('hex');
}
export function excursion({ p, cfg, cell }, events) {
  // A training target only. Value the remaining contracts at market VWAP
  // after actual partials, funding and receipts. Never fill at a sampled peak.
  const x = fresh(p);
  let peak = 0,
    reverse = false,
    last = p.entryAt,
    i = 1,
    books = 0;
  function mark(value) {
    const r = value / p.riskAmount;
    if (peak >= 0.25 && r <= 0) reverse = true;
    peak = Math.max(peak, r);
  }
  for (let k = atOrAfter(events, p.entryAt); k < events.length && events[k].at < p.exitAt; k++) {
    const e = events[k];
    if (e.kind === 'gap' || e.at - last > 3000) return null;
    if (e.kind !== 'book' || e.book.exchangeAt < p.entryAt) continue;
    while (p.fills[i]?.at <= e.at) {
      const f = p.fills[i++];
      if (f.reason === 'funding') x.realizedPnl += f.pnl;
      else {
        const partial = fillExit(
          x,
          f.price,
          f.qty,
          f.reason,
          f.at,
          cfg,
          f.liquidity === 'maker' ? false : 'depth',
        );
        assert(near(partial.fee, f.fee) && near(partial.pnl, f.pnl));
      }
    }
    const q = priceExit(e.book, p.side, x.qtyOpen, e.at, 1000, nativeUsed(e, p));
    if (q.error || q.qty !== x.qtyOpen) continue;
    last = e.at;
    books++;
    mark(projected(x, q.price, e.at + cfg.latencyMs, cfg));
  }
  if (!books || p.exitAt - last > 3000) return null;
  mark(cell.actual);
  return { peak, reverse: Number(reverse), books };
}
function inputs(ctx, controls) {
  const labels = new Map();
  for (const item of controls) {
    const { p, cell } = item;
    assert(cell.verified && p.status === 'closed' && p.exitReason !== 'manual');
    const notional = p.entryPrice * p.qty * p.contractValue;
    const first = p.fills.find((f) => !['entry', 'funding'].includes(f.reason));
    labels.set(p.id, {
      id: p.id,
      entry: p.entryAt,
      exit: p.exitAt,
      tp: Number(/^tp[123]$/.test(first.reason)),
      gross: p.realizedPnl / notional,
      fee: p.fees / notional,
      actual: cell.actual,
      path: excursion(item, ctx.events),
    });
  }
  const rows = ctx.jobs.map((j) => {
    const { at, s, policy, info, signalPrice: px, ticket } = j;
    const q = info.quote;
    const valid =
      q.bestAsk > q.bestBid &&
      q.bestBid > 0 &&
      q.quoteExchangeAt <= q.quoteAt &&
      q.quoteAt <= at &&
      at - q.quoteExchangeAt <= 1000 &&
      s.bar_time + frameMs(s.tf) <= at &&
      (s.side === 'long' ? px > s.sl : px < s.sl) &&
      s.sl > 0 &&
      !!ticket;
    const b = cashAt(ctx.ledger, ctx.base, at, q.markPrice ?? px);
    const available = pendingAt(ctx, at, new Set(), b) ? b.available : null;
    const busy = b.held.some((t) => t.scanner_id === s.scanner_id && t.tf === s.tf && t.side === s.side);
    const caps = policy.paper.ethScannerPaper;
    assert(
      caps.independentSides &&
        caps.minMarginUsd === 50 &&
        caps.maxMarginUsd === 100 &&
        caps.minLeverage === 5 &&
        caps.maxLeverage === 50 &&
        s.symbol === 'ETHUSD' &&
        sides.includes(s.side),
    );
    const target = labels.get(j.native?.id);
    if (target) assert(at <= target.entry && target.entry < target.exit);
    return {
      id: s.id,
      at,
      scanner: s.scanner_id,
      tf: s.tf,
      side: s.side,
      policy: policy.id,
      source: policy.sourceHash,
      valid,
      available,
      busy,
      notional: ticket ? ticket.qty * info.market.contractValue * px : null,
      margin: ticket?.margin ?? null,
      cash: ticket?.cash ?? null,
      feeRate: feeFor(1, 1, 1, policy.paper),
      stop: valid ? Math.abs(px - s.sl) / px : null,
      label: target ?? null,
    };
  });
  assert.equal(rows.filter((x) => x.label).length, controls.length);
  return rows;
}

async function context(dir) {
  const ctx = await loadMarginWindow(dir, dir);
  assert.equal(ctx.reconciled, ctx.ledger.receipts.length);
  assert.equal(ctx.through, ctx.data.cutoff - 1);
  const jobs = coverage(ctx.data);
  assert(
    jobs.every((r) => !r.missed && !r.duplicates && !r.failed),
    'Incomplete delivery',
  );
  const keys = new Set(jobs.map((r) => r.scanner + '/' + r.tf));
  assert(keys.size === jobs.length && ctx.jobs.every((j) => keys.has(j.s.scanner_id + '/' + j.s.tf)));
  assert.deepEqual(new Set(jobs.map((r) => r.tf)), new Set(frames));
  return { ctx, controls: loadControls(ctx.data), digest: await fingerprint(dir) };
}

async function extract(dir) {
  const { ctx, controls, digest } = await context(dir);
  const rows = inputs(ctx, controls);
  console.log({
    signals: rows.length,
    closed: controls.length,
    paths: rows.filter((r) => r.label?.path).length,
    wallets: ctx.reconciled,
    open: ctx.data.unfinished.length,
    earliest: ctx.data.start,
    end: ctx.data.cutoff,
  });
  writeFileSync(
    join(dir, 'decisions.json'),
    JSON.stringify({ digest, rows, start: ctx.data.start, end: ctx.data.cutoff }),
  );
}
if (import.meta.main && process.argv[2] === 'extract') await extract(process.argv[3]);

// Rank only requests already received at the decision clock. This is a
// capital priority, never a reservation or permission to fill a rejected order.
export function rankRequests(rows) {
  const ordered = [...rows].sort((a, b) => a.at - b.at || a.id - b.id);
  const recent = [],
    ranked = [];
  for (const [at, batch] of Map.groupBy(ordered, (x) => x.at)) {
    while (recent[0]?.at <= at - 1000) recent.shift();
    recent.push(...batch.filter((x) => x.status === 'scored' && !x.busy));
    const peers = recent.slice().sort((a, b) => b.priority - a.priority || a.id - b.id);
    for (const x of batch) {
      const rank = peers.indexOf(x) + 1;
      const tight = rank > 0 && x.available != null && x.available < sum(peers, (y) => y.cash);
      ranked.push({ ...x, rank: rank || null, contenders: rank ? peers.length : 0, tight });
    }
  }
  return ranked;
}

// The plan sees a forecast peak at receipt time. It never sees a realized peak or exit.
export function protection({
  status,
  preferred,
  pTP,
  pReverse,
  peakR,
  netUSD,
  rank,
  tight,
  priority,
  threshold,
}) {
  if (status !== 'scored' || preferred || !(priority < threshold) || netUSD >= 0 || pReverse <= pTP)
    return null;
  const crowded = tight && rank > 1;
  return {
    arm: Math.max(0.12, Math.min(0.75, peakR * (crowded ? 0.45 : 0.6))),
    keep: Math.max(0.45, Math.min(0.8, 0.4 + pReverse / 2 + (crowded ? 0.1 : 0))),
  };
}

export function observeRetreat(state, plan, book) {
  const { at, exchange, px, mid, value, stop, dir } = book;
  if (!(at >= exchange && at - exchange <= 1000 && Number.isFinite(value) && dir * (px - stop) > 0)) {
    state.prev = null;
    return false;
  }
  const prev = state.prev;
  if (prev && (exchange <= prev.exchange || at <= prev.at)) return false;
  if (
    !prev ||
    at - prev.at > 3000 ||
    exchange - prev.exchange > 3000 ||
    stop !== prev.stop ||
    value >= state.peak
  ) {
    state.peak = value;
    state.down = 0;
  } else if (value < prev.value && dir * (px - prev.px) < 0 && dir * (mid - prev.mid) < 0) {
    if (!state.down) state.start = prev.at;
    state.down++;
  } else state.down = 0;
  state.prev = book;
  return (
    state.down >= 2 &&
    at - state.start >= 2000 &&
    state.peak >= plan.arm &&
    value > 0 &&
    value <= state.peak * plan.keep
  );
}

// Secondary exploratory rule, specified AFTER examining the primary run.
export function runnerProtection(x) {
  const plan = protection(x);
  if (!plan || x.regime === 'trend') return null;
  return { ...plan, releaseAt: Math.max(0.5, x.peakR) };
}

export function protectPath(item, plan, events, usage) {
  const { p, cell, cfg, market, stops } = item;
  const unchanged = { candidate: cell.actual, stress: cell.actual, triggered: false };
  if (!plan) return unchanged;
  const until = Math.min(
    ...[...market.values()].map((m) => m.trigger),
    ...p.fills.filter((f) => !['funding', 'entry'].includes(f.reason)).map((f) => f.at),
  );
  const x = fresh(p),
    state = {};
  let last = p.entryAt,
    amend = 0,
    i = 1,
    order = null;
  for (let k = atOrAfter(events, p.entryAt); k < events.length && events[k].at < until; k++) {
    const e = events[k];
    if (e.kind === 'gap' || e.at - last > 3000) return { error: 'interrupted depth' };
    if (e.kind !== 'book' || e.book.exchangeAt < p.entryAt) continue;
    while (stops[amend]?.active_at <= e.at) x.sl = stops[amend++].stop;
    while (p.fills[i]?.at <= e.at) {
      const f = p.fills[i++];
      assert.equal(f.reason, 'funding');
      if (e.at < f.at + 10000) return { error: 'funding settlement' };
      x.realizedPnl += f.pnl;
    }
    const key = p.side + '/' + depthBookKey(e.book);
    const used = nativeUsed(e, p);
    assert(Number.isSafeInteger(used) && used >= 0);
    if (order) {
      if (x.sl !== order.position.sl) return { error: 'native amendment' };
      usage.set(key, used);
      for (const stress of [false, true]) {
        const name = stress ? 'stress' : 'base';
        if (order[name]) continue;
        settle(order, { x, item }, e.book, e.at, usage, stress);
        if (order.error) return { error: order.error };
        const f = order[name];
        if (!f) continue;
        const checked = priceExit(e.book, p.side, p.qty, e.at, 1000, f.used);
        assert(
          f.at === e.at &&
            f.exchange >= f.ready &&
            f.received >= f.ready &&
            f.used >= used &&
            checked.qty === p.qty &&
            near(f.price, checked.price * (1 - sign(p) * (stress ? 0.0005 : 0))) &&
            near(f.net, projected(x, f.price, f.at, cfg)),
        );
        if (sign(p) * (checked.price - x.sl) <= 0) return { error: 'native stop first' };
      }
      if (order.base && order.stress)
        return {
          candidate: order.base.net,
          stress: order.stress.net,
          triggerAt: order.trigger,
          triggered: true,
          base: order.base,
          adverse: order.stress,
        };
    }
    const q = priceExit(e.book, p.side, x.qtyOpen, e.at, 1000, used);
    if (q.error || q.qty !== x.qtyOpen) {
      state.prev = null;
      continue;
    }
    last = e.at;
    if (order) continue;
    const b = e.book;
    if (
      observeRetreat(state, plan, {
        at: e.at,
        exchange: b.exchangeAt,
        px: q.price,
        mid: (b.bids[0].price + b.asks[0].price) / 2,
        stop: x.sl,
        dir: sign(x),
        value: projected(x, q.price, e.at + cfg.latencyMs, cfg) / p.riskAmount,
      })
    ) {
      order = { key: 'quant', trigger: e.at, position: structuredClone(x) };
    }
    if (plan.releaseAt != null && state.peak >= plan.releaseAt) return unchanged;
  }
  if (order) return { error: 'native fill or exit intent before paired execution' };
  return until - last > 3000 ? { error: 'missing terminal depth' } : unchanged;
}

export function validatePrediction(x) {
  if (x.status !== 'scored') return;
  assert(
    x.fitN >= 250 &&
      x.calN === 360 &&
      x.fitEnd < x.calStart &&
      x.calStart < x.calEnd &&
      x.calEnd < x.fold &&
      x.lastExit < x.fold &&
      x.fold <= x.marketAt &&
      x.marketAt < x.at &&
      x.at - x.marketAt <= 20000 &&
      x.valid,
  );
  assert(
    [
      x.pTP,
      x.pReverse,
      x.priority,
      x.threshold,
      x.kelly,
      x.aligned,
      x.calibratedUp,
      x.knnUp,
      x.logisticUp,
    ].every((v) => Number.isFinite(v) && v >= 0 && v <= 1),
  );
  assert(
    [x.netUSD, x.tailUSD, x.peakR].every(Number.isFinite) &&
      x.peakR >= 0 &&
      x.tailUSD >= 0 &&
      x.preferred === x.priority >= x.threshold &&
      near(x.aligned, x.side === 'long' ? x.calibratedUp : 1 - x.calibratedUp),
  );
}
function validatedRequests(ctx, forecasts, rows) {
  const bySignal = new Map(forecasts.map((x) => [x.id, x]));
  assert(
    bySignal.size === ctx.jobs.length &&
      forecasts.length === bySignal.size &&
      rows.length === forecasts.length,
  );
  const jobs = rankRequests(
    rows.map((r, i) => {
      const f = bySignal.get(r.id),
        j = ctx.jobs[i];
      assert(f.at === r.at && j.at === f.at && j.s.id === r.id);
      const x = { ...r, ...f };
      assert(
        !['label', 'scanner', 'tf', 'side', 'policy', 'valid', 'source', 'action', 'available', 'busy'].some(
          (k) => Object.hasOwn(f, k),
        ),
      );
      validatePrediction(x);
      if (x.marketAt != null)
        assert(
          continuous(
            ctx.events.slice(atOrAfter(ctx.events, x.marketAt), atOrAfter(ctx.events, x.at)),
            x.marketAt,
            x.at,
          ),
          'Depth gap following market feature',
        );
      return x;
    }),
  );
  return jobs;
}

function scoreRows(ctx, controls, forecasts, rows, planner) {
  const jobs = validatedRequests(ctx, forecasts, rows);
  const byId = new Map(controls.map((x) => [x.cell.id, x]));
  const usage = new Map();
  const signals = new Map(ctx.jobs.map((j) => [j.s.id, j.s.action]));
  const pairs = [];
  for (const x of jobs) {
    x.action = signals.get(x.id);
    if (!x.label) continue;
    const item = byId.get(x.label.id);
    const { p, cell } = item;
    assert(
      groupKey(x) === groupKey(cell) &&
        cell.policy === x.policy &&
        cell.source === x.source &&
        near(x.label.actual, cell.actual),
    );
    const plan = planner(x);
    const outcome = protectPath(item, plan, ctx.events, usage);
    pairs.push({
      ...cell,
      signal: x.id,
      fees: p.fees,
      phase: x.phase,
      regime: x.regime ?? 'unscored',
      sl: cell.reason === 'sl',
      pathComplete: x.label.path != null,
      scored: x.status === 'scored',
      plan,
      eligible: !!plan,
      ...outcome,
    });
  }
  assert.equal(pairs.length, controls.length);
  return { jobs, pairs };
}

const wins = (xs, k) => xs.filter((x) => x[k] > 0).length;
const total = (xs, k) => (xs.length ? sum(xs, (x) => x[k]) : null);
const wr = (xs, k) => (xs.length ? (100 * wins(xs, k)) / xs.length : null);
const average = (xs, f) => (xs.length ? sum(xs, f) / xs.length : null);
export function metrics(group, signals) {
  const scored = group.filter((x) => x.scored),
    matched = scored.filter((x) => !x.error);
  const selected = matched.filter((x) => x.triggered);
  const test = matched.filter((x) => x.phase === 'test');
  const observations = signals.filter((x) => x.status === 'scored' && x.label);
  const paths = observations.filter((x) => x.label.path);
  return {
    signals: signals.length,
    forecasts: signals.filter((x) => x.status === 'scored').length,
    funded: signals.filter((x) => x.action === 'opened').length,
    capacity: signals.filter((x) => capitalRejection(x.action)).length,
    occupied: signals.filter((x) => x.action === 'ignored:already in position').length,
    closed: group.length,
    wins: wins(group, 'actual'),
    wr: wr(group, 'actual'),
    fees: total(group, 'fees'),
    net: total(group, 'actual'),
    sl: group.filter((x) => x.sl).length,
    scoredClosed: scored.length,
    monitored: scored.filter((x) => x.eligible).length,
    missing: scored.length - matched.length,
    paired: matched.length,
    triggered: selected.length,
    scannerWR: wr(matched, 'actual'),
    modelWR: wr(matched, 'candidate'),
    stressWR: wr(matched, 'stress'),
    scannerNet: total(matched, 'actual'),
    modelNet: total(matched, 'candidate'),
    stressNet: total(matched, 'stress'),
    stopsReplaced: selected.filter((x) => x.sl).length,
    winnersCut: selected.filter((x) => x.actual > 0 && Math.min(x.candidate, x.stress) < x.actual - 1e-8)
      .length,
    testPaired: test.length,
    testTriggers: test.filter((x) => x.triggered).length,
    testScannerWR: wr(test, 'actual'),
    testModelWR: wr(test, 'candidate'),
    testStressWR: wr(test, 'stress'),
    testScannerNet: total(test, 'actual'),
    testModelNet: total(test, 'candidate'),
    testStressNet: total(test, 'stress'),
    pathLabels: paths.length,
    tpBrier: average(observations, (x) => (x.pTP - x.label.tp) ** 2),
    reversalBrier: average(paths, (x) => (x.pReverse - x.label.path.reverse) ** 2),
    peakMAE: average(paths, (x) => Math.abs(x.peakR - x.label.path.peak)),
    netMAE: average(observations, (x) => Math.abs(x.netUSD - x.label.actual)),
  };
}
export function matrix(assigned, pairs, jobs) {
  const groups = Map.groupBy(pairs, groupKey),
    signals = Map.groupBy(jobs, groupKey);
  const result = assigned.flatMap(([scanner, tf]) =>
    sides.map((side) => {
      const k = groupKey({ scanner, tf, side });
      return { scanner, tf, side, ...metrics(groups.get(k) ?? [], signals.get(k) ?? []) };
    }),
  );
  assert(
    new Set(result.map(groupKey)).size === result.length &&
      sum(result, (x) => x.closed) === pairs.length &&
      sum(result, (x) => x.signals) === jobs.length,
  );
  return result;
}
export function review(pairs) {
  return [...Map.groupBy(pairs, scope).values()].map((xs) => {
    const { scanner, tf, side, source, policy, model } = xs[0];
    const matched = xs.filter((x) => x.scored && !x.error);
    // Review the paired paths only. Changing the allocation of later native
    // entries would still require a full re-funded account replay.
    const continuityCertified =
      matched.length === xs.length && matched.every((x) => x.pathComplete && !x.error);
    const a = assessRetreat(matched, xs.length, continuityCertified);
    return {
      scanner,
      tf,
      side,
      source,
      policy,
      model,
      closed: xs.length,
      matched: a.controls,
      triggers: a.triggers,
      coverage: a.coverage,
      days: a.entryDays,
      net: a.actualNet,
      modelNet: a.candidateNet,
      stressNet: a.stressNet,
      winCuts: a.winnersCut,
      stressCuts: a.stressWinnersCut,
      reviewReady: a.reviewReady,
      blockers: a.blockers.join(' | '),
      action: a.paperAction,
    };
  });
}
function publicSignal(x) {
  return {
    scanner: x.scanner,
    tf: x.tf,
    side: x.side,
    id: x.id,
    at: x.at,
    action: x.action,
    phase: x.phase,
    status: x.status,
    fitN: x.fitN,
    fitEnd: x.fitEnd,
    calStart: x.calStart,
    calEnd: x.calEnd,
    fold: x.fold,
    marketAt: x.marketAt,
    regime: x.regime,
    knnUp: x.knnUp,
    logisticUp: x.logisticUp,
    calibratedUp: x.calibratedUp,
    aligned: x.aligned,
    lastExit: x.lastExit,
    priorN: x.priorN,
    pathN: x.pathN,
    exactN: x.exactN,
    pTP: x.pTP,
    pReverse: x.pReverse,
    peakR: x.peakR,
    netUSD: x.netUSD,
    tailUSD: x.tailUSD,
    kelly: x.kelly,
    threshold: x.threshold,
    priority: x.priority,
    preferred: x.preferred,
    rank: x.rank,
    contenders: x.contenders,
    tight: x.tight,
    policy: x.policy,
    source: x.source,
    position: x.label?.id,
    actualNet: x.label?.actual,
    firstTP: x.label?.tp,
    peakObserved: x.label?.path?.peak,
    reversed: x.label?.path?.reverse,
  };
}
async function modelInputs(dir) {
  const { ctx, controls, digest } = await context(dir);
  const read = (name) => JSON.parse(readFileSync(join(dir, name + '.json'), 'utf8'));
  const input = read('decisions'),
    model = read('forecasts');
  assert(input.digest === digest && model.digest === digest);
  assert.deepEqual(input.rows, inputs(ctx, controls));
  assert(
    model.forecasts.every((f) =>
      f.at < model.split
        ? f.phase === 'walk' && f.fold < model.split
        : f.phase === 'test' && f.fold === model.split,
    ),
  );
  return { ctx, controls, digest, model, input };
}

// Never expose the eventual trade outcome to a decision function.
export async function policyWindow(dir) {
  const { ctx, controls, digest, model, input } = await modelInputs(dir);
  const requests = validatedRequests(ctx, model.forecasts, input.rows).map(({ label, ...x }) => x);
  return { ctx, controls, digest, split: model.split, requests };
}

async function report(dir, out) {
  const { ctx, controls, digest, model, input } = await modelInputs(dir);
  for (const [name, planner] of [
    ['primary', protection],
    ['runner', runnerProtection],
  ]) {
    const { jobs, pairs } = scoreRows(ctx, controls, model.forecasts, input.rows, planner);
    publish(ctx, digest, model, jobs, pairs, name === 'primary' ? out : join(out, name), name);
  }
}
function publish(ctx, digest, model, jobs, pairs, out, name) {
  const breakdown = matrix(ctx.data.assigned, pairs, jobs);
  const groups = ['all', ...frames].flatMap((tf) =>
    ['all', ...sides].map((side) => {
      const ok = (x) => (side === 'all' || x.side === side) && (tf === 'all' || x.tf === tf);
      return { tf, side, ...metrics(pairs.filter(ok), jobs.filter(ok)) };
    }),
  );
  const slices = [];
  for (const [category, fn] of [
    ['phase', (x) => x.phase],
    ['regime', (x) => x.regime ?? 'unscored'],
    ['priority', (x) => (x.status === 'scored' ? (x.preferred ? 'preferred' : 'ordinary') : 'unscored')],
    ['contention', (x) => (x.contenders > 1 ? (x.rank === 1 ? 'first' : 'other') : 'no contest')],
  ]) {
    for (const [name, g] of Map.groupBy(jobs, fn)) {
      const ids = new Set(g.map((x) => x.id));
      slices.push({
        category,
        name,
        ...metrics(
          pairs.filter((p) => ids.has(p.signal)),
          g,
        ),
      });
    }
  }
  const gates = review(pairs);
  const summary = {
    name,
    digest,
    start: ctx.data.start,
    cut: ctx.data.cutoff,
    split: model.split,
    checks: ctx.reconciled,
    scans: sum(coverage(ctx.data), (x) => x.delivered),
    scanners: new Set(jobs.map((x) => x.scanner)).size,
    assignedScanners: new Set(ctx.data.assigned.map((x) => x[0])).size,
    assignments: ctx.data.assigned.length,
    cells: breakdown.length,
    policies: gates.length,
    ready: gates.filter((x) => x.reviewReady).length,
    competing: jobs.filter((x) => x.contenders > 1).length,
    open: ctx.data.unfinished.length,
    groups,
    breakdown,
    slices,
  };
  mkdirSync(out, { recursive: true });
  csv(join(out, 'all-cells.csv'), breakdown);
  csv(join(out, 'timeframes.csv'), groups);
  csv(join(out, 'slices.csv'), slices);
  csv(join(out, 'release-check.csv'), gates);
  csv(join(out, 'signals.csv'), jobs.map(publicSignal));
  csv(
    join(out, 'paired.csv'),
    pairs.map((x) => ({
      scanner: x.scanner,
      tf: x.tf,
      side: x.side,
      id: x.id,
      signal: x.signal,
      phase: x.phase,
      reason: x.reason,
      entryAt: x.entryAt,
      exitAt: x.exitAt,
      actual: x.actual,
      fees: x.fees,
      scored: x.scored,
      monitor: x.eligible,
      arm: x.plan?.arm,
      keep: x.plan?.keep,
      missing: x.error,
      triggerAt: x.triggerAt,
      triggered: x.triggered,
      candidate: x.scored ? x.candidate : null,
      stress: x.scored ? x.stress : null,
      baseAt: x.base?.at,
      basePrice: x.base?.price,
      baseFee: x.base?.fee,
      baseQty: x.base?.qty,
      baseUsed: x.base?.used,
      stressAt: x.adverse?.at,
      stressPrice: x.adverse?.price,
      stressFee: x.adverse?.fee,
      stressUsed: x.adverse?.used,
    })),
  );
  writeFileSync(join(out, 'summary.json'), JSON.stringify(summary));
  console.log({ ...summary, breakdown: undefined, groups: undefined, slices: undefined }, groups[0]);
}
if (import.meta.main && process.argv[2] === 'report') await report(process.argv[3], process.argv[4]);
