// Fixed-entry replay. Actual Paper orders always have first claim on liquidity.
// A result with any path gap stays out of matched performance.
import assert from 'node:assert/strict';
import { createReadStream, readFileSync } from 'node:fs';
import { createGunzip, gunzipSync } from 'node:zlib';
import { createInterface } from 'node:readline';
import { priceExit } from '../server/src/paper/exitExecution.ts';
import { loadControls, near, applyFunding } from './eth-exit-controls.mjs';
import { extensionStudy } from './eth-tp3-extension.mjs';
import { entryCostStudy } from './eth-entry-cost.mjs';
import { identity } from './eth-momentum-tape.mjs';
import { variants, createRun, enabled, eligible, onBook, onPrint, settleOriginal } from './eth-momentum.mjs';

export function agreeing(known, item) {
  const { p } = item;
  const scanners = new Set([p.scannerId]);
  for (const { p: q, cell } of known) {
    if (
      cell.verified &&
      q.side === p.side &&
      q.entryAt <= p.entryAt &&
      (q.exitAt == null || q.exitAt > p.entryAt)
    )
      scanners.add(q.scannerId);
  }
  return scanners.size;
}
function start(item, agree) {
  const { p, cfg, cell, market } = item;
  cell.agree = agree;
  cell.results = {};
  if (!cell.verified || p.status !== 'closed' || p.exitReason === 'manual') return;
  if (!eligible(p) || cfg.breakEvenAfterTp1 || p.fills.some((f) => /^tp[12]$/.test(f.reason))) {
    cell.excluded = 'Existing partial or incomplete ladder';
    return;
  }
  const until = Math.min(
    ...[...market.values()].map((m) => m.trigger),
    ...p.fills.filter((f) => f.reason !== 'entry' && f.reason !== 'funding').map((f) => f.at),
  );
  assert(Number.isSafeInteger(until) && until >= p.entryAt);
  const runs = variants
    .filter((k) => enabled(k, p, agree))
    .flatMap((k) => [createRun(p, k), createRun(p, k, true)]);
  const check = createRun(p, 'all');
  assert(near(settleOriginal(check, item), cell.actual), 'No-action replay differs from ledger');
  return { item, runs, last: p.entryAt, until, cursor: 1, stop: p.slOriginal, amend: 0 };
}
function finish(s) {
  const {
    item: { cell },
    until,
    last,
  } = s;
  if (until - last > 3000) cell.excluded ??= 'Missing depth before original exit';
  if (cell.excluded) return;
  for (const run of s.runs) {
    const result = (cell.results[run.key] ??= {});
    const changed = run.events.length > 0;
    const value = settleOriginal(run, s.item, s.cursor);
    if (!changed) assert(near(value, cell.actual), 'Passive replay mismatch');
    result[run.stressed ? 'stress' : 'base'] = {
      value,
      changed,
      cycles: run.cycles,
      attempts: run.attempts,
      rejections: run.rejections,
      fees: run.x.fees,
      events: changed ? run.events : [],
    };
  }
}
function advance(s, at) {
  const {
    item: { p, stops },
    runs,
  } = s;
  while (s.cursor < p.fills.length && p.fills[s.cursor].at <= at) {
    const f = p.fills[s.cursor++];
    assert(f.reason === 'funding', 'Only funding can precede first action');
    for (const run of runs) applyFunding(run.x, f, p.qty);
  }
  while (stops[s.amend]?.active_at <= at) {
    s.stop = stops[s.amend++].stop;
  }
}
export function processEvent(active, e, liquidity) {
  const left = new Map();
  for (const [id, s] of active) {
    const {
      item: { p, cell },
      runs,
    } = s;
    if (e.at >= s.until) {
      finish(s);
      active.delete(id);
      continue;
    }
    if (e.kind === 'gap' || e.at - s.last > 3000) {
      cell.excluded = e.kind === 'gap' ? 'Depth interruption' : 'Depth gap over three seconds';
      active.delete(id);
      continue;
    }
    advance(s, e.at);
    if (e.kind === 'book') {
      const b = e.book;
      const walk = priceExit(b, p.side, p.qty, e.at, 1000);
      if (b.exchangeAt >= p.entryAt && walk.qty === p.qty && !walk.error) s.last = e.at;
      for (const run of runs)
        if (run.wait) {
          const bucket = [run.key, run.stressed, p.side].join('/');
          const used = liquidity.get(bucket) ?? (p.side === 'long' ? e.askUsed : e.bidUsed);
          const qty = onBook(run, s.item, e, used, s.stop);
          if (qty) liquidity.set(bucket, used + qty);
        }
    } else {
      assert.equal(e.kind, 'trade');
      for (const run of runs) {
        const k = run.key + Number(run.stressed);
        const n = left.get(k) ?? e.trade.qty - e.reserved;
        const filled = onPrint(run, s.item, e.trade, e.at, n, s.stop);
        assert(filled >= 0 && filled <= n);
        left.set(k, n - filled);
      }
    }
  }
}
export function compare(cells, key) {
  const paired = cells.filter((c) => c.results?.[key]?.base && c.results[key].stress);
  let actual = 0,
    value = 0,
    stress = 0,
    fees = 0,
    changed = 0,
    cycles = 0,
    attempts = 0,
    improved = 0,
    worse = 0,
    winnersCut = 0,
    winnersLost = 0,
    lossToWin = 0,
    stopToWin = 0,
    reloadedTrades = 0,
    reloadDelta = 0,
    reloadStress = 0;
  const reasons = {};
  for (const c of paired) {
    const r = c.results[key],
      v = r.base.value;
    actual += c.actual;
    value += v;
    stress += r.stress.value;
    fees += r.base.fees;
    changed += Number(r.base.changed);
    cycles += r.base.cycles;
    attempts += r.base.attempts;
    reloadedTrades += Number(r.base.cycles > 0);
    improved += Number(v > c.actual + 1e-8);
    worse += Number(v < c.actual - 1e-8);
    winnersCut += Number(c.actual > 0 && v < c.actual - 1e-8);
    winnersLost += Number(c.actual > 0 && v <= 0);
    lossToWin += Number(c.actual < 0 && v > 0);
    stopToWin += Number(c.reason === 'sl' && c.actual < 0 && v > 0);
    if (key.endsWith('-reload')) {
      const orig = c.results[key.replace('-reload', '')];
      reloadDelta += v - orig.base.value;
      reloadStress += r.stress.value - orig.stress.value;
    }
    for (const [k, n] of Object.entries(r.base.rejections)) reasons[k] = (reasons[k] ?? 0) + n;
  }
  return {
    key,
    controls: paired.length,
    changed,
    attempts,
    cycles,
    reloadedTrades,
    actual,
    value,
    fees,
    delta: value - actual,
    stress,
    stressDelta: stress - actual,
    improved,
    worse,
    winnersCut,
    winnersLost,
    lossToWin,
    stopToWin,
    reloadDelta,
    reloadStress,
    reasons,
  };
}
export function results(items, stats, through) {
  const cells = items.map((x) => x.cell);
  const automatic = cells.filter((x) => x.actual != null && x.reason !== 'manual');
  const groups = Object.values(
    Object.groupBy(automatic, (c) => JSON.stringify([c.scanner, c.tf, c.source, c.policy])),
  );
  const byPolicy = groups.flatMap((g) =>
    variants.map((k) => {
      const { scanner, tf, source, policy, model } = g[0];
      return { scanner, tf, source, policy, model, automatic: g.length, ...compare(g, k) };
    }),
  );
  const summary = variants.map((k) => compare(automatic, k));
  return { mode: 'offline', promotionEligible: false, through, stats, summary, byPolicy, cells };
}
export async function study(bytes, stream, extensionsOnly = false) {
  const data = JSON.parse(gunzipSync(bytes));
  const items = loadControls(data);
  const extra = extensionStudy(items, data);
  const costs = entryCostStudy(data);
  const active = new Map(),
    known = [],
    liquidity = new Map();
  let stats,
    through,
    clock = 0,
    n = 0,
    prev,
    quotedBooks = 0;
  for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
    const e = JSON.parse(line);
    if (e.kind === 'start') {
      assert(!through && identity(bytes) === e.controls, 'Mismatched controls');
      through = e.through;
      continue;
    }
    assert(through && !stats && Number.isSafeInteger(e.at) && e.at >= clock, 'Invalid event order');
    clock = e.at;
    if (e.kind === 'end') {
      stats = e.stats;
      continue;
    }
    extra.tick(e);
    if (extensionsOnly) continue;
    while (n < items.length && items[n].p.entryAt <= clock) {
      const item = items[n++];
      costs.start(item);
      const state = start(item, agreeing(known, item));
      if (state) active.set(item.p.id, state);
      known.push(item);
    }
    if (e.kind === 'book') {
      if (e.quote) quotedBooks++;
      const k = e.book.exchangeAt + '/' + e.book.seq;
      if (prev !== k) liquidity.clear();
      prev = k;
    }
    costs.tick(e);
    processEvent(active, e, liquidity);
  }
  assert(stats && clock >= through, 'Incomplete tape');
  if (extensionsOnly)
    return {
      mode: 'extensions-only',
      promotionEligible: false,
      stats,
      through,
      cells: items.map((x) => x.cell),
      extensions: extra.finish(),
    };
  assert(quotedBooks > 0, 'Reloads need the execution quote stream');
  stats.quotedBooks = quotedBooks;
  assert(
    items.every((o) => o.cell.actual == null || o.cell.results),
    'Controls missing',
  );
  for (const s of active.values()) finish(s);
  costs.finish();
  return { ...results(items, stats, through), extensions: extra.finish() };
}
if (import.meta.main) {
  const [, , controls, events] = process.argv;
  const stream = createReadStream(events),
    unzip = createGunzip();
  stream.on('error', (e) => unzip.destroy(e));
  console.log(
    JSON.stringify(
      await study(readFileSync(controls), stream.pipe(unzip), process.argv[4] === '--extensions-only'),
    ),
  );
}

// Share the identical validated path, funding and terminal settlement with
// fixed-entry scale-out experiments. No additional routing or live policies.
export { start as startReplay, finish as finishReplay };
