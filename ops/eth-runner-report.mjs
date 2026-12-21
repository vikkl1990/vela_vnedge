// Offline, paired comparisons. A declined entry contributes zero dollars and
// no filled trade. Keep its outcome visible in the original denominator.
import assert from 'node:assert/strict';
import { readFileSync, createReadStream, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createGunzip, gunzipSync } from 'node:zlib';
import { createInterface } from 'node:readline';
import { closingFeeWaived, feeFor, pnlOf } from '../server/src/paper/logic.ts';
import { priceExit } from '../server/src/paper/exitExecution.ts';
import { depthBookKey } from '../server/src/paper/depthLiquidity.ts';
import { assessRetreat } from '../server/src/research/retreatEvidence.ts';
import { loadControls, near, sign } from './eth-exit-controls.mjs';
import { identity } from './eth-momentum-tape.mjs';
import { stressMove, stressMs } from './eth-momentum.mjs';
import { scope, coverage } from './eth-combined.mjs';
import { csv } from './eth-combined-report.mjs';
import { exitRules, bindArrivals } from './eth-runner.mjs';

export const variants = Object.freeze({
  quoteCap: ['preflight', 'chase'],
  quoteFade: ['preflight', 'faded'],
  quoteBand: ['preflight', 'both'],
  arrivalCap: ['arrival', 'chase'],
  arrivalFade: ['arrival', 'faded'],
  arrivalBand: ['arrival', 'both'],
  confirmFade: ['pair', 'faded'],
  confirmAndProtect: ['pair', 'faded', 'failure'],
  hold1: [null, null, 'hold1'],
  hold2: [null, null, 'hold2'],
  failure: [null, null, 'failure'],
  joint: ['preflight', 'both', 'hold1'],
  patient: ['preflight', 'both', 'failure'],
  fadeAndProtect: ['preflight', 'faded', 'failure'],
  bookAndProtect: ['arrival', 'both', 'failure'],
});
const sum = (xs, fn) => xs.reduce((n, x) => n + fn(x), 0);
const count = (xs, fn) => xs.filter(fn).length;
const rate = (w, n) => (n ? (100 * w) / n : null);

// This audit independently prices each new market receipt against the sealed
// execution event and checks residual capacity across the entire scenario.
export function checkFill(item, r, key, clock, event, spent) {
  const { p, cfg, market } = item,
    t = r.triggerEvidence,
    f = r.retreat,
    spec = exitRules[key];
  const before = Math.min(
    ...[...market.values()].map((m) => m.trigger),
    ...p.fills.filter((x) => x.reason !== 'entry' && x.reason !== 'funding').map((x) => x.at),
  );
  const delay = cfg.latencyMs + (clock === 'stress' ? stressMs : 0);
  assert(
    t.peak >= spec.arm &&
      t.netR > 0 &&
      t.netR <= Math.min(spec.ceiling ?? Infinity, t.peak * spec.keep) &&
      t.down >= 2,
  );
  assert(
    t.peakAt >= p.entryAt &&
      t.peakAt < t.exchange &&
      t.exchange <= t.at &&
      t.at + delay === f.ready &&
      f.ready <= f.at &&
      f.at <= f.ready + 3000,
  );
  assert(
    f.qty === p.qty && f.at < before && r.terminal === f.at && event.kind === 'book' && event.at === f.at,
  );
  const book = event.book;
  assert(
    f.exchange === book.exchangeAt &&
      f.received === book.receivedAt &&
      Math.min(f.exchange, f.received) >= f.ready,
  );
  const id = [key, clock, p.side, depthBookKey(book)].join('/');
  const used = spent.get(id) ?? (p.side === 'long' ? event.bidUsed : event.askUsed);
  assert(Number.isSafeInteger(used) && used >= 0 && used === f.used, 'Depth consumption mismatch');
  const q = priceExit(book, p.side, p.qty, f.at, 1000, used);
  assert(
    !q.error &&
      q.qty === p.qty &&
      sign(p) * (q.price - t.stop) > 0 &&
      near(f.price, q.price * (1 - sign(p) * (clock === 'stress' ? stressMove : 0))),
  );
  spent.set(id, used + p.qty);
  const fee = closingFeeWaived(p, f.at, 'be', cfg) ? 0 : feeFor(f.price, p.qty, p.contractValue, cfg);
  const funding = sum(
    p.fills.filter((x) => x.reason === 'funding' && x.at <= f.at),
    (x) => x.pnl,
  );
  const fees = p.fills[0].fee + fee,
    net = pnlOf(p, f.price, f.qty) + funding - fees;
  assert(
    near(fee, f.fee) && near(r.fees, fees) && near(r.value, net) && near(f.net, net) && !r.stopped,
    'Runner cash mismatch',
  );
}

export async function verify(data, run, events) {
  const controls = loadControls(data),
    byId = new Map(run.cells.map((c) => [c.id, c]));
  assert(controls.length === byId.size && byId.size === run.cells.length);
  assert.deepEqual(run.schedule, coverage(data));
  assert.deepEqual(run.unfinished, data.unfinished);
  assert(
    run.schedule.every((r) => r.missed === 0 && r.duplicates === 0 && r.failed === 0),
    'Scanner delivery incomplete',
  );
  const queue = controls.map((item) => {
    const p = item.p,
      c = byId.get(p.id);
    assert(
      c &&
        item.cell.verified &&
        item.cfg.ethScannerPaper.independentSides &&
        c.model === 'coordinated-depth-v1' &&
        !c.scanner.includes('machine-learning-rsi') &&
        near(c.fees, p.fees) &&
        c.qty === p.qty,
    );
    for (const [k, v] of Object.entries(item.cell)) assert.deepEqual(c[k], v);
    const sig = data.signals.find((s) => s.position_id === p.id && s.action === 'opened');
    const d = data.decisions.find((r) => r.signal_id === sig.id);
    const dep = JSON.parse(data.entry_fill_evidence.find((x) => x.position_id === p.id).depth);
    assert(sig.id === c.signalId && d.at === c.decisionAt && d.policy === c.policy && d.at <= dep.readyAt);
    return { item, pending: { ...d, signal: sig.price, ready: dep.readyAt } };
  });
  bindArrivals(data, queue);
  const pending = [];
  for (const { item } of queue) {
    const c = byId.get(item.p.id);
    assert.deepEqual(c.pair, item.cell.pair);
    assert.deepEqual(c.arrival, item.cell.arrival);
    assert.deepEqual(c.preflight, item.cell.preflight);
    for (const key of Object.keys(exitRules))
      for (const clock of ['base', 'stress']) {
        const r = c.results[key][clock];
        if (r.error) continue;
        assert(!r.early && !r.runnerTake && !r.clips);
        if (r.retreat) {
          if (run.mode === 'firstFrame') assert(r.retreat.at < c.watchUntil);
          pending.push({ item, r, key, clock });
        } else
          assert(
            near(c.actual, r.value) &&
              near(c.fees, r.fees) &&
              r.terminal === c.exitAt &&
              r.stopped === (c.reason === 'sl'),
          );
      }
  }
  const checks = Map.groupBy(pending, (x) => x.r.retreat.at);
  const used = new Map();
  let header = false,
    finished = false;
  for await (const line of events) {
    const e = JSON.parse(line);
    if (!header) {
      assert(e.kind === 'start' && e.controls === run.controls);
      header = true;
      continue;
    }
    assert(!finished);
    if (e.kind === 'end') {
      assert.deepEqual(run.stats, e.stats);
      finished = true;
      continue;
    }
    if (e.kind !== 'book' || !checks.has(e.at)) continue;
    for (const { item, r, key, clock } of checks
      .get(e.at)
      .sort((a, b) => a.r.retreat.used - b.r.retreat.used))
      checkFill(item, r, key, clock, e, used);
    checks.delete(e.at);
  }
  assert(finished && checks.size === 0, 'Some runner fills lack corresponding depth');
  return pending.length;
}

export function outcome(c, variant, rule = variants[variant]) {
  const [source, mode, key] = rule;
  const v = source ? c[source] : null;
  const exit = key ? c.results[key] : null;
  const error =
    (source && v.status !== 'checked' ? v.status : null) || exit?.base.error || exit?.stress.error;
  if (error) return { error };
  const skip = !!(v && (mode === 'both' ? v.chase || v.faded : v[mode]));
  const leg = (r) =>
    skip
      ? { net: 0, fees: 0, triggered: false, sl: false }
      : {
          net: r?.value ?? c.actual,
          fees: r?.fees ?? c.fees,
          triggered: !!r?.retreat,
          sl: r?.stopped ?? c.reason === 'sl',
        };
  const base = leg(exit?.base),
    stress = leg(exit?.stress);
  assert(
    [c.actual, c.risk, base.net, base.fees, stress.net, stress.fees].every(Number.isFinite) && c.risk > 0,
  );
  return { c, skip, base, stress, big: c.actual >= c.risk, win: c.actual > 0, sl: c.reason === 'sl' };
}

export function metrics(cells, variant, screen = false, rule = variants[variant]) {
  const xs = cells.map((c) => outcome(c, variant, rule)).filter((x) => !x.error);
  const filled = xs.filter((x) => !x.skip);
  const total = (f) => (xs.length ? sum(xs, f) : null);
  const orig = count(xs, (x) => x.win),
    big = count(xs, (x) => x.big);
  const row = {
    variant,
    closed: cells.length,
    allNet: cells.length ? sum(cells, (c) => c.actual) : null,
    matched: xs.length,
    excluded: cells.length - xs.length,
    originalWins: orig,
    originalWR: rate(orig, xs.length),
    originalNet: total((x) => x.c.actual),
    originalFees: total((x) => x.c.fees),
    stops: count(xs, (x) => x.sl),
    bigWinners: big,
    filled: filled.length,
    skipped: xs.length - filled.length,
    missedWinners: count(xs, (x) => x.win && x.skip),
    missedBig: count(xs, (x) => x.big && x.skip),
    avoidedLoss: total((x) => (x.skip ? Math.max(-x.c.actual, 0) : 0)),
    missedProfit: total((x) => (x.skip ? Math.max(x.c.actual, 0) : 0)),
  };
  for (const k of ['base', 'stress']) {
    const wins = count(filled, (x) => x[k].net > 0);
    row[k + 'Wins'] = wins;
    row[k + 'WR'] = rate(wins, filled.length);
    row[k + 'WinsPerSignalPct'] = rate(wins, xs.length);
    row[k + 'Net'] = total((x) => x[k].net);
    row[k + 'Fees'] = total((x) => x[k].fees);
    row[k + 'Stops'] = count(filled, (x) => x[k].sl);
    row[k + 'Exits'] = count(filled, (x) => x[k].triggered);
    row[k + 'Saved'] = count(filled, (x) => x.c.actual < 0 && x[k].net > 0);
    row[k + 'WinnersCut'] = count(filled, (x) => x.win && x[k].net < x.c.actual - 1e-8);
    row[k + 'BigCut'] = count(filled, (x) => x.big && x[k].net < x.c.actual - 1e-8);
    row[k + 'BigKept'] = count(filled, (x) => x.big && x[k].net >= x.c.actual - 1e-8);
    row[k + 'WinnerCost'] = total((x) => (x.win ? Math.max(0, x.c.actual - x[k].net) : 0));
  }
  if (screen) {
    const evidence = assessRetreat(
      xs.map((x) => ({
        id: x.c.id,
        entryAt: x.c.entryAt,
        exitAt: x.c.exitAt,
        actual: x.c.actual,
        risk: x.c.risk,
        sl: x.sl,
        candidate: x.base.net,
        stress: x.stress.net,
        triggered: x.base.triggered && x.stress.triggered,
      })),
      cells.length,
      false,
    );
    const blockers = [...evidence.blockers];
    if (!filled.length || row.baseWR <= row.originalWR || row.stressWR <= row.originalWR)
      blockers.push('No robust win rate gain');
    if (row.baseNet <= row.originalNet || row.stressNet <= row.originalNet)
      blockers.push('No robust net gain');
    if (row.missedWinners || row.baseWinnersCut || row.stressWinnersCut)
      blockers.push('Gives up recorded winners');
    Object.assign(row, {
      days: evidence.entryDays,
      coverage: evidence.coverage,
      triggers: evidence.triggers,
      blockers: blockers.join(' / '),
      reviewReady: evidence.reviewReady && !blockers.length,
      action: evidence.paperAction,
    });
  }
  return row;
}

// Put all recorded trades beside a single shared denominator for the two
// alternatives. Missing depth and missing quotes must affect both equally.
export function summary(group) {
  const matched = group.filter((c) => !outcome(c, 'confirmAndProtect').error);
  const both = metrics(matched, 'confirmAndProtect');
  const exit = metrics(matched, 'failure');
  assert(both.matched === exit.matched && both.matched === matched.length);
  const wins = count(group, (c) => c.actual > 0);
  return {
    closed: group.length,
    wins,
    WR: rate(wins, group.length),
    net: group.length ? sum(group, (c) => c.actual) : null,
    fees: group.length ? sum(group, (c) => c.fees) : null,
    stops: count(group, (c) => c.reason === 'sl'),
    matched: both.matched,
    excluded: group.length - both.matched,
    originalWR: both.originalWR,
    originalNet: both.originalNet,
    originalStops: both.stops,
    bigWinners: both.bigWinners,
    exitWR: exit.baseWR,
    exitNet: exit.baseNet,
    exitStressNet: exit.stressNet,
    exitStops: exit.baseStops,
    exitWinnersCut: exit.baseWinnersCut,
    exitBigKept: exit.baseBigKept,
    combinedFills: both.filled,
    combinedWR: both.baseWR,
    combinedNet: both.baseNet,
    combinedStressNet: both.stressNet,
    combinedStops: both.baseStops,
    combinedWinnersMissed: both.missedWinners,
    combinedWinnersCut: both.baseWinnersCut,
    combinedBigKept: both.baseBigKept,
  };
}

export async function report(dir, source, cut, out) {
  const bytes = readFileSync(join(dir, 'controls.gz')),
    data = JSON.parse(gunzipSync(bytes));
  const run = JSON.parse(readFileSync(source));
  assert(
    run.mode === 'runners' &&
      run.promotionEligible === false &&
      run.controls === identity(bytes) &&
      data.start === run.start &&
      data.cutoff === run.cutoff,
  );
  assert(Number.isSafeInteger(cut) && cut > run.start && cut < run.cutoff);
  const stream = createReadStream(join(dir, 'events.gz')),
    unzip = createGunzip();
  stream.on('error', (e) => unzip.destroy(e));
  const checked = await verify(
    data,
    run,
    createInterface({ input: stream.pipe(unzip), crlfDelay: Infinity }),
  );
  const rows = [],
    summaries = [],
    decisions = [],
    policies = [];
  for (const [period, xs] of [
    ['all', run.cells],
    ['first', run.cells.filter((c) => c.exitAt < cut)],
    ['later', run.cells.filter((c) => c.decisionAt >= cut)],
    [
      'commonExits',
      run.cells.filter((c) => Object.values(c.results).every((r) => !r.base.error && !r.stress.error)),
    ],
  ]) {
    for (const [scanner, tf] of [
      ['All', 'All'],
      ...['1m', '3m', '5m', '15m', '30m'].map((t) => ['All', t]),
      ...data.assigned,
    ]) {
      const group = xs.filter(
        (c) => (scanner === 'All' || scanner === c.scanner) && (tf === 'All' || tf === c.tf),
      );
      if (period === 'all') summaries.push({ scanner, tf, ...summary(group) });
      for (const k of Object.keys(variants)) rows.push({ period, scanner, tf, ...metrics(group, k) });
    }
  }
  for (const g of Map.groupBy(run.cells, scope).values()) {
    const { scanner, tf, side, policy, source, model } = g[0];
    for (const k of Object.keys(variants))
      policies.push({ scanner, tf, side, policy, source, model, ...metrics(g, k, true) });
  }
  for (const c of run.cells)
    for (const variant of Object.keys(variants)) {
      const x = outcome(c, variant);
      const key = variants[variant][2],
        r = key && !x.skip && !x.error ? c.results[key].base : null;
      decisions.push({
        id: c.id,
        scanner: c.scanner,
        tf: c.tf,
        side: c.side,
        policy: c.policy,
        signal: c.signalId,
        entryAt: c.entryAt,
        exitAt: c.exitAt,
        variant,
        reason: c.reason,
        actual: c.actual,
        risk: c.risk,
        big: c.actual >= c.risk,
        excluded: x.error ?? '',
        skipped: x.skip,
        exitTrigger: r?.triggerEvidence?.at,
        exitFill: r?.retreat?.at,
        price: r?.retreat?.price,
        testNet: x.base?.net,
        stressNet: x.stress?.net,
        fees: x.base?.fees,
        stressFees: x.stress?.fees,
      });
    }
  mkdirSync(out, { recursive: true, mode: 0o700 });
  for (const [name, items] of Object.entries({
    'scanner-timeframes': summaries,
    comparisons: rows,
    policies,
    decisions,
    delivery: run.schedule,
  }))
    csv(join(out, name + '.csv'), items);
  const manifest = {
    start: run.start,
    cut,
    cutoff: run.cutoff,
    controls: run.controls,
    replay: identity(readFileSync(source)),
    cells: run.schedule.length,
    closed: run.cells.length,
    unfinished: run.unfinished.length,
    verifiedExitReceipts: checked,
    conditions: run.stats,
    reviewReady: policies.filter((x) => x.reviewReady).length,
    promotionEligible: false,
  };
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
  return manifest;
}
if (import.meta.main) {
  const [dir, source, cut, out] = process.argv.slice(2);
  console.log(await report(dir, source, Number(cut), out));
}
