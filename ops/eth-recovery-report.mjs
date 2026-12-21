import assert from 'node:assert/strict';
import { createReadStream, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createGunzip, gunzipSync } from 'node:zlib';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { frameMs, scope } from './eth-combined.mjs';
import { csv } from './eth-combined-report.mjs';
import { identity } from './eth-momentum-tape.mjs';
import { metrics, outcome, verify } from './eth-runner-report.mjs';
import { attachTests, firstBreak, tests, withLevel } from './eth-recovery.mjs';
import { priceExit } from '../server/src/paper/exitExecution.ts';
import { loadControls } from './eth-exit-controls.mjs';

async function* lines(file) {
  const input = createReadStream(file),
    unzip = createGunzip();
  input.on('error', (e) => unzip.destroy(e));
  yield* createInterface({ input: input.pipe(unzip), crlfDelay: Infinity });
}
const interrupted = (c) => c.results.failure.base.error ?? c.results.failure.stress.error;
const failedLevel = (rule) => ['failedLevel', 'lostTwice'].includes(rule[1]);

async function trace(data, full, frame, dir) {
  const active = full.filter((c) => interrupted(c) === 'Interrupted depth');
  const controls = new Map(loadControls(data).map((item) => [item.p.id, item]));
  const books = [];
  for await (const line of lines(join(dir, 'events.gz'))) {
    if (!line.startsWith('{"kind":"book"') && !line.startsWith('{"kind":"gap"')) continue;
    const e = JSON.parse(line);
    if (e.kind === 'book') delete e.quote;
    books.push(e);
  }
  const raw = [];
  let previous, prior;
  for await (const line of lines(join(dir, 'tape.gz'))) {
    if (!line.includes('"source":"maker-execution-depth"') || line.includes('"kind":"trade"')) continue;
    const e = JSON.parse(line),
      t = e.receivedAt;
    if (e.kind === 'gap') {
      const reset =
        e.payload.why === 'sequence gap' &&
        previous?.kind === 'snapshot' &&
        prior?.kind === 'update' &&
        prior.payload.seq === previous.payload.seq &&
        t - previous.receivedAt >= 0 &&
        t - previous.receivedAt <= 1000;
      raw.push({ at: t, reason: reset ? 'sequence gap after duplicate-sequence snapshot' : e.payload.why });
    }
    if (e.kind !== 'checkpoint') {
      prior = previous;
      previous = e;
    }
  }
  return active.map((c) => {
    const { p, market } = controls.get(c.id);
    const until = Math.min(
      ...[...market.values()].map((x) => x.trigger),
      ...p.fills.filter((f) => !['entry', 'funding'].includes(f.reason)).map((f) => f.at),
    );
    const b = firstBreak(c, books, until);
    assert(b, 'Depth exclusion needs a documented cause');
    const restored = books.find(
      (x) =>
        x.at >= b.at &&
        x.kind === 'book' &&
        x.book.exchangeAt >= c.entryAt &&
        priceExit(x.book, c.side, c.qty, x.at, 1000).qty === c.qty,
    );
    const evidence = raw.find((x) => x.at >= b.at && x.at < (restored?.at ?? until));
    const limited = frame.find((x) => x.id === c.id);
    return {
      id: c.id,
      scanner: c.scanner,
      tf: c.tf,
      side: c.side,
      entryAt: c.entryAt,
      entryEvidence: c.trial.status,
      lastBook: b.last,
      firstBreak: b.at,
      elapsedMs: b.at - c.entryAt,
      rawGapAt: evidence?.at ?? null,
      cause:
        evidence?.reason ?? (b.kind === 'silence' ? 'no fresh executable book' : 'recorder invalidation'),
      nextBook: restored?.at ?? null,
      intervalMs: restored ? restored.at - b.last : null,
      firstFrameUntil: limited.watchUntil,
      firstFrameResult: interrupted(limited) ?? 'matched',
      fullResult: interrupted(c),
      net: c.actual,
    };
  });
}

export async function build(dir, out) {
  const file = (n) => join(dir, n);
  const bytes = readFileSync(file('controls.gz')),
    data = JSON.parse(gunzipSync(bytes));
  const candles = gunzipSync(readFileSync(file('candles.gz')))
    .toString()
    .trim()
    .split('\n')
    .map((x) => JSON.parse(x));
  const sets = {},
    receipts = {},
    hashes = {};
  for (const [mode, name] of [
    ['runners', 'runner.json'],
    ['firstFrame', 'first.json'],
  ]) {
    const bytesRun = readFileSync(file(name)),
      run = JSON.parse(bytesRun);
    assert(
      run.mode === mode &&
        run.controls === identity(bytes) &&
        run.start === data.start &&
        run.cutoff === data.cutoff &&
        run.promotionEligible === false,
    );
    if (mode === 'firstFrame') for (const c of run.cells) assert(c.watchUntil === c.entryAt + frameMs(c.tf));
    receipts[mode] = await verify(data, run, lines(file('events.gz')));
    hashes[mode] = identity(bytesRun);
    sets[mode] = attachTests(data, run.cells, candles);
  }
  const full = sets.runners,
    frame = sets.firstFrame;
  assert.deepEqual(
    frame.map((c) => [c.id, c.actual, c.trial]),
    full.map((c) => [c.id, c.actual, c.trial]),
  );
  const gaps = await trace(data, full, frame, dir);
  const output = [],
    policies = [],
    decisions = [],
    longs = [];
  const groups = [
    ['All', 'All'],
    ...['1m', '3m', '5m', '15m', '30m'].map((k) => ['All', k]),
    ...data.assigned,
  ];
  for (const [variant, rule] of Object.entries(tests)) {
    for (const horizon of rule[2] ? ['runners', 'firstFrame'] : ['entry']) {
      const rows = horizon === 'firstFrame' ? frame : full;
      const xs = failedLevel(rule) ? rows.map(withLevel) : rows;
      for (const [scanner, tf] of groups) {
        const positions = xs.filter(
          (c) => (scanner === 'All' || c.scanner === scanner) && (tf === 'All' || c.tf === tf),
        );
        output.push({ scanner, tf, horizon, ...metrics(positions, variant, false, rule) });
      }
      for (const g of Map.groupBy(xs, scope).values()) {
        const { scanner, tf, side, policy, source, model } = g[0];
        policies.push({
          scanner,
          tf,
          side,
          source,
          policy,
          model,
          horizon,
          ...metrics(g, variant, true, rule),
        });
      }
      for (const c of xs) {
        const x = outcome(c, variant, rule);
        decisions.push({
          id: c.id,
          scanner: c.scanner,
          tf: c.tf,
          side: c.side,
          horizon,
          variant,
          actual: c.actual,
          excluded: x.error ?? '',
          skipped: x.skip,
          net: x.base?.net,
          stress: x.stress?.net,
          fees: x.base?.fees,
          triggered: x.base?.triggered,
          cut: x.win && !x.skip && x.base.net < c.actual - 1e-8,
        });
      }
    }
  }
  for (const c of full.filter(
    (c) => c.scanner === 'strat-trap-vwap-engine-author-native' && c.tf === '1m' && c.side === 'long',
  )) {
    longs.push({
      id: c.id,
      entryAt: c.entryAt,
      signal: c.signalPrice,
      kind: c.trial.kind,
      level: c.trial.level,
      initialAsk: c.trial.initial,
      finalAsk: c.trial.final,
      chased: c.trial.chase,
      noImprovement: c.trial.noImprovement,
      lostLevel: c.trial.failedLevel,
      lostTwice: c.trial.lostTwice,
      reason: c.reason,
      net: c.actual,
      fees: c.fees,
      depth: interrupted(c) ?? 'matched',
    });
  }
  const summary = groups.map(([scanner, tf]) => {
    const by = (variant, horizon) =>
      output.find(
        (x) => x.scanner === scanner && x.tf === tf && x.variant === variant && x.horizon === horizon,
      );
    const real = by('stratLongCap', 'entry'),
      full = by('stratLongAndProtect', 'runners'),
      frame = by('stratLongAndProtect', 'firstFrame');
    const exit = by('protection', 'runners');
    return {
      scanner,
      tf,
      closed: real.closed,
      wins: real.originalWins,
      WR: real.originalWR,
      net: real.originalNet,
      fees: real.originalFees,
      stops: real.stops,
      capFills: real.filled,
      capWR: real.baseWR,
      capNet: real.baseNet,
      capStops: real.baseStops,
      capWinnersMissed: real.missedWinners,
      matched: full.matched,
      excluded: full.excluded,
      matchedWR: full.originalWR,
      matchedNet: full.originalNet,
      matchedStops: full.stops,
      exitWR: exit.baseWR,
      exitNet: exit.baseNet,
      exitStressNet: exit.stressNet,
      combinedFills: full.filled,
      combinedWR: full.baseWR,
      combinedNet: full.baseNet,
      combinedStressNet: full.stressNet,
      combinedSL: full.baseStops,
      bigWinners: full.bigWinners,
      bigKept: full.baseBigKept,
      missed: full.missedWinners,
      winnersCut: full.baseWinnersCut,
      frameMatched: frame.matched,
      frameOriginalWR: frame.originalWR,
      frameOriginalNet: frame.originalNet,
      frameFills: frame.filled,
      frameWR: frame.baseWR,
      frameNet: frame.baseNet,
      frameStressNet: frame.stressNet,
    };
  });
  const manifest = {
    start: data.start,
    cutoff: data.cutoff,
    controls: identity(bytes),
    hashes,
    receipts,
    assignments: data.assigned.length,
    positions: full.length,
    unfinished: data.unfinished.length,
    missingPairs: full.filter((c) => c.trial.status !== 'checked').length,
    interruptions: gaps.length,
    firstFrameMatched: gaps.filter((c) => c.firstFrameResult === 'matched').length,
    reviewReady: policies.filter((v) => v.reviewReady).length,
    promotionEligible: false,
  };
  mkdirSync(out, { recursive: true, mode: 0o700 });
  for (const [k, rows] of Object.entries({
    gaps,
    'scanner-timeframes': summary,
    comparisons: output,
    policies,
    decisions,
    'strat-longs': longs,
  })) {
    csv(join(out, k + '.csv'), rows);
  }
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
  return manifest;
}
if (import.meta.main) console.log(await build(...process.argv.slice(2)));
