// Private ETH Paper experiment, no configuration or trade permissions.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { closingFeeWaived, feeFor } from '../server/src/paper/logic.ts';
import { priceExit } from '../server/src/paper/exitExecution.ts';
import { assessRetreat } from '../server/src/research/retreatEvidence.ts';
import { loadControls, near, sign } from './eth-exit-controls.mjs';
import { identity } from './eth-momentum-tape.mjs';
import { scope, coverage } from './eth-combined.mjs';
import { summary, matched, csv } from './eth-combined-report.mjs';
import { fiveRules, planFor } from './eth-five.mjs';
import { capacity } from './eth-five-capital.mjs';
import { stressMove, stressMs } from './eth-momentum.mjs';

// A second cash calculation, independent of replay fills. Never use the net
// on a partial market receipt as the final profit of the position.
export function cashCheck(item, r, clock) {
  const { p, cfg } = item;
  const delay = cfg.latencyMs + (clock === 'stress' ? stressMs : 0);
  const entry = r.early?.px ?? p.entryPrice;
  const entered = r.early?.at ?? p.entryAt;
  const openedAt = r.early?.at ?? p.openedAt;
  const qty = p.qty;
  let left = qty,
    original = qty,
    fees = feeFor(entry, qty, p.contractValue, cfg),
    gross = 0,
    at = entered;
  if (r.early) {
    const e = r.early;
    assert(e.ready <= e.exchange && e.exchange <= entered && entered < p.entryAt && near(e.fee, fees));
    assert(
      near(e.margin, (qty * entry * p.contractValue) / p.marginLeverage) && e.margin >= 50 && e.margin <= 100,
    );
  }
  function close(f, maker) {
    assert(
      Number.isSafeInteger(f.qty) &&
        f.qty > 0 &&
        f.qty <= left &&
        f.at >= at &&
        f.at <= p.exitAt &&
        f.price > 0,
    );
    const fee = closingFeeWaived({ symbol: p.symbol, openedAt, entryAt: entered }, f.at, f.reason, cfg)
      ? 0
      : feeFor(f.price, f.qty, p.contractValue, cfg, maker);
    assert(near(f.fee, fee), 'Candidate fee mismatch');
    gross += sign(p) * (f.price - entry) * f.qty * p.contractValue;
    fees += fee;
    left -= f.qty;
    at = f.at;
  }
  const extra = [...r.takes];
  for (const x of extra) {
    assert(x.exchange >= p.entryAt + delay && x.exchange <= x.at && x.qty + x.usedBefore <= x.available);
    assert(['tp1', 'tp2'].includes(x.reason) && near(p.tp[Number(x.reason[2]) - 1], x.price));
    assert(sign(p) * (x.print - x.price) > (clock === 'stress' ? stressMove * x.price : 0));
  }
  if (r.runnerTake) {
    const t = r.triggerEvidence,
      f = r.runnerTake;
    assert(
      t.peak >= r.plan.arm &&
        t.netR > 0 &&
        t.netR <= t.peak * r.plan.retain &&
        f.ready === t.at + delay &&
        f.received >= f.ready &&
        f.exchange >= f.ready &&
        f.received <= f.at &&
        f.exchange <= f.at &&
        f.at <= f.ready + 3000 &&
        f.qty < t.qty,
    );
    extra.push({ ...f, reason: 'be' });
  }
  let i = 0,
    j = 0;
  for (const f of p.fills.slice(1)) {
    while (i < extra.length && extra[i].at < f.at) {
      const x = extra[i++];
      close(x, x.reason !== 'be');
    }
    if (f.reason === 'funding') {
      if (left) gross += (f.pnl * left) / original;
      continue;
    }
    original -= f.qty;
    if (!left) continue;
    const x = r.exits[j++];
    assert(
      x.order === f.orderId && x.reason === f.reason && x.at === f.at && x.qty === Math.min(left, f.qty),
    );
    if (x.qty === f.qty || f.liquidity === 'maker') assert(near(x.price, f.price));
    else {
      const { book } = item.market.get(f.orderId);
      const walk = priceExit(book, p.side, x.qty, x.at, 1000, book.consumedQty);
      assert(!walk.error && walk.qty === x.qty && near(walk.price, x.price), 'Residual depth mismatch');
    }
    close(x, f.liquidity === 'maker');
  }
  assert(!original && !left && i === extra.length && j === r.exits.length && at === r.terminal);
  assert(near(fees, r.fees) && near(gross - fees, r.value), 'Candidate accounting mismatch');
}

export function screen(rows, key) {
  const pairs = matched(rows, key).map((x) => ({
    id: x.id,
    entryAt: x.entryAt,
    exitAt: x.exitAt,
    risk: x.risk,
    actual: x.actual,
    candidate: x.base.value,
    stress: x.stress.value,
    sl: x.reason === 'sl',
    triggered: !!(x.base.runnerTake && x.stress.runnerTake),
  }));
  const e = assessRetreat(pairs, rows.length, false);
  const s = summary(rows, key);
  const reasons = [...e.blockers];
  // A banked clip never counts as removing the residual stop.
  if (s.testStops >= s.originalStops || s.stressStops >= s.originalStops)
    reasons.push('No robust reduction in residual stops');
  if (s.testWins <= s.originalWins || s.stressWins <= s.originalWins)
    reasons.push('Win rate did not improve in both cases');
  if (s.testNet <= s.originalNet || s.stressNet <= s.originalNet)
    reasons.push('Net did not improve in both cases');
  return {
    matched: e.controls,
    days: e.entryDays,
    pairedTriggers: e.triggers,
    coverage: e.coverage,
    blockers: reasons.join(' / '),
    reviewReady: e.reviewReady && !reasons.length,
    action: e.paperAction,
  };
}

export function review(bytes, run, cut, out) {
  const data = JSON.parse(gunzipSync(bytes));
  assert(run.mode === 'five' && run.promotionEligible === false && run.controls === identity(bytes));
  assert(Number.isSafeInteger(cut) && cut > data.start && cut < data.cutoff);
  assert(run.start === data.start && run.cutoff === data.cutoff);
  assert.deepEqual(run.schedule, coverage(data));
  assert.deepEqual(run.unfinished, data.unfinished);
  assert(
    run.schedule.every((r) => r.missed === 0 && r.duplicates === 0 && r.failed === 0),
    'Unverified scanner delivery',
  );
  const controls = loadControls(data);
  const byId = new Map(run.cells.map((c) => [c.id, c]));
  assert(byId.size === run.cells.length && byId.size === controls.length);
  let reconciled = 0;
  const detail = [];
  for (const item of controls) {
    const c = byId.get(item.p.id);
    assert(item.cell.verified && c && item.cfg.ethScannerPaper.independentSides);
    for (const [k, v] of Object.entries(item.cell)) assert.deepEqual(c[k], v);
    assert(
      near(c.fees, item.p.fees) &&
        c.qty === item.p.qty &&
        near(c.margin, (c.qty * item.p.entryPrice * item.p.contractValue) / item.p.marginLeverage),
    );
    for (const k of fiveRules) {
      const { base: b, stress: s } = c.results[k];
      for (const [clock, r] of Object.entries({ base: b, stress: s })) {
        if (r.error) continue;
        assert.deepEqual(r.plan, JSON.parse(JSON.stringify(planFor(c, k))));
        cashCheck(item, r, clock);
        reconciled++;
      }
      detail.push({
        id: c.id,
        scanner: c.scanner,
        tf: c.tf,
        side: c.side,
        variant: k,
        policy: c.policy,
        entryAt: c.entryAt,
        exitAt: c.exitAt,
        phase: c.exitAt < cut ? 'first' : c.entryAt >= cut ? 'later' : 'spanning',
        direction: c.context.direction,
        setup: c.decision.setup,
        retry: c.decision.retry,
        reverse: c.decision.reverse,
        fresh: c.decision.fresh,
        probe: b.plan?.probe,
        concentrated: b.plan?.concentrated,
        actualNet: c.actual,
        actualFees: c.fees,
        exit: c.reason,
        included: !b.error && !s.error,
        error: b.error ?? '',
        stressError: s.error ?? '',
        faster: !!b.early,
        targets: b.clips,
        protectedQty: b.runnerTake?.qty ?? 0,
        simNet: b.value,
        simFees: b.fees,
        stressNet: s.value,
        stressFees: s.fees,
        cutWinner: c.actual > 0 && b.value < c.actual - 1e-8,
      });
    }
  }
  const result = [],
    perPolicy = [],
    releases = [],
    reservations = [];
  for (const [period, xs] of [
    ['all', run.cells],
    ['first', run.cells.filter((c) => c.exitAt < cut)],
    ['later', run.cells.filter((c) => c.entryAt >= cut)],
    [
      'common',
      run.cells.filter((c) => fiveRules.every((k) => !c.results[k].base.error && !c.results[k].stress.error)),
    ],
  ]) {
    const groups = [
      ['All', 'All', xs],
      ...['1m', '3m', '5m', '15m', '30m'].map((tf) => ['All', tf, xs.filter((c) => c.tf === tf)]),
      ...data.assigned.map(([scanner, tf]) => [
        scanner,
        tf,
        xs.filter((c) => c.scanner === scanner && c.tf === tf),
      ]),
    ];
    for (const [scanner, tf, group] of groups)
      for (const k of fiveRules) result.push({ period, scanner, tf, ...summary(group, k) });
  }
  for (const group of Map.groupBy(run.cells, scope).values()) {
    const { scanner, tf, side, policy, source, model } = group[0];
    for (const k of fiveRules)
      perPolicy.push({ scanner, tf, side, policy, source, model, ...summary(group, k), ...screen(group, k) });
  }
  for (const k of fiveRules)
    for (const clock of ['base', 'stress']) {
      const r = capacity(data, run.cells, k, clock);
      releases.push({
        variant: k,
        clock,
        clips: r.releases.length,
        marginMinutes: r.marginMinutes,
        reservations: r.picks.length,
        long: r.picks.filter((x) => x.side === 'long').length,
        short: r.picks.filter((x) => x.side === 'short').length,
      });
      reservations.push(...r.picks);
    }
  mkdirSync(out, { recursive: true, mode: 0o700 });
  for (const [file, rows] of Object.entries({
    comparisons: result,
    policies: perPolicy,
    positions: detail,
    capacity: releases,
    reservations,
    delivery: run.schedule,
  }))
    csv(join(out, file + '.csv'), rows);
  const manifest = {
    controlDigest: run.controls,
    start: run.start,
    cut,
    cutoff: run.cutoff,
    closed: controls.length,
    unfinished: run.unfinished.length,
    assignments: data.assigned.length,
    stats: run.stats,
    reconciled,
    reviewReady: perPolicy.filter((x) => x.reviewReady).length,
    promotionEligible: false,
  };
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
  return manifest;
}

if (import.meta.main) {
  const [dir, source, cut, out] = process.argv.slice(2);
  console.log(
    review(readFileSync(join(dir, 'controls.gz')), JSON.parse(readFileSync(source)), Number(cut), out),
  );
}
