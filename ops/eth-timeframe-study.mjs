import assert from 'node:assert/strict';
import { createReadStream, readFileSync } from 'node:fs';
import { createGunzip, gunzipSync } from 'node:zlib';
import { createInterface } from 'node:readline';
import { loadControls, net, sign, near } from './eth-exit-controls.mjs';
import { identity } from './eth-momentum-tape.mjs';
import {
  advance,
  readAlerts,
  makeJob,
  findCues,
  firstAction,
  cohort,
  context,
  frames,
  candidates,
  choose,
  summarize,
  rotate,
  rotation,
} from './eth-timeframe.mjs';

export async function priceJobs(jobs, stream, hash) {
  jobs.sort(
    (a, b) => a.cue.at - b.cue.at || a.item.p.entryAt - b.item.p.entryAt || a.item.p.id - b.item.p.id,
  );
  let through,
    stats,
    t = 0,
    n = 0,
    lastBook;
  const used = new Map(),
    active = new Set();
  for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
    const e = JSON.parse(line);
    if (e.kind === 'start') {
      assert(!through && e.controls === hash, 'Mismatched tape');
      through = e.through;
      continue;
    }
    assert(through && !stats && Number.isSafeInteger(e.at) && e.at >= t, 'Out of order capture');
    t = e.at;
    if (e.kind === 'end') {
      stats = e.stats;
      continue;
    }
    if (e.kind === 'trade') continue;
    assert(e.kind === 'book' || e.kind === 'gap');
    while (n < jobs.length && jobs[n].cue.at <= t) active.add(jobs[n++]);
    if (e.kind === 'book') {
      const k = e.book.exchangeAt + '/' + e.book.seq;
      if (k !== lastBook) used.clear();
      lastBook = k;
    }
    for (const job of active) {
      advance(job, e, used);
      if (job.result) active.delete(job);
    }
  }
  assert(stats && t >= through, 'Incomplete capture');
  for (const job of jobs) {
    if (!job.result) job.result = { error: 'incomplete window' };
    job.item.cell.tests[job.key][job.stress ? 'stress' : 'base'] = job.result;
  }
  return stats;
}
export function calibrate(rows) {
  assert(
    rows.every((c) => c.group === 'train'),
    'Training rows only',
  );
  return {
    global: choose(rows),
    byFrame: Object.fromEntries(frames.map((f) => [f, choose(rows.filter((c) => c.tf === f))])),
  };
}
export function planJobs(items, alerts, plan) {
  const jobs = [];
  for (const item of items) {
    const { p, cell } = item;
    const cues = findCues(p, firstAction(item), alerts);
    cell.tests = {};
    const rules = Object.fromEntries(candidates.map((key) => [key, key]));
    for (const key of rotation) if (rotate(p, cues[key])) rules['rotate-' + key] = key;
    if (plan) {
      rules.global = plan.global;
      rules.adaptive = plan.byFrame[p.tf];
    }
    for (const [key, choice] of Object.entries(rules)) {
      const cue = cues[choice];
      if (!cue) continue;
      cell.tests[key] = { choice, cue };
      for (const stress of [false, true]) jobs.push(makeJob(item, key, cue, stress));
    }
  }
  return jobs;
}
// The ETH-only ledger has one common mark. This is a sensitivity check,
// never an exit receipt or a profit assigned to an unfilled order.
export function cutoffMark(items, raw) {
  const equity = raw.equity?.at(-1);
  assert(
    equity &&
      equity.at === raw.end &&
      near(equity.equity, raw.startEquity + equity.realized + equity.unrealized),
    'Missing account mark',
  );
  const open = items.filter((x) => x.p.status === 'open');
  if (!open.length) {
    assert(near(equity.unrealized, 0));
    return null;
  }
  assert(
    open.every((x) => x.cell.verified && x.p.side === open[0].p.side && x.p.symbol === 'ETHUSD'),
    'Ambiguous account mark',
  );
  let units = 0,
    basis = 0;
  for (const { p } of open) {
    const n = sign(p) * p.qtyOpen * p.contractValue;
    units += n;
    basis += n * p.entryPrice;
  }
  const mark = (equity.unrealized + basis) / units;
  assert(Number.isFinite(mark) && mark > 0);
  return mark;
}

// Count recorded conflicts for which every observed opposite position
// would already have closed. Do not infer an admission, fill or P&L.
export function conflicts(items, events, key, scenario) {
  const ids = [];
  for (const s of events) {
    const ref = /ETH portfolio conflict with open (?:long|short) #(\d+)/.exec(s.action ?? '');
    if (!ref) continue;
    const blockers = items.filter(
      ({ p }) => p.side !== s.side && p.entryAt <= s.at && (p.exitAt ?? Infinity) > s.at,
    );
    if (!blockers.some((x) => x.p.id === Number(ref[1]))) continue;
    if (
      blockers.every(({ cell }) => {
        const rule = cell.tests?.[key];
        return rule && !rule.base.error && !rule.stress.error && rule[scenario].at < s.at;
      })
    )
      ids.push(s.id);
  }
  return ids;
}

export async function run(bytes, stream, signals, { mode, boundary, cut, plan }) {
  assert(['train', 'check', 'earlier', 'book'].includes(mode));
  const raw = JSON.parse(gunzipSync(bytes)),
    items = loadControls(raw);
  const hash = identity(bytes),
    source = identity(signals);
  const snapshot = JSON.parse(gunzipSync(signals));
  assert(Number.isSafeInteger(cut) && Number.isSafeInteger(boundary) && boundary < cut);
  const isTrain = mode === 'train';
  if (!isTrain) {
    assert(
      plan?.cut === cut && plan.boundary === boundary && plan.source === source,
      'Mismatched calibration',
    );
    if (mode !== 'earlier') assert(plan.hash === hash, 'Different controls');
    assert(
      [plan.global, ...frames.map((f) => plan.byFrame[f])].every(
        (k) => k === 'native' || candidates.includes(k),
      ),
    );
  }
  const controls = new Map(snapshot.signals.map((s) => [s.id, s]));
  for (const s of raw.signals) {
    const entry = controls.get(s.id);
    assert(
      entry && ['at', 'tf', 'side', 'symbol', 'bar_time', 'scanner_id'].every((k) => entry[k] === s[k]),
      'Signal does not match control',
    );
  }
  if (raw.entries) {
    const ids = new Set(snapshot.signals.filter((s) => s.at >= raw.begin && s.at < raw.end).map((s) => s.id));
    assert(
      ids.size === raw.entries.length && raw.entries.every((e) => ids.has(e.id)),
      'Missing window alerts',
    );
  }
  const span = {
    start: Math.min(...items.map((i) => i.p.entryAt)),
    end: Math.max(...items.map((i) => i.p.exitAt ?? 0)),
  };
  assert(snapshot.start <= span.start && snapshot.through >= span.end, 'Missing signal history');
  assert(
    snapshot.start <= span.start - 1800000 && (mode === 'earlier' || (span.start < cut && span.end >= cut)),
    'Need 30 minutes of context and controls covering the requested split',
  );
  const { alerts, errors } = readAlerts(snapshot, raw.assigned);
  const book = mode === 'book';
  if (book) assert(snapshot.through === raw.end, 'Book window does not match the signal cutoff');
  const mark = book ? cutoffMark(items, raw) : undefined;
  const expected = isTrain
    ? ['train']
    : mode === 'check'
      ? ['test', 'crossing']
      : book
        ? ['closed', 'marked']
        : ['earlier'];
  const selected = [];
  for (const item of items) {
    const { p, cell } = item;
    cell.group = cohort(cell, cut, boundary);
    if (
      book &&
      cell.verified &&
      cell.model === 'coordinated-depth-v1' &&
      cell.reason !== 'manual' &&
      (p.exitAt ?? Infinity) >= boundary
    ) {
      if (p.status === 'open') {
        cell.group = 'marked';
        cell.actual = net(p) + sign(p) * (mark - p.entryPrice) * p.qtyOpen * p.contractValue;
      } else cell.group = 'closed';
    }
    if (!expected.includes(cell.group)) continue;
    const s = controls.get(p.signalId);
    assert(s?.at <= p.entryAt, 'Native signal clock');
    cell.signal = s.id;
    cell.signalAt = s.at;
    cell.close = s.bar_time + parseInt(p.tf, 10) * 60000;
    assert(cell.close <= s.at, 'Native signal before its candle closed');
    cell.prior = context(p, cell.close - 1, alerts);
    cell.context = context(p, s.at, alerts);
    // Descriptive timing audit only. This diagnostic can be known later
    // than the entry and is never passed to any decision or ranking rule.
    cell.afterBatch = cell.close + 30000 < snapshot.through ? context(p, cell.close + 30000, alerts) : null;
    cell.fees = p.fees;
    cell.qty = p.qty;
    cell.firstAction = firstAction(item);
    if (!Number.isFinite(cell.firstAction)) cell.firstAction = null;
    selected.push(item);
  }
  const jobs = planJobs(selected, alerts, plan);
  const stats = await priceJobs(jobs, stream, hash);
  const rows = selected.map((x) => x.cell);
  const locked = isTrain ? { ...calibrate(rows), cut, boundary, hash, source } : plan;
  const keys = [
    ...candidates,
    ...rotation.map((k) => 'rotate-' + k),
    ...(isTrain ? [] : ['global', 'adaptive']),
  ];
  const summary = expected.flatMap((group) => {
    const slice = rows.filter((r) => r.group === group);
    return ['all', ...frames].flatMap((tf) =>
      keys.map((key) => ({
        group,
        tf,
        ...summarize(tf === 'all' ? slice : slice.filter((x) => x.tf === tf), key),
      })),
    );
  });
  let released;
  if (book) {
    const events = snapshot.signals.filter((s) => s.at >= boundary && s.at < raw.end);
    released = Object.fromEntries(
      keys.map((k) => [
        k,
        { base: conflicts(items, events, k, 'base'), stress: conflicts(items, events, k, 'stress') },
      ]),
    );
  }
  return {
    mode,
    promotionEligible: false,
    hash,
    source,
    span,
    stats,
    signals: { accepted: alerts.length, errors },
    plan: locked,
    summary,
    mark,
    released,
    rows,
  };
}
if (import.meta.main) {
  const [mode, controls, events, signals, start, split, training] = process.argv.slice(2);
  const plan = training ? JSON.parse(readFileSync(training, 'utf8')).plan : undefined;
  const input = createReadStream(events),
    stream = createGunzip();
  input.on('error', (e) => stream.destroy(e));
  const output = await run(readFileSync(controls), input.pipe(stream), readFileSync(signals), {
    mode,
    boundary: Number(start),
    cut: Number(split),
    plan,
  });
  process.stdout.write(JSON.stringify(output) + '\n');
}
