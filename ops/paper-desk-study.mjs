// Reuse cryptographically bound, independently reconciled entry and exit receipts.
// Never synthesize a trade for a blocked order or give a hypothetical fill capacity credit.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { rank, lanes, blocked } from '../server/src/desks/ethRanking.ts';
import { csv } from './eth-combined-report.mjs';
import { scope } from './eth-combined.mjs';
import { AGENT_VERSION } from '../server/src/research/ethAgentPolicy.ts';

function read(dir, key) {
  return JSON.parse(readFileSync(join(dir, key)));
}
const digest = (b) => createHash('sha256').update(b).digest('hex');
export function windowData(dir, run) {
  const raw = readFileSync(join(dir, 'controls.gz'));
  const manifest = read(run, 'COMPLETE'),
    pin = read(run, 'input.json');
  assert(manifest.id === pin.id && pin.files['controls.gz'] === digest(raw));
  for (const [file, hash] of Object.entries(pin.files))
    assert.equal(digest(readFileSync(join(dir, file))), hash);
  const file = join(run, 'replay.json');
  const verified = JSON.parse(
    execFileSync('python3', ['-I', new URL('./eth-entry-verify.py', import.meta.url).pathname, dir, file]),
  );
  assert(
    verified.verified &&
      verified.digest === manifest.artifacts['replay.json'] &&
      verified.digest === digest(readFileSync(file)),
  );
  const data = JSON.parse(gunzipSync(raw)),
    replay = read(run, 'replay.json');
  assert(replay.promotionEligible === false);
  return { data, replay };
}
export function evaluateEntry(c, call, s) {
  if (!call) return null;
  assert(
    call.id === s.id &&
      s.position_id === c.id &&
      c.scanner === call.scanner &&
      c.tf === call.tf &&
      c.side === call.side &&
      c.policy === call.policy &&
      c.source === call.source &&
      c.closeAt === call.bar_close &&
      s.at <= call.at &&
      call.at <= call.recorded &&
      call.recorded <= c.ready,
  );
  const { review: v } = JSON.parse(call.snapshot);
  assert(v.at === call.at && v.version === AGENT_VERSION);
  if (v.market)
    assert(
      v.market.at <= v.at &&
        v.market.exchange <= v.at &&
        v.market.received <= v.at &&
        (!v.market.lastTrade || v.market.lastTrade <= v.at),
    );
  return rank({
    ...c,
    at: s.at,
    stop: s.sl,
    price: s.price,
    review: {
      at: v.at,
      indicators: v.indicators,
      weakHistory: v.weakHistory,
      support: v.chief.with,
      against: v.chief.against,
      opposed: v.chief.opposed,
      sniper: v.sniper,
      flow: v.market?.flow ?? null,
      depth: v.context?.depth ?? null,
    },
  });
}
export function measure(rows, k) {
  const n = rows.length;
  const sum = (fn) => rows.reduce((a, x) => a + fn(x), 0);
  const wins = sum((x) => +(x[k] > 0)),
    skips = sum((x) => +(k === 'reserve' && x.withheld === true));
  return {
    closed: n - skips,
    skips,
    wins,
    wr: n > skips ? (100 * wins) / (n - skips) : null,
    net: n ? sum((x) => x[k]) : null,
    cut: sum((x) => +(x.actual > 0 && x[k] < x.actual - 1e-8)),
    changed: sum((x) => +(Math.abs(x[k] - x.actual) > 1e-8)),
  };
}
export function analyze({ data, replay }, calls) {
  const positions = new Map(data.positions.map((p) => [p.id, p])),
    signals = new Map(data.signals.map((s) => [s.id, s]));
  const rows = [],
    budgets = new Map();
  const all = replay.cells;
  for (const c of all) {
    const p = positions.get(c.id),
      s = signals.get(p.signal_id),
      call = calls.get(s.id);
    const score = evaluateEntry(c, call, s);
    if (!Object.values(c.results).every((v) => !v.base.error && !v.stress.error)) continue;
    const before = all
      .filter((t) => scope(t) === scope(c) && t.exitAt < s.at)
      .sort((a, b) => b.exitAt - a.exitAt)[0];
    const reentry = before?.reason === 'sl';
    const rule =
      score?.points == null
        ? null
        : score.plan === 'First book'
          ? 'arrival'
          : reentry || score.plan === 'Reclaim'
            ? 'reclaim'
            : 'pullback';
    const outcome = (clock) => {
      const original = { value: c.actual, fees: c.fees, stopped: c.reason === 'sl' };
      const entry = rule ? c.results[rule][clock] : original;
      const exit = c.results['earned-turn'][clock];
      // Never combine two changed legs with incompatible protection clocks.
      const choice = entry.early ? entry : exit;
      const f = choice.early ?? choice.retreat;
      if (f) {
        const side = (c.side === 'long') === !!choice.early ? 'ask' : 'bid';
        const key = [clock, side, f.exchange].join('/');
        const used = budgets.get(key) ?? [];
        assert(
          !used.some(([lo, hi]) => lo < f.used + p.qty && hi > f.used),
          'Concurrent trials reuse the same depth',
        );
        used.push([f.used, f.used + p.qty]);
        budgets.set(key, used);
      }
      return {
        entry: entry.value,
        exit: exit.value,
        net: choice.value,
        fees: choice.fees,
        stopped: choice.stopped,
      };
    };
    const base = outcome('base'),
      stress = outcome('stress');
    // A separate scarcity test. Skips earn zero, even if another signal would like that slot.
    const withheld = score?.points != null && score.points < 3;
    rows.push({
      id: c.id,
      scanner: c.scanner,
      tf: c.tf,
      side: c.side,
      source: c.source,
      policy: c.policy,
      entryAt: c.entryAt,
      reason: c.reason,
      actual: c.actual,
      fees: c.fees,
      points: score?.points ?? null,
      rule,
      reentry,
      withheld,
      reserve: withheld ? 0 : c.actual,
      entry: base.entry,
      exit: base.exit,
      joint: base.net,
      stress: stress.net,
      testFees: base.fees,
      stressFees: stress.fees,
      stopped: base.stopped,
    });
  }
  const opened = new Set(
    data.signals.filter((s) => s.action === 'opened').map((s) => s.bar_time + Number.parseInt(s.tf) * 60000),
  );
  const capacity = data.signals.filter(blocked);
  const groups = [
    ['All', all],
    ...lanes.map((tf) => [tf, all.filter((x) => x.tf === tf)]),
    [
      'STRAT Trap 1m',
      all.filter((x) => x.tf === '1m' && x.scanner === 'strat-trap-vwap-engine-author-native'),
    ],
  ];
  const metrics = (group, xs) => {
    const ids = new Set(xs.map((x) => x.id));
    const paired = rows.filter((r) => ids.has(r.id));
    return {
      group,
      total: xs.length,
      paired: paired.length,
      stopsAvoided: paired.filter((r) => r.reason === 'sl' && !r.stopped).length,
      ...Object.fromEntries(
        ['actual', 'entry', 'exit', 'joint', 'stress', 'reserve'].map((k) => [k, measure(paired, k)]),
      ),
    };
  };
  const scopes = [...Map.groupBy(all, scope)].map(([k, xs]) => metrics(k, xs));
  const scanners = data.assigned.map(([scanner, tf]) =>
    metrics(
      scanner + ' / ' + tf,
      all.filter((c) => c.scanner === scanner && c.tf === tf),
    ),
  );
  return {
    rows,
    scopes,
    scanners,
    view: {
      start: data.start,
      through: data.cutoff,
      signals: signals.size,
      capacity: capacity.length,
      competing: capacity.filter((s) => opened.has(s.bar_time + Number.parseInt(s.tf) * 60000)).length,
      decisions: rows.filter((x) => x.rule).length,
      groups: groups.map((g) => metrics(...g)),
      scanners,
    },
  };
}
if (import.meta.main) {
  const [dir, file, ...inputs] = process.argv.slice(2);
  assert(inputs.length && inputs.length % 2 === 0);
  const list = JSON.parse(readFileSync(file)),
    calls = new Map(list.map((x) => [x.id, x]));
  assert.equal(list.length, calls.size);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const windows = [],
    observations = [],
    comparisons = [];
  for (let i = 0; i < inputs.length; i += 2) {
    const result = analyze(windowData(inputs[i], inputs[i + 1]), calls);
    assert(!i || windows.at(-1).through <= result.view.start);
    windows.push(result.view);
    observations.push(...result.rows);
    for (const m of [...result.view.groups, ...result.scanners, ...result.scopes]) {
      for (const arm of ['actual', 'entry', 'exit', 'joint', 'stress', 'reserve'])
        comparisons.push({
          start: result.view.start,
          group: m.group,
          total: m.total,
          paired: m.paired,
          arm,
          ...m[arm],
        });
    }
    console.log(result.view.decisions, JSON.stringify(result.view.groups[0]));
  }
  assert.equal(new Set(observations.map((x) => x.id)).size, observations.length);
  csv(join(dir, 'decisions.csv'), observations);
  csv(join(dir, 'comparisons.csv'), comparisons);
  writeFileSync(
    join(dir, 'study.json'),
    JSON.stringify({ version: 1, desk: 'eth', promotionEligible: false, windows }),
    { mode: 0o600 },
  );
}
