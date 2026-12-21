// Diagnostic only. Each input is a separate cohort with its own ledger.
// Only the previous independent rules and the new exit are compared head-to-head.
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import { confirmationRules } from '../server/src/research/ethExitConfirmation.ts';
import { assessRetreat } from '../server/src/research/retreatEvidence.ts';
import { scope, higher } from './eth-combined.mjs';
import { summary, matched, csv, writeReview } from './eth-combined-report.mjs';

// Prefer the simpler rule when the order flow condition produces identical fills.
export const primary = 'earned-turn';
const labels = {
  'earned-turn': 'Failed TP1 after +1R',
  'earned-flow': 'Failed TP1 after +1R with flow',
  combined: 'Previous combined experiment',
  retreat: 'Previous single pullback',
  'price-turn': 'Confirmed pullback',
  'flow-turn': 'Confirmed pullback with flow',
  'stop-turn': 'Stop at entry or better',
  'stop-flow': 'Stop at entry or better with flow',
  'target-turn': 'Failed TP1 at any peak',
  'target-flow': 'Failed TP1 at any peak with flow',
  'protected-turn': 'Stop plus failed TP1 above +1R',
  'protected-flow': 'Stop plus failed TP1 above +1R with flow',
};
const focus = (c) => c.tf === '1m' && c.scanner === 'strat-trap-vwap-engine-author-native';
function available(c, k) {
  const { base, stress } = c.results[k];
  return !base.error && !stress.error;
}

export function metrics(cells, key) {
  const paired = matched(cells, key);
  const big = paired.filter((x) => x.actual >= x.risk);
  const cuts = (xs, which) => xs.filter((x) => x[which].value < x.actual - 1e-8).length;
  return {
    ...summary(cells, key),
    big: big.length,
    bigCut: cuts(big, 'base'),
    stressBigCut: cuts(big, 'stress'),
    tp3Cut: cuts(
      paired.filter((x) => x.actual > 0 && x.reason === 'tp3'),
      'base',
    ),
    valueGivenUp: paired.reduce((s, x) => s + (x.actual > 0 ? Math.max(0, x.actual - x.base.value) : 0), 0),
    stressLossesToWins: paired.filter((x) => x.actual < 0 && x.stress.value > 0).length,
  };
}

export function reportConfirmation(data, dir) {
  const { cells, cutoff, start, unfinished } = data;
  assert(
    data.promotionEligible === false &&
      cells.length &&
      cells.every(
        (c) =>
          c.verified && c.entryAt >= start && c.exitAt < cutoff && c.risk > 0 && Number.isFinite(c.actual),
      ),
  );
  assert(new Set(cells.map((c) => c.id)).size === cells.length);
  const archive = data.mode === 'archive';
  const keys = archive ? [...confirmationRules] : ['combined', 'retreat', ...confirmationRules];
  const frameGroups = Object.keys(higher).map((tf) => [tf, cells.filter((c) => c.tf === tf)]);
  const groups = [['All', cells], ['STRAT Trap 1m', cells.filter(focus)], ...frameGroups];
  const trials = [],
    common = [],
    byPolicy = [],
    byScanner = [],
    watch = [],
    history = [],
    dashboard = [];
  const schedule = archive ? data.assigned.map(([scanner, tf]) => ({ scanner, tf })) : data.schedule;
  // Historical and current assignments can differ. Do not drop a closed scanner.
  for (const c of cells)
    if (!schedule.some((s) => s.scanner === c.scanner && s.tf === c.tf)) {
      assert(archive);
      schedule.push({ scanner: c.scanner, tf: c.tf });
    }
  for (const row of schedule) {
    const here = cells.filter((c) => c.scanner === row.scanner && c.tf === row.tf);
    const open = archive
      ? null
      : unfinished.filter((x) => x.scanner_id === row.scanner && x.tf === row.tf).length;
    const tests = Object.fromEntries(keys.map((k) => [k, metrics(here, k)]));
    byScanner.push({ ...row, open, ...tests[primary] });
    if (!archive) dashboard.push({ ...row, open, tests });
    groups.push([row.scanner + ' / ' + row.tf, here]);
  }
  assert.equal(
    byScanner.reduce((n, x) => n + x.closed, 0),
    cells.length,
  );
  for (const [group, all] of groups) {
    const joint = all.filter((c) => keys.every((k) => available(c, k)));
    for (const key of keys) {
      trials.push({ group, ...metrics(all, key) });
      common.push({ group, ...metrics(joint, key) });
    }
  }
  for (const group of Map.groupBy(cells, scope).values()) {
    const { scanner, tf, side, policy, source, model } = group[0];
    const id = { scanner, tf, side, policy, source, model };
    for (const k of keys) byPolicy.push({ ...id, ...metrics(group, k) });
    const pairs = matched(group, primary).map((x) => ({
      id: x.id,
      entryAt: x.entryAt,
      exitAt: x.exitAt,
      actual: x.actual,
      risk: x.risk,
      candidate: x.base.value,
      stress: x.stress.value,
      sl: x.reason === 'sl',
      triggered: !!(x.base.retreat && x.stress.retreat),
    }));
    const review = assessRetreat(pairs, group.length, false);
    assert(!review.reviewReady);
    watch.push({
      ...id,
      controls: review.controls,
      days: review.entryDays,
      triggers: review.triggers,
      coverage: review.coverage,
      action: review.paperAction,
      reasons: review.blockers.join(' / '),
    });
  }
  for (const c of cells) {
    const { base, stress } = c.results[primary],
      error = base.error ?? stress.error;
    const e = base.triggerEvidence;
    const original = (k) => (!archive && available(c, k) ? c.results[k].base.value : null);
    history.push({
      id: c.id,
      scanner: c.scanner,
      tf: c.tf,
      side: c.side,
      entryUTC: new Date(c.entryAt).toISOString(),
      originalExit: c.reason,
      recordedNet: c.actual,
      fees: c.fees,
      recordedR: c.actual / c.risk,
      exclusion: error,
      oldCombinedNet: original('combined'),
      oldRetreatNet: original('retreat'),
      testNet: error ? null : base.value,
      testFees: error ? null : base.fees,
      stressNet: error ? null : stress.value,
      triggered: error ? null : base.changed,
      firstSignalUTC: e ? new Date(e.at).toISOString() : null,
      sustainedMs: e ? e.at - e.since : null,
      observations: e?.samples,
      stop: e?.stop,
      stopNetR: e?.stopNetR,
      peakR: e?.peakR,
      triggerR: e?.netR,
      pressure: e?.imbalance,
      fillUTC: base.retreat ? new Date(base.retreat.at).toISOString() : null,
      fillPrice: base.retreat?.price,
      qty: base.retreat?.qty,
      exitFee: base.retreat?.fee,
    });
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  csv(dir + '/scanner-timeframes.csv', byScanner);
  csv(dir + '/side-policy.csv', byPolicy);
  csv(dir + '/evidence.csv', watch);
  csv(dir + '/trades.csv', history);
  csv(dir + '/trials.csv', trials);
  csv(dir + '/common.csv', common);
  if (!archive)
    writeReview(dir, {
      start,
      cutoff,
      rows: dashboard,
      primary,
      variants: labels,
      approach:
        'The failed TP1 test leaves entries and quantities unchanged. It looks for a prior net move of at least +1R, a scanner stop at entry or better that would still lose after fees, and a sustained break back through the first target. A move to TP2 leaves the native exit in control. Flow variants also require adverse changes in the best bid and ask queues. The big-winner count uses original realized net divided by initial risk.',
    });
  return { trials, common, byScanner, history, watch };
}
if (import.meta.main) {
  const [input, dir] = process.argv.slice(2);
  const { trials, watch } = reportConfirmation(JSON.parse(readFileSync(input)), dir);
  console.log({
    scopes: watch.length,
    summary: trials.find((x) => x.variant === primary && x.group === 'All'),
  });
}
