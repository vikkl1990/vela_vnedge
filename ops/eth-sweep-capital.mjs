// Offline ETH Paper replay. Changes to routing or exits never feed the scanner.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { policyWindow, runnerProtection, observeRetreat } from './eth-policy12.mjs';
import { candleIndex, patterns, windowAt } from './eth-playbook.mjs';
import { fresh, near, net, sign, loadControls } from './eth-exit-controls.mjs';
import { projected, settle } from './eth-exit-study.mjs';
import { frameMs, scope } from './eth-combined.mjs';
import { csv } from './eth-combined-report.mjs';
import { cashAt, pendingAt, atOrAfter, simulateOrder } from './eth-margin-study.mjs';
import { capitalRejection } from './eth-five-capital.mjs';
import { sizeAt } from './eth-reversal-study.mjs';
import { priceExit } from '../server/src/paper/exitExecution.ts';
import { fillExit, feeFor } from '../server/src/paper/logic.ts';
import { depthBookKey } from '../server/src/paper/depthLiquidity.ts';
import { assessRetreat } from '../server/src/research/retreatEvidence.ts';
import { minimumTicket, reserveDecision } from '../server/src/research/ethMarginReserve.ts';

const fast = { '1m': '1m', '3m': '1m', '5m': '1m', '15m': '3m', '30m': '5m' };
const opp = (side) => (side === 'long' ? 'short' : 'long');
const slot = (p) => [p.scanner_id, p.tf, p.side].join('/');
const sum = (a, fn) => a.reduce((n, x) => n + fn(x), 0);
const pnl = (p) => sum(p.receipts, (f) => f.pnl - f.fee);
const qty = (p) =>
  sum(p.receipts, (f) => (f.reason === 'funding' ? 0 : f.reason === 'entry' ? f.qty : -f.qty));
const closed = (p) => qty(p) === 0;
const eps = 1e-8;
export const variants = [
  'scanner',
  'sweep',
  'winner',
  'capital',
  'sweep+winner',
  'sweep+capital',
  'winner+capital',
  'sweep+winner+capital',
];

// Index only fully received, consecutive, closed candles. The next frame
// never repairs a late input in an earlier decision.
export function sweeps(raw) {
  const bars = candleIndex(raw);
  const byBar = new Map();
  for (const [key, b] of bars) {
    const tf = key.split('/')[0];
    if (!fast[tf]) continue;
    const window = windowAt(bars, tf, b.time, Infinity);
    if (!window) continue;
    const seen = Math.max(...window.map((x) => x.received));
    const side = ['long', 'short'].find((side) => patterns(window, side, b.close).sweepReclaim);
    byBar.set(key, { tf, time: b.time, seen, side: side ?? 'none' });
  }
  const read = (tf, at) => {
    const step = frameMs(tf);
    const x = byBar.get(tf + '/' + (Math.floor(at / step) * step - step));
    return x && x.seen < at ? x : null;
  };
  return {
    read,
    entry(s, at) {
      const own = byBar.get(s.tf + '/' + s.bar_time);
      if (!own || own.seen >= at || s.bar_time + frameMs(s.tf) > at) return 'unknown';
      const lower = read(fast[s.tf], at);
      if (own.side !== 'none' && lower && lower.side !== 'none' && lower.side !== own.side) return 'mixed';
      const side = own.side === 'none' ? lower?.side : own.side;
      if (!side) return 'unknown';
      return side === 'none' ? 'none' : side === s.side ? 'aligned' : 'opposed';
    },
  };
}

export function decideExit(state, rule, sample) {
  const { model, sweep, entryTag, side, entryAt } = rule;
  const reversal = observeRetreat(state, { arm: 0.25, keep: 0.5 }, sample);
  const level = state.peak;
  if (!state.prev || !Number.isFinite(level)) return;
  // Keep strong runners with the scanner once the release level trades.
  if (level >= (model?.releaseAt ?? 0.75)) state.released = true;
  if (state.released || !reversal) return;
  // A previously known bar, or a pivot back-drawn before the entry, cannot trigger a close.
  if (sweep && sweep.side === opp(side) && sweep.time >= entryAt && sweep.seen < sample.at)
    return 'opposing sweep';
  if (model && entryTag !== 'aligned' && level >= model.arm && sample.value <= level * model.keep)
    return 'winner protection';
}

// Record additional market consumption against the exact same immutable
// snapshot wherever it appears in the tape, also across independent slots.
export function bookIndex(events) {
  const index = new Map();
  for (const e of events)
    if (e.kind === 'book') {
      const k = depthBookKey(e.book);
      const group = index.get(k) ?? [];
      group.push(e);
      index.set(k, group);
    }
  return index;
}
export function consume(index, e, side, n) {
  const field = side === 'long' ? 'bidUsed' : 'askUsed';
  const matches = index.get(depthBookKey(e.book));
  assert(matches?.includes(e) && Number.isSafeInteger(n) && n > 0);
  for (const t of matches) t[field] += n;
}
export function protectedReceipts(item, original, options, ctx) {
  const { p, stops, cfg } = item;
  const { atEnd, tag, useSweep, model, stress } = options;
  const x = fresh(p),
    state = {};
  const until = Math.min(
    atEnd,
    ...(ctx.intents.get(p.id) ?? [Infinity]),
    ...original.receipts.filter((f) => !['entry', 'funding'].includes(f.reason)).map((f) => f.at),
  );
  const unchanged = { position: original };
  if (!useSweep && !model) return unchanged;
  let last = x.entryAt,
    amend = 0,
    cursor = 1,
    order,
    trigger;
  const gap = (error) => ({ ...unchanged, error });
  const mode = stress ? 'stress' : 'base';
  for (let k = atOrAfter(ctx.events, x.entryAt); k < ctx.events.length && ctx.events[k].at < until; k++) {
    const e = ctx.events[k];
    if (e.kind === 'gap' || e.at - last > 3000) return gap('interrupted depth');
    while (stops[amend]?.active_at <= e.at) x.sl = stops[amend++].stop;
    if (e.kind === 'trade') {
      if (e.trade.timeMs >= x.entryAt && sign(p) * (e.trade.price - x.sl) <= 0) return unchanged;
      continue;
    }
    if (e.book.exchangeAt < x.entryAt) continue;
    const receipts = original.receipts;
    while (receipts[cursor]?.at <= e.at) {
      const f = receipts[cursor++];
      assert.equal(f.reason, 'funding');
      if (e.at < f.at + 10000) return gap('funding pending');
      x.realizedPnl += f.pnl;
    }
    const used = p.side === 'long' ? e.bidUsed : e.askUsed;
    const q = priceExit(e.book, p.side, p.qty, e.at, 1000, used);
    if (q.error || q.qty !== p.qty) {
      state.prev = null;
      continue;
    }
    last = e.at;
    if (sign(p) * (q.price - x.sl) <= 0) return unchanged;
    if (order) {
      if (x.sl !== order.position.sl) return gap('amendment pending');
      const usage = new Map([[p.side + '/' + depthBookKey(e.book), used]]);
      settle(order, { x, item }, e.book, e.at, usage, stress);
      if (order.error) return gap(order.error);
      const f = order[mode];
      if (!f) continue;
      if (sign(p) * (f.price - x.sl) <= 0) return gap('stop priority');
      assert(f.used === used && f.exchange >= f.ready && f.received >= f.ready && f.qty === x.qtyOpen);
      const fill = fillExit(x, f.price, f.qty, 'be', f.at, cfg, 'depth');
      assert(near(net(x), f.net) && near(fill.fee, f.fee) && !x.qtyOpen);
      consume(ctx.index, e, p.side, f.qty);
      const position = {
        ...original,
        receipts: [...receipts.slice(0, cursor), fill],
      };
      assert(near(pnl(position), f.net) && closed(position));
      return { position, trigger, triggerAt: order.trigger, fill: f };
    }
    const rule = {
      entryAt: x.entryAt,
      model,
      side: p.side,
      entryTag: useSweep ? tag : 'none',
      sweep: useSweep ? ctx.sweeps.read(fast[p.tf], e.at) : null,
    };
    trigger = decideExit(state, rule, {
      at: e.at,
      exchange: e.book.exchangeAt,
      dir: sign(p),
      px: q.price,
      mid: (e.book.bids[0].price + e.book.asks[0].price) / 2,
      stop: x.sl,
      value: projected(x, q.price, e.at + cfg.latencyMs, cfg) / p.riskAmount,
    });
    if (state.released) return unchanged;
    if (trigger) order = { key: 'protect', trigger: e.at, position: structuredClone(x) };
  }
  if (order) return gap('native action or cutoff during delay');
  return until - last > 3000 ? gap('terminal depth missing') : unchanged;
}

// A reserve can defer a marginal ticket only after a real eligible request
// from the underserved side. No waiting period, no netting opposite trades.
export function reserve(b, s, ticket, twin, prior, at, aligned) {
  if (!prior || prior.at >= at || prior.at < at - 60000 || prior.side === s.side || aligned) return false;
  return reserveDecision('majority', b, s.side, ticket.cash, twin.cash).reason === 'reserve';
}
export function riskCheck(ctx, j, b, at, price) {
  const { s, ticket, policy } = j,
    r = policy.risk;
  if (
    !ticket ||
    !policy.paper.ethScannerPaper?.independentSides ||
    s.symbol !== 'ETHUSD' ||
    s.source !== 'alert' ||
    s.scanner_id.includes('machine-learning-rsi') ||
    j.leverage !== 5
  )
    return 'source or bounds';
  if (b.held.some((p) => slot(p) === slot(s))) return 'slot';
  if (
    ctx.snap.halts.some((h) => h.at <= at && (!h.reset_at || at < h.reset_at)) ||
    (r.maxPositionsTotal && b.held.length >= r.maxPositionsTotal) ||
    (r.maxPositionsPerSymbol && b.held.length >= r.maxPositionsPerSymbol) ||
    (r.perScannerMaxPositions &&
      b.held.filter((p) => p.scanner_id === s.scanner_id).length >= r.perScannerMaxPositions)
  )
    return 'position cap';
  const size = sizeAt(j, price, Math.min(b.wallet, b.equity));
  if (
    !size ||
    size.qty !== ticket.qty ||
    size.marginLeverage !== j.leverage ||
    size.margin < 50 ||
    size.margin > 100
  )
    return 'risk size';
  const capital = Math.max(ctx.base, policy.paper.initialEquity);
  if (
    !r.enabled ||
    (b.margin + size.margin) * 5 > b.equity * policy.sizing.maxLeverage ||
    [r.maxDailyLossPct, r.maxWeeklyLossPct].some((p) => p && b.equity <= capital * (1 - p / 100))
  )
    return 'account risk';
  if (
    at >= s.bar_time + frameMs(s.tf) + (policy.paper.maxSignalAgeSec || 60) * 1000 ||
    s.bar_time + frameMs(s.tf) > j.at
  )
    return 'age';
}

export async function load(dir) {
  const { ctx, digest, split, requests } = await policyWindow(dir);
  const input = (name) => readFileSync(join(dir, name));
  const live = JSON.parse(gunzipSync(input('verified.gz')));
  assert(live.live && live.start === ctx.ledger.start && live.cutoff >= ctx.ledger.end);
  const verified = new Map(loadControls(live).map((x) => [x.p.id, x]));
  for (const p of ctx.ledger.positions) {
    if (p.entry_at < ctx.ledger.start) continue;
    const item = verified.get(p.id);
    assert(
      item?.cell.verified &&
        item.cell.policy === p.policy_id &&
        item.p.qty === p.qty &&
        item.p.entryAt === p.entry_at &&
        near(item.p.entryPrice, p.entry_price),
    );
    const key = (f) => [f.reason, f.qty, f.price, f.pnl, f.fee, f.at];
    assert.deepEqual(p.receipts.map(key), item.p.fills.filter((f) => f.at < ctx.ledger.end).map(key));
  }
  const tape = input('candles.gz');
  const obs = sweeps(
    gunzipSync(tape)
      .toString()
      .trim()
      .split('\n')
      .map((x) => JSON.parse(x)),
  );
  const ranked = new Map(requests.map((x) => [x.id, x]));
  const jobs = ctx.jobs.map((j) => {
    const score = ranked.get(j.s.id);
    assert(score && score.at === j.at && !('label' in score));
    return { ...j, score, tag: obs.entry(j.s, j.at) };
  });
  const intents = new Map();
  for (const t of live.paper_exit_intents) {
    if (t.trigger_at >= ctx.ledger.end) continue;
    if (!intents.has(t.position_id)) intents.set(t.position_id, []);
    intents.get(t.position_id).push(t.trigger_at);
  }
  const events = ctx.events.map((e) =>
    e.kind === 'book' ? { ...e, baseAsk: e.askUsed, baseBid: e.bidUsed } : e,
  );
  const barDigest = createHash('sha256').update(tape).digest('hex');
  return {
    ...ctx,
    jobs,
    events,
    index: bookIndex(events),
    sweeps: obs,
    intents,
    verified,
    digest,
    barDigest,
    split,
  };
}

function reserveAdditional(ctx, position) {
  for (const f of position.receipts) {
    if (f.reason === 'funding' || f.liquidity === 'maker') continue;
    const k = atOrAfter(ctx.events, f.at);
    const e = ctx.events.slice(k, atOrAfter(ctx.events, f.at + 1)).find((e) => e.kind === 'book');
    assert(e);
    consume(ctx.index, e, f.reason === 'entry' ? opp(position.side) : position.side, f.qty);
  }
}
export function simulate(raw, variant, stress, start = raw.ledger.start, endAt = raw.ledger.end) {
  assert(variants.includes(variant));
  const S = variant.includes('sweep'),
    W = variant.includes('winner'),
    C = variant.includes('capital');
  assert(raw.ledger.start <= start && start < endAt && endAt <= raw.ledger.end);
  const originalLedger = {
    ...raw.ledger,
    end: endAt,
    positions: raw.ledger.positions
      .filter((p) => p.entry_at < endAt)
      .map((p) => ({ ...p, receipts: p.receipts.filter((f) => f.at < endAt) })),
  };
  const ledger = {
    ...originalLedger,
    positions: [...originalLedger.positions],
  };
  const ctx = { ...raw, ledger };
  const lo = atOrAfter(ctx.events, start),
    hi = atOrAfter(ctx.events, endAt);
  for (let i = lo; i < hi; i++) {
    const e = ctx.events[i];
    if (e.kind === 'book') {
      e.askUsed = e.baseAsk;
      e.bidUsed = e.baseBid;
    }
  }
  const omit = new Set(),
    extra = [],
    rows = [],
    demand = {};
  const slotIndex = new Map(ledger.positions.map((p, i) => [p.id, i]));
  let halted = '',
    unresolved = 0;
  for (const job of ctx.jobs) {
    const { at, s, info, ticket, score, tag } = job;
    if (at < start || at >= endAt) continue;
    const native = job.native && originalLedger.positions[slotIndex.get(job.native.id)];
    const entry = native?.entry_at,
      actual = native && closed(native) ? pnl(native) : null;
    const row = {
      signal: s.id,
      at,
      scanner: s.scanner_id,
      tf: s.tf,
      side: s.side,
      source: score.source,
      policy: score.policy,
      model: 'coordinated-depth-v1',
      tag,
      phase: score.phase,
      regime: score.regime ?? 'unscored',
      scored: score.status === 'scored',
      action: s.action,
      nativeId: native?.id ?? null,
      entryAt: entry ?? null,
      exitAt: actual != null ? native.receipts.at(-1).at : null,
      actual,
      sl: actual != null && native.receipts.at(-1).reason === 'sl',
      risk: native ? ctx.verified.get(native.id).p.riskAmount : null,
      decision: 'unchanged',
      result: actual,
      position: native,
      trigger: null,
      error: null,
      fill: null,
      triggerAt: null,
      free: null,
    };
    rows.push(row);
    if (halted) {
      row.decision = 'incomplete capital path';
      row.result = null;
      row.position = null;
      continue;
    }
    const b = cashAt(ledger, ctx.base, at, info.quote.markPrice ?? job.signalPrice, omit, extra);
    const reserved = pendingAt(ctx, at, omit, b);
    assert(reserved && ticket && ticket.margin >= 50 && ticket.margin <= 100);
    row.free = b.available;
    if (variant === 'scanner') continue;
    const other = opp(s.side);
    if (native) {
      const original = cashAt(originalLedger, ctx.base, at, info.quote.markPrice ?? job.signalPrice);
      assert(pendingAt(raw, at, new Set(), original));
      const twin = minimumTicket(
        other === 'long' ? info.quote.bestAsk : info.quote.bestBid,
        info.market.contractValue,
        job.leverage,
        job.policy.paper,
      );
      const busy = b.held.some((x) => slot(x) === slot(s) && x.id < 0);
      const displaced = b.available + eps < ticket.cash && b.available + eps < original.available;
      const hold = C && reserve(b, s, ticket, twin, demand[other], at, S && tag === 'aligned');
      if (busy || displaced || hold) {
        row.decision = busy ? 'displaced slot' : displaced ? 'displaced cash' : 'reserve for opposite';
        omit.add(s.id);
        row.position = null;
        row.result = null;
        continue;
      }
      if (S || W) {
        const item = ctx.verified.get(native.id);
        const model = W ? runnerProtection(score) : null;
        const change = protectedReceipts(
          item,
          native,
          { useSweep: S, model, tag, stress, atEnd: ledger.end },
          ctx,
        );
        if (change.error) {
          row.error = change.error;
          row.decision = 'fallback to scanner';
        }
        if (change.trigger) {
          Object.assign(row, change);
          row.decision = 'protect';
          row.result = pnl(row.position);
          ledger.positions[slotIndex.get(native.id)] = row.position;
        }
      }
      continue;
    }
    if (!C || !capitalRejection(s.action)) continue;
    const j = { ...job, until: at + frameMs(s.tf) };
    const veto = riskCheck(ctx, j, b, at, j.signalPrice);
    if (!score.valid || veto) {
      row.decision = veto ?? 'quote';
      continue;
    }

    if (b.available + eps < ticket.cash) {
      demand[s.side] = { at, side: s.side };
      row.decision = 'unfunded';
      continue;
    }
    // No hypothetical entry without additional settled collateral. Never
    // spend a reservation twice or override any independent slot limit.
    const ref = cashAt(originalLedger, ctx.base, at, info.quote.markPrice ?? job.signalPrice);
    assert(pendingAt(raw, at, new Set(), ref));
    if (ref.available + eps >= ticket.cash || b.available <= ref.available + eps) {
      row.decision = 'no incremental collateral';
      continue;
    }
    if (b[s.side] >= b[other] && !(S && tag === 'aligned')) {
      row.decision = 'already dominant';
      continue;
    }
    if (
      extra.some((p) => p.receipts.at(-1).at >= at) ||
      ctx.pending.some((x) => x.at <= at && x.end >= at && !omit.has(x.id))
    ) {
      row.decision = 'outstanding reservation';
      continue;
    }
    if (j.until + 11000 >= ledger.end) {
      row.decision = 'censored';
      continue;
    }
    const candidate = simulateOrder(j, b, ctx, stress, omit, extra);
    if (candidate.error) {
      row.decision = candidate.error;
      if (candidate.freeze) {
        halted = candidate.error;
        unresolved++;
        row.error = candidate.error;
        row.failure = candidate.detail;
      }
      continue;
    }
    const arrival = cashAt(ledger, ctx.base, candidate.entry_at, candidate.entry_price, omit, extra);
    assert(pendingAt(ctx, candidate.entry_at, omit, arrival));
    const rejected = riskCheck(ctx, j, arrival, candidate.entry_at, candidate.entry_price);
    if (rejected) {
      row.decision = 'arrival ' + rejected;
      continue;
    }
    reserveAdditional(ctx, candidate);
    extra.push(candidate);
    row.position = candidate;
    row.result = pnl(candidate);
    row.decision = 'additional';
  }
  const account = [...ledger.positions.filter((p) => !omit.has(p.signal_id)), ...extra];
  const bySignal = new Map(rows.map((r) => [r.signal, r]));
  for (const p of account) {
    if (halted || p.entry_at < start || !bySignal.has(p.signal_id)) continue;
    const b = cashAt(ledger, ctx.base, p.entry_at + 1, p.entry_price, omit, extra);
    if (b.margin > b.wallet + Math.min(0, b.unrealized) + eps) halted ||= 'margin deficit';
    if (b.held.filter((t) => slot(t) === slot(p)).length > 1) halted ||= 'duplicate slot';
    const cfg = ctx.byId.get(p.signal_id).policy;
    if (
      cfg.risk.perScannerMaxPositions &&
      b.held.filter((t) => t.scanner_id === p.scanner_id).length > cfg.risk.perScannerMaxPositions
    )
      halted ||= 'scanner cap';
    if (b.margin * 5 > b.equity * cfg.sizing.maxLeverage + eps) halted ||= 'leverage cap';
    assert(bySignal.get(p.signal_id)?.position === p);
  }
  let end;
  for (let i = hi - 1; i >= lo; i--)
    if (ctx.events[i].kind === 'book') {
      end = ctx.events[i];
      break;
    }
  if (!end || ledger.end - end.at > 3000) halted ||= 'no final mark';
  const marked = (positions) =>
    sum(positions, (p) => {
      const n = qty(p);
      if (!n) return pnl(p);
      const px = p.side === 'long' ? end.book.bids[0].price : end.book.asks[0].price;
      return (
        pnl(p) +
        sign(p) * (px - p.entry_price) * p.contract_value * n -
        feeFor(px, n, p.contract_value, ctx.jobs[0].policy.paper)
      );
    });
  const delta = halted ? null : marked(account) - marked(originalLedger.positions);
  assert(rows.length === ctx.jobs.filter((j) => j.at >= start && j.at < endAt).length);
  return { variant, stress, start, endAt, rows, delta, halted, unresolved };
}

const percent = (xs) => (xs.length ? (100 * xs.filter((v) => v > 0).length) / xs.length : null);
const total = (xs) => (xs.length ? sum(xs, (x) => x) : null);
const finite = (x) => Number.isFinite(x);
export function metrics(rows, halted = '') {
  const native = rows.filter((r) => finite(r.actual)),
    candidate = rows.filter((r) => finite(r.result));
  const actual = native.map((r) => r.actual),
    values = candidate.map((r) => r.result);
  const displaced = native.filter((r) => !r.position);
  const common = native.filter((r) => finite(r.result));
  const result = {
    signals: rows.length,
    sweepAligned: rows.filter((x) => x.tag === 'aligned').length,
    capacity: rows.filter((r) => capitalRejection(r.action)).length,
    scannerClosed: native.length,
    scannerWR: percent(actual),
    scannerNet: total(actual),
    scannerSL: native.filter((x) => x.sl).length,
    gaps: rows.filter((x) => x.error).length,
    status: halted || 'complete',
  };
  const measured = {
    closed: values.length,
    wins: values.filter((v) => v > 0).length,
    wr: percent(values),
    net: total(values),
    fees: values.length ? sum(candidate, (r) => sum(r.position.receipts, (f) => f.fee)) : null,
    sl: candidate.filter((r) => r.position.receipts.at(-1).reason === 'sl').length,
    delta: !values.length && !actual.length ? null : (total(values) ?? 0) - (total(actual) ?? 0),
    additional: rows.filter((r) => r.decision === 'additional').length,
    additionalNet: sum(
      rows.filter((r) => r.decision === 'additional'),
      (r) => r.result,
    ),
    displaced: displaced.length,
    displacedNet: sum(displaced, (r) => r.actual),
    displacedWins: displaced.filter((r) => r.actual > 0).length,
    protected: rows.filter((r) => r.trigger).length,
    open: rows.filter((r) => r.position && !closed(r.position)).length,
    winnersCut: common.filter((r) => r.actual > 0 && r.result + eps < r.actual).length,
    winnersLost: common.filter((r) => r.actual > 0 && r.result <= 0).length,
    saved: common.filter((r) => r.actual <= 0 && r.result > 0).length,
    stopsToWin: common.filter((r) => r.sl && r.actual <= 0 && r.result > 0).length,
  };
  if (halted) for (const k of Object.keys(measured)) measured[k] = null;
  return { ...result, ...measured };
}
export function assess(base, stress) {
  assert.equal(base.variant, stress.variant);
  const right = new Map(stress.rows.map((x) => [x.signal, x]));
  return [...Map.groupBy(base.rows, scope).values()].map((group) => {
    const all = group.filter((r) => finite(r.actual));
    const pairs = all.flatMap((r) => {
      const b = right.get(r.signal);
      assert(b && b.nativeId === r.nativeId && b.actual === r.actual);
      if (
        base.halted ||
        stress.halted ||
        r.error ||
        b.error ||
        !finite(r.result) ||
        !finite(b.result) ||
        r.trigger !== b.trigger
      )
        return [];
      return [
        {
          ...r,
          id: r.nativeId,
          candidate: r.result,
          stress: b.result,
          triggered: !!r.trigger,
        },
      ];
    });
    const a = assessRetreat(pairs, all.length, all.length > 0 && pairs.length === all.length);
    const { scanner, tf, side, source, policy, model } = group[0];
    const blockers = [...a.blockers];
    if (base.halted || stress.halted) blockers.push('unresolved account path');
    if (base.variant.includes('capital')) blockers.push('requires separate portfolio qualification');
    if (pairs.some((r) => !r.scored) && base.variant.includes('winner'))
      blockers.push('incomplete model coverage');
    return {
      variant: base.variant,
      scanner,
      tf,
      side,
      source,
      policy,
      model,
      closed: all.length,
      matched: pairs.length,
      coverage: a.coverage,
      days: a.entryDays,
      triggers: a.triggers,
      actual: a.actualNet,
      net: a.candidateNet,
      stress: a.stressNet,
      winnersCut: a.winnersCut,
      stressCuts: a.stressWinnersCut,
      ready: a.reviewReady && blockers.length === 0,
      blockers: blockers.join(' | '),
      action: a.paperAction,
    };
  });
}
const metadata = (g) => ({
  variant: g.variant,
  stress: g.stress,
  start: g.start,
  end: g.endAt,
});
function detail(g) {
  return g.rows.map((r) => ({
    ...metadata(g),
    signal: r.signal,
    at: r.at,
    scanner: r.scanner,
    tf: r.tf,
    side: r.side,
    sweep: r.tag,
    source: r.source,
    policy: r.policy,
    phase: r.phase,
    regime: r.regime,
    scored: r.scored,
    original: r.action,
    actual: r.actual,
    available: r.free,
    decision: r.decision,
    trigger: r.trigger,
    triggerAt: r.triggerAt,
    price: r.fill?.price,
    qty: r.fill?.qty,
    ready: r.fill?.ready,
    exchange: r.fill?.exchange,
    used: r.fill?.used,
    firstFill: r.position?.entry_at,
    lastFill: r.position?.receipts.at(-1).at,
    net: g.halted ? null : r.result,
    fee: g.halted ? null : r.position ? sum(r.position.receipts, (f) => f.fee) : null,
    error: r.error,
    gapAt: r.failure?.gapAt,
    cause: r.failure?.cause,
  }));
}
function partitions(ctx, g, name) {
  const res = [];
  for (const [scanner, tf] of [
    ['All', 'All'],
    ...Object.keys(fast).map((tf) => ['All', tf]),
    ...ctx.data.assigned,
  ]) {
    const frame = g.rows.filter(
      (r) => (scanner === 'All' || r.scanner === scanner) && (tf === 'All' || r.tf === tf),
    );
    for (const side of scanner === 'All' ? ['All', 'long', 'short'] : ['long', 'short']) {
      const rows = frame.filter((r) => side === 'All' || r.side === side);
      res.push({
        window: name,
        variant: g.variant,
        stress: g.stress,
        scanner,
        tf,
        side,
        ...metrics(rows, g.halted),
        markedDelta: scanner === 'All' && tf === 'All' && side === 'All' ? g.delta : null,
      });
    }
  }
  return res;
}
function observations(ctx, g) {
  const cells = [];
  for (const [scanner, tf] of [
    ['All', 'All'],
    ...Object.keys(fast).map((tf) => ['All', tf]),
    ...ctx.data.assigned,
  ]) {
    for (const side of ['All', 'long', 'short'])
      for (const tag of ['aligned', 'opposed', 'none', 'mixed', 'unknown']) {
        const a = g.rows.filter(
          (r) =>
            (scanner === 'All' || r.scanner === scanner) &&
            (tf === 'All' || r.tf === tf) &&
            (side === 'All' || side === r.side) &&
            tag === r.tag,
        );
        const b = a.filter((r) => finite(r.actual));
        cells.push({
          scanner,
          tf,
          side,
          tag,
          signals: a.length,
          blocked: a.filter((r) => capitalRejection(r.action)).length,
          closed: b.length,
          wr: percent(b.map((r) => r.actual)),
          net: total(b.map((r) => r.actual)),
          fees: b.length ? sum(b, (r) => sum(r.position.receipts, (f) => f.fee)) : null,
          stops: b.filter((r) => r.sl).length,
        });
      }
  }
  return cells;
}
// Keep the experimental decisions inside the entry hour. Then follow an
// unchanged position to its actual terminal receipt (or the common cutoff).
// No later cash or knowledge can feed an earlier reservation.
export function follow(row, native) {
  if (!native) return row;
  const actual = closed(native) ? pnl(native) : null;
  const kept = row.position && !row.trigger;
  const later = !row.nativeId && row.decision === 'unchanged';
  return {
    ...row,
    actual,
    nativeId: native.id,
    sl: actual != null && native.receipts.at(-1).reason === 'sl',
    ...(kept || later ? { position: native, result: actual } : {}),
  };
}
export function evaluate(ctx, out, validationAt = null) {
  const first = ctx.ledger.start,
    last = ctx.ledger.end;
  const run = (a, b) => variants.flatMap((v) => [false, true].map((s) => simulate(ctx, v, s, a, b)));
  const seven = run(first, last);
  assert(
    seven[0].rows.filter((r) => finite(r.result)).length === ctx.data.positions.length &&
      seven[0].delta === 0 &&
      !seven[0].halted,
  );
  const tests = variants.slice(1).flatMap((v) => assess(...seven.filter((g) => g.variant === v)));
  const all = seven.flatMap((g) => partitions(ctx, g, 'continuous'));
  const walk = run(ctx.split, last);
  all.push(...walk.flatMap((g) => partitions(ctx, g, 'late restart')));
  const hours = [],
    common = [],
    gaps = [];
  const audit = (name, groups) => {
    for (const g of groups) {
      for (const r of g.rows.filter((r) => r.failure))
        gaps.push({
          window: name,
          ...metadata(g),
          signal: r.signal,
          scanner: r.scanner,
          tf: r.tf,
          side: r.side,
          ...r.failure,
        });
    }
  };
  audit('continuous', seven);
  audit('late restart', walk);
  // Optional later segment, starting from the recorded account at the
  // previous study cutoff. Never use it to choose this study's thresholds.
  if (validationAt !== null) {
    assert(Number.isSafeInteger(validationAt) && ctx.split <= validationAt && validationAt < last);
    const validation = run(validationAt, last);
    all.push(...validation.flatMap((g) => partitions(ctx, g, 'validation')));
    audit('validation', validation);
  }
  for (let a = first; a < last;) {
    const b = Math.min(last, (Math.floor(a / 3600000) + 1) * 3600000);
    const groups = run(a, b);
    const paired = groups.every((g) => !g.halted);
    audit('hourly', groups);
    for (const g of groups)
      hours.push({
        ...metadata(g),
        paired,
        ...metrics(g.rows, g.halted),
        markedDelta: g.delta,
      });
    if (paired) common.push(groups);
    a = b;
  }
  assert(common.length > 0);
  for (const [i, g] of seven.entries()) {
    for (const [name, groups] of [
      ['common hours', common],
      ['late common hours', common.filter((x) => x[0].start >= ctx.split)],
    ]) {
      const cohort = groups.map((gs) => gs[i]);
      const combined = {
        ...g,
        rows: cohort.flatMap((h) => h.rows),
        delta: null,
        halted: cohort.length ? '' : 'no common hours',
      };
      all.push(...partitions(ctx, combined, name));
    }
  }
  const original = new Map(ctx.ledger.positions.map((p) => [p.signal_id, p]));
  const followed = seven.map((g, i) => {
    const cohort = common.map((gs) => gs[i]);
    const rows = cohort.flatMap((h) => h.rows.map((r) => follow(r, original.get(r.signal))));
    assert.equal(new Set(rows.map((r) => r.signal)).size, rows.length);
    const result = { ...g, rows, delta: null, halted: '' };
    all.push(...partitions(ctx, result, 'followed'));
    return result;
  });
  csv(join(out, 'followed-decisions.csv'), followed.flatMap(detail));
  const totals = all.filter((x) => x.scanner === 'All' && x.side === 'All' && x.tf === 'All');
  const per = all.filter((x) => x.scanner !== 'All');
  assert.equal(
    per.length,
    (validationAt === null ? 5 : 6) * ctx.data.assigned.length * 2 * variants.length * 2,
  );
  csv(join(out, 'totals.csv'), totals);
  csv(join(out, 'scanner-direction.csv'), per);
  csv(
    join(out, 'timeframes.csv'),
    all.filter((x) => x.scanner === 'All'),
  );
  csv(join(out, 'sweep-setups.csv'), observations(ctx, seven[0]));
  csv(join(out, 'release.csv'), tests);
  csv(join(out, 'hourly.csv'), hours);
  csv(join(out, 'path-gaps.csv'), gaps);
  csv(join(out, 'decisions.csv'), seven.flatMap(detail));
  const summary = {
    digest: ctx.digest,
    candles: ctx.barDigest,
    start: first,
    split: ctx.split,
    validationAt,
    end: last,
    walletSnapshots: ctx.reconciled,
    signals: ctx.jobs.length,
    assignments: ctx.data.assigned.length,
    actualClosed: ctx.data.positions.length,
    open: ctx.data.unfinished.length,
    commonHours: common.length,
    lateCommonHours: common.filter((gs) => gs[0].start >= ctx.split).length,
    hours: hours.length / seven.length,
    ready: tests.filter((x) => x.ready).length,
    checks: tests.length,
  };
  writeFileSync(join(out, 'results.json'), JSON.stringify({ summary, totals }, null, 2));
  console.log(summary);
}
if (import.meta.main)
  evaluate(
    await load(process.argv[2]),
    process.argv[3],
    process.argv[4] === undefined ? null : Number(process.argv[4]),
  );
