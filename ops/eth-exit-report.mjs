// Combine independent replays only by exact identity. All rows remain diagnostic.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { assessRetreat, RETREAT_REVIEW } from '../server/src/research/retreatEvidence.ts';
import { near } from './eth-exit-controls.mjs';
import { guards, partials } from './eth-exit-study.mjs';

const retreats = ['retreat15', 'retreat25', 'retreat35'];
export const rules = [...retreats, ...guards, ...partials];
function attachRetreat(report, r) {
  assert(r.through === report.through && r.promotionEligible === false, 'Wrong replay cut or scope');
  const ids = new Map(report.controls.map((c) => [c.id, c]));
  const cohort = new Map(r.groups.map((g) => [g.rule + '/' + g.policyId, g]));
  const seen = new Set();
  for (const x of r.cohort) {
    const c = ids.get(x.position_id),
      g = cohort.get(x.rule + '/' + c?.policy);
    assert(
      g &&
        g.sourceHash === c.source &&
        g.scanner === c.scanner &&
        g.tf === c.tf &&
        g.book === 0 &&
        g.symbol === 'ETHUSD' &&
        c.actual != null,
      'Mismatched retreat cohort',
    );
    const m = /^scanner-profit-retreat-guard(?:-(25|35))?-v1:/.exec(x.rule);
    assert(m, 'Unexpected rule version');
    const k = 'retreat' + (m[1] ?? 15),
      id = k + '/' + c.id;
    assert(!seen.has(id), 'Duplicate cohort');
    seen.add(id);
    if (!c.results) continue;
    const result = (c.results[k] = { rule: x.rule, peak: x.peak });
    if (x.status === 'unchanged' && Number.isFinite(x.gap) && x.gap <= 3000) {
      result.candidate = c.actual;
      result.stress = c.actual;
    } else if (x.status === 'triggered') {
      const pair = r.trials.filter(
        (t) => t.position_id === c.id && (t.rule === x.rule || t.rule === x.rule + ':stress'),
      );
      const base = pair.find((t) => t.rule === x.rule),
        stress = pair.find((t) => t.rule !== x.rule);
      if (
        pair.length !== 2 ||
        !base ||
        !stress ||
        !pair.every((t) => t.status === 'filled' && near(t.actual_net, c.actual) && Number.isFinite(t.net))
      ) {
        result.error = 'Missing paired retreat receipts';
        continue;
      }
      result.trigger = base.trigger_at;
      result.candidate = base.net;
      result.stress = stress.net;
    } else result.error = x.reason ?? 'Unverified retreat path';
  }
}
export function measure(rows, key, excludeEarly = false) {
  const partial = partials.includes(key);
  const closed = rows.filter((c) => c.actual != null && c.reason !== 'manual');
  const pairs = [],
    exclusions = {};
  const miss = (reason) => (exclusions[reason] = (exclusions[reason] ?? 0) + 1);
  for (const c of closed) {
    const r = c.results?.[key];
    if (!c.verified) {
      miss(c.error || 'Unverified control');
      continue;
    }
    if (excludeEarly && c.exitClock === 'early') {
      miss('Pre-arrival exchange time');
      continue;
    }
    if (!r || r.error || !Number.isFinite(r.candidate) || !Number.isFinite(r.stress)) {
      miss(r?.error ?? 'Missing observation');
      continue;
    }
    pairs.push({
      id: c.id,
      entryAt: c.entryAt,
      exitAt: c.exitAt,
      risk: c.risk,
      actual: c.actual,
      triggered: !!r.trigger,
      sl: c.reason === 'sl',
      candidate: r.candidate,
      stress: r.stress,
    });
  }
  // The existing research screen is an additional veto. Retrospective tests can
  // never certify prospective continuity, even if every comparison is green.
  const a = assessRetreat(pairs, closed.length, false);
  const stopHits = pairs.filter((p) => p.triggered && p.sl);
  const count = (f) => pairs.filter(f).length;
  const {
    actualNet,
    candidateNet,
    stressNet,
    entryDays,
    controls,
    triggers,
    winnersCut,
    winnersLost,
    stressWinnersCut,
    coverage,
    blockers,
    stopsBefore,
  } = a;
  assert(!a.reviewReady && a.paperAction === 'keep-current');
  return {
    automatic: closed.length,
    controls,
    entryDays,
    coverage,
    triggers,
    actualNet,
    candidateNet,
    stressNet,
    delta: candidateNet - actualNet,
    stressDelta: stressNet - actualNet,
    stopsBefore,
    stopsAvoided: partial ? 0 : stopHits.length,
    stopsReduced: partial ? stopHits.filter((t) => t.candidate > t.actual + 1e-8).length : 0,
    stoppedToGreen: stopHits.filter((t) => t.actual < 0 && t.candidate > 0).length,
    winnersCut,
    winnersLost,
    stressWinnersCut,
    improved: count((p) => p.candidate > p.actual + 1e-8),
    worse: count((p) => p.candidate < p.actual - 1e-8),
    earlyRed: count((p) => p.triggered && p.candidate < 0),
    firstStressR: a.first.stressDeltaR,
    laterStressR: a.later.stressDeltaR,
    exclusions,
    blockers,
    action: 'hold',
  };
}
export function summarize(assigned, controls) {
  const rows = [];
  const byPair = Map.groupBy(controls, (c) => c.scanner + '/' + c.tf);
  const cells = new Map(assigned.map(([s, t]) => [s + '/' + t, [s, t]]));
  for (const c of controls) cells.set(c.scanner + '/' + c.tf, [c.scanner, c.tf]);
  for (const [id, [scanner, tf]] of cells) {
    const groups = Map.groupBy(byPair.get(id) ?? [], (c) => [c.policy, c.source].join('/'));
    if (!groups.size) groups.set('', []);
    for (const group of groups.values()) {
      const c = group[0];
      for (const key of rules)
        rows.push({
          scanner,
          tf,
          source: c?.source ?? null,
          policy: c?.policy ?? null,
          model: c?.model ?? 'no trades',
          rule: key,
          ruleVersion: group.find((x) => x.results?.[key]?.rule)?.results[key].rule ?? key + '-v1',
          open: group.filter((x) => x.actual == null).length,
          manual: group.filter((x) => x.reason === 'manual').length,
          ...measure(group, key),
          postArrivalExits: measure(group, key, true),
        });
    }
  }
  return rows;
}
export function combine(dirs) {
  const all = new Map(),
    inputs = [];
  let assigned;
  for (const dir of dirs) {
    const read = (f) => JSON.parse(readFileSync(join(dir, f), 'utf8'));
    const d = read('result.json'),
      r = read('retreat.json');
    const data = JSON.parse(gunzipSync(readFileSync(join(dir, 'controls.gz'))));
    assert(d.cutoff === data.cutoff && d.controls.length === data.positions.length && d.stats.prints > 0);
    const positions = new Map(data.positions.map((x) => [x.id, x]));
    attachRetreat(d, r);
    assigned = d.assigned;
    inputs.push({ cutoff: d.cutoff, through: d.through, stats: d.stats, retreatErrors: r.errors });
    const observers = Map.groupBy(data.observers, (x) => x.position_id);
    for (const c of d.controls) {
      const p = positions.get(c.id);
      assert(p?.policy_id === c.policy && p.entry_at === c.entryAt && (p.exit_at ?? null) === c.exitAt);
      c.observed = (observers.get(c.id) ?? [])
        .filter((x) => x.entry_at === c.entryAt)
        .map((x) => ({ rule: x.rule, status: x.status, reason: x.reason }));
      const old = all.get(c.id);
      if (old) {
        assert(
          old.policy === c.policy && old.entryAt === c.entryAt && old.actual == null,
          'Duplicate closed trade or changed identity',
        );
      }
      all.set(c.id, c);
    }
  }
  const controls = [...all.values()];
  return {
    mode: 'Offline ETH Paper only',
    promotionEligible: false,
    criteria: RETREAT_REVIEW,
    inputs,
    assigned,
    controls,
    rows: summarize(assigned, controls),
  };
}
if (import.meta.main) {
  assert(process.argv.length > 2, 'Pass at least one private replay directory');
  console.log(JSON.stringify(combine(process.argv.slice(2))));
}
