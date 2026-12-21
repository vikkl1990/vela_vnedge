// No trading permissions. All policy comparisons are paired on both execution scenarios.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { assessRetreat } from '../server/src/research/retreatEvidence.ts';
import { scope, strategies, higher, coverage } from './eth-combined.mjs';

const sum = (xs, f) => xs.reduce((v, x) => v + f(x), 0);
const n = (xs, f) => xs.filter(f).length;
const rate = (w, total) => (total ? (100 * w) / total : null);
const median = (xs) => {
  xs.sort((a, b) => a - b);
  return xs.length ? (xs[Math.floor((xs.length - 1) / 2)] + xs[Math.floor(xs.length / 2)]) / 2 : null;
};
function drawdown(xs, at, value) {
  let peak = 0,
    running = 0,
    draw = 0;
  const receipts = Map.groupBy(xs, at);
  for (const t of [...receipts.keys()].sort((a, b) => a - b)) {
    running += sum(receipts.get(t), value);
    peak = Math.max(peak, running);
    draw = Math.max(draw, peak - running);
  }
  return draw;
}
export function matched(cells, key) {
  const pairs = [];
  for (const c of cells) {
    const { base, stress } = c.results[key];
    if (base.error || stress.error) continue;
    assert([c.actual, base.value, stress.value].every(Number.isFinite));
    pairs.push({ ...c, base, stress });
  }
  return pairs;
}

export function summary(cells, key) {
  const xs = matched(cells, key);
  const w = n(xs, (x) => x.actual > 0),
    b = n(xs, (x) => x.base.value > 0),
    s = n(xs, (x) => x.stress.value > 0);
  const total = (f) => (xs.length ? sum(xs, f) : null);
  const dd = (at, v) => (xs.length ? drawdown(xs, at, v) : null);
  return {
    variant: key,
    closed: cells.length,
    allWins: n(cells, (x) => x.actual > 0),
    allWR: rate(
      n(cells, (x) => x.actual > 0),
      cells.length,
    ),
    allNet: cells.length ? sum(cells, (x) => x.actual) : null,
    allFees: cells.length ? sum(cells, (x) => x.fees) : null,
    allStops: n(cells, (x) => x.reason === 'sl'),
    matched: xs.length,
    excluded: cells.length - xs.length,
    changed: n(xs, (x) => x.base.changed),
    originalWins: w,
    originalWR: rate(w, xs.length),
    originalNet: total((x) => x.actual),
    originalFees: total((x) => x.fees),
    originalStops: n(xs, (x) => x.reason === 'sl'),
    testWins: b,
    testWR: rate(b, xs.length),
    testNet: total((x) => x.base.value),
    testFees: total((x) => x.base.fees),
    testStops: n(xs, (x) => x.base.stopped),
    delta: total((x) => x.base.value - x.actual),
    faster: n(xs, (x) => x.base.early),
    medianSavedMs: median(xs.filter((x) => x.base.early).map((x) => x.entryAt - x.base.early.at)),
    partials: n(xs, (x) => x.base.clips),
    retreats: n(xs, (x) => x.base.retreat || x.base.runnerTake),
    stopsAvoided: n(xs, (x) => x.reason === 'sl' && !x.base.stopped),
    lossesToWins: n(xs, (x) => x.actual < 0 && x.base.value > 0),
    winnersCut: n(xs, (x) => x.actual > 0 && x.base.value < x.actual - 1e-8),
    winnersLost: n(xs, (x) => x.actual > 0 && x.base.value <= 0),
    stressWins: s,
    stressWR: rate(s, xs.length),
    stressNet: total((x) => x.stress.value),
    stressFees: total((x) => x.stress.fees),
    stressStops: n(xs, (x) => x.stress.stopped),
    stressCut: n(xs, (x) => x.actual > 0 && x.stress.value < x.actual - 1e-8),
    originalDD: dd(
      (x) => x.exitAt,
      (x) => x.actual,
    ),
    testDD: dd(
      (x) => x.base.terminal,
      (x) => x.base.value,
    ),
    stressDD: dd(
      (x) => x.stress.terminal,
      (x) => x.stress.value,
    ),
  };
}

// Compare one side of one pinned scanner, policy and source. No completed
// result crossing the cut can select a rule. The existing evidence screen
// is always invoked with prospective continuity uncertified.
export function calibrate(group, cut) {
  assert(new Set(group.map(scope)).size === 1 && Number.isSafeInteger(cut));
  const train = group.filter((c) => c.exitAt < cut),
    later = group.filter((c) => c.entryAt >= cut);
  let pick = 'scanner',
    score = 0;
  const rows = strategies.map((key) => {
    const training = summary(train, key);
    const pairs = matched(train, key).map((x) => ({
      id: x.id,
      entryAt: x.entryAt,
      exitAt: x.exitAt,
      actual: x.actual,
      candidate: x.base.value,
      stress: x.stress.value,
      risk: x.risk,
      sl: x.reason === 'sl',
      triggered: !!(x.base.retreat && x.stress.retreat),
    }));
    const review = assessRetreat(pairs, train.length, false);
    const blocks = Map.groupBy(pairs, (x) => Math.floor(x.entryAt / 300000));
    const robust = (variant) => {
      const change = (x) => x[variant] - x.actual;
      return sum(pairs, change) - Math.max(0, ...[...blocks.values()].map((g) => sum(g, change)));
    };
    const value = Math.min(robust('candidate'), robust('stress'));
    // A fit only nominates an experiment for an unseen period. No release path.
    if (
      blocks.size >= 5 &&
      review.entryDays >= 2 &&
      review.coverage >= 0.9 &&
      training.testWins > training.originalWins &&
      training.stressWins >= training.originalWins &&
      training.testNet > 0 &&
      training.stressNet > 0 &&
      !training.winnersCut &&
      !training.stressCut &&
      value > score
    ) {
      score = value;
      pick = key;
    }
    return {
      variant: key,
      train: train.length,
      trainMatched: pairs.length,
      trainDays: review.entryDays,
      trainRobustDelta: value,
      trainReview: review.blockers.join(' / '),
      holdout: later.length,
      embargo: group.length - train.length - later.length,
    };
  });
  return { pick, rows };
}

export function csv(path, rows) {
  if (!rows.length) return;
  const keys = Object.keys(rows[0]);
  const field = (v) =>
    v == null
      ? ''
      : typeof v === 'number'
        ? Number(v.toFixed(8))
        : '"' +
          String(v)
            .replace(/^[=+@-]/, (m) => "'" + m)
            .replaceAll('"', '""') +
          '"';
  writeFileSync(
    path,
    [keys.join(','), ...rows.map((r) => keys.map((k) => field(r[k])).join(','))].join('\n') + '\n',
    { mode: 0o600 },
  );
}
export function report(data, dir, cut) {
  const { cells, schedule, start, cutoff, unfinished } = data;
  assert(data.promotionEligible === false && start < cut && cut < cutoff);
  assert(
    cells.every((c) => c.verified && c.entryAt >= start && c.exitAt < cutoff) &&
      new Set(cells.map((x) => x.id)).size === cells.length,
  );
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const detail = [],
    cal = [],
    totals = [],
    pairs = [],
    dashboard = [];
  for (const group of Map.groupBy(cells, scope).values()) {
    const { scanner, tf, side, policy, source, model } = group[0];
    const id = { scanner, tf, side, policy, source, model };
    const { pick, rows } = calibrate(group, cut);
    for (const row of rows) {
      const later = summary(
        group.filter((c) => c.entryAt >= cut),
        row.variant,
      );
      cal.push({
        ...id,
        ...row,
        nominee: pick,
        laterMatched: later.matched,
        laterOriginalWR: later.originalWR,
        laterTestWR: later.testWR,
        laterOriginalNet: later.originalNet,
        laterTestNet: later.testNet,
        laterStressNet: later.stressNet,
        action: 'keep scanner',
      });
      detail.push({ ...id, ...summary(group, row.variant) });
    }
  }
  for (const row of schedule) {
    const same = (c) => c.tf === row.tf && c.scanner === row.scanner;
    const open = unfinished.filter((c) => c.tf === row.tf && c.scanner_id === row.scanner).length;
    const group = cells.filter(same);
    const tests = Object.fromEntries(strategies.map((k) => [k, summary(group, k)]));
    pairs.push({ ...row, open, ...tests.combined });
    dashboard.push({ ...row, open, tests });
  }
  assert(sum(pairs, (x) => x.closed) === cells.length && sum(pairs, (x) => x.open) === unfinished.length);
  const groups = [
    ['All', cells],
    ...Object.keys(higher).map((tf) => [tf, cells.filter((x) => x.tf === tf)]),
    [
      'STRAT Trap 1m',
      cells.filter((x) => x.tf === '1m' && x.scanner === 'strat-trap-vwap-engine-author-native'),
    ],
  ];
  for (const [label, group] of groups)
    for (const key of strategies) totals.push({ group: label, ...summary(group, key) });
  const trades = cells.map((c) => {
    const { base: b, stress: s } = c.results.combined,
      error = b.error ?? s.error;
    return {
      id: c.id,
      scanner: c.scanner,
      tf: c.tf,
      side: c.side,
      entryUTC: new Date(c.entryAt).toISOString(),
      closeToEntryMs: c.entryAt - c.closeAt,
      readyToEntryMs: c.entryAt - c.ready,
      context: c.context.frame,
      direction: c.context.direction,
      actualExit: c.reason,
      actualNet: c.actual,
      actualFees: c.fees,
      exclusion: error,
      earlyMs: !error && b.early ? c.entryAt - b.early.at : null,
      partialContracts: error ? null : sum(b.takes, (x) => x.qty),
      retreat: !error && !!b.retreat,
      combinedNet: error ? null : b.value,
      fees: error ? null : b.fees,
      stressNet: error ? null : s.value,
    };
  });
  const common = groups.flatMap(([label, group]) => {
    const full = group.filter((c) =>
      strategies.every((k) => !c.results[k].base.error && !c.results[k].stress.error),
    );
    return strategies.map((k) => ({ group: label, ...summary(full, k) }));
  });
  csv(dir + '/common.csv', common);
  csv(dir + '/scanner-timeframes.csv', pairs);
  csv(dir + '/side-policy.csv', detail);
  csv(dir + '/calibration.csv', cal);
  csv(dir + '/trades.csv', trades);
  csv(dir + '/comparisons.csv', totals);
  writeReview(dir, { start, cutoff, rows: dashboard });
  return { pairs, cal, totals };
}
export function writeReview(dir, data) {
  const template = readFileSync(new URL('./eth-combined.html', import.meta.url), 'utf8');
  const snapshot = JSON.stringify(data, (k, v) =>
    typeof v === 'number' ? Number(v.toFixed(8)) : v,
  ).replaceAll('<', '\\u003c');
  writeFileSync(
    dir + '/Review.html',
    template.replace('__SNAPSHOT__', () => snapshot),
    { mode: 0o600 },
  );
}
export function pulse(data) {
  return coverage(data).map((row) => {
    const matches = (s) => s.scanner_id === row.scanner && s.tf === row.tf;
    const runs = data.runs.filter((r) => matches(r) && r.bar_closed_at <= data.cutoff - 15000);
    const jobs = runs.filter(
      (r) => r.ok && r.delivered_at >= r.bar_closed_at && r.delivered_at < data.cutoff,
    );
    const slots = data.open.filter(matches),
      signals = data.signals.filter(matches);
    return {
      asOfUTC: new Date(data.cutoff).toISOString(),
      ...row,
      status:
        row.missed || row.failed
          ? 'check delivery'
          : row.duplicates
            ? 'duplicate'
            : row.signals
              ? 'signalled'
              : 'no entry signal',
      latestCloseUTC: jobs.length ? new Date(jobs.at(-1).bar_closed_at).toISOString() : null,
      latestSignalUTC: signals.length ? new Date(signals.at(-1).at).toISOString() : null,
      latestDecision: signals.at(-1)?.action,
      openLong: n(slots, (s) => s.side === 'long'),
      openShort: n(slots, (s) => s.side === 'short'),
      maxQueueMs: jobs.length ? Math.max(...jobs.map((r) => r.queue_ms)) : null,
      maxDeliveryMs: jobs.length ? Math.max(...jobs.map((r) => r.delivered_at - r.bar_closed_at)) : null,
    };
  });
}
if (import.meta.main && process.argv[2] === '--pulse') {
  const snapshot = JSON.parse(readFileSync(0, 'utf8'));
  const rows = pulse(snapshot),
    dataSignalCount = snapshot.signals.length;
  assert(
    rows.length > 0 && sum(rows, (r) => r.signals) === dataSignalCount,
    'Inconsistent scanner assignment',
  );
  if (process.argv[3]) csv(process.argv[3], rows);
  console.log('ETH Paper • trailing hour ending', rows[0]?.asOfUTC);
  console.table(
    Object.keys(higher).map((tf) => {
      const group = rows.filter((r) => r.tf === tf);
      return {
        tf,
        checks: sum(group, (r) => r.delivered),
        missing: sum(group, (r) => r.missed),
        failed: sum(group, (r) => r.failed),
        long: sum(group, (r) => r.longs),
        short: sum(group, (r) => r.shorts),
        opened: sum(group, (r) => r.opened),
        capacity: sum(group, (r) => r.capacity),
        occupied: sum(group, (r) => r.occupied),
        other: sum(group, (r) => r.other),
        queueMs: Math.max(...group.map((r) => r.maxQueueMs)),
      };
    }),
  );
  if (rows.some((r) => r.missed || r.failed || r.duplicates)) process.exitCode = 2;
} else if (import.meta.main) {
  const [input, dir, cut] = process.argv.slice(2);
  const data = JSON.parse(readFileSync(input));
  const { pairs, cal, totals } = report(data, dir, Number(cut));
  console.log({
    assignments: pairs.length,
    policies: cal.length / strategies.length,
    nominees: new Set(cal.map((r) => r.nominee)),
  });
  console.table(
    totals
      .filter((t) => t.variant === 'combined')
      .map(({ group, matched, originalWins, testWins, originalNet, testNet, stressNet }) => ({
        group,
        matched,
        originalWins,
        testWins,
        originalNet,
        testNet,
        stressNet,
      })),
  );
}
