// Offline only. Run with Node 24, a fixed UTC cut and one or more non-overlapping
// private tape directories from eth-agent-study. No orders, settings or promotions.
// node ops/eth-winner-study.mjs CUT FIRST_DIRECTORY [NEXT_DIRECTORY ...] > private.json
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";
import { study } from "./eth-agent-study.mjs";
import {
  entryPattern,
  entryRules,
  exitRules,
  native,
  scope,
} from "../server/src/research/ethAgentTuning.ts";
import {
  features,
  nearestHistory,
} from "../server/src/research/ethIndicatorHistory.ts";
import { assessRetreat } from "../server/src/research/retreatEvidence.ts";

const day = 86400000;
const sum = (xs, f) => xs.reduce((v, x) => v + f(x), 0);
const closed = (c) => c.actual != null && c.reason !== "manual";
const before = (t, cut) => Math.min(Math.floor(t / day) * day, cut);

// All comparisons use exactly the same controls. An unavailable paired fill
// invalidates the study instead of quietly deleting a difficult trade.
export function outcome(c, skip, alternative) {
  assert(
    c.verified &&
      c.entry &&
      c.risk > 0 &&
      c.entry.at <= c.entryAt &&
      c.entryAt < c.exitAt,
  );
  const use = !skip && !!alternative?.cue;
  const price = (leg) => {
    if (skip) return 0;
    if (!use) return c.actual;
    const fill = alternative[leg];
    assert(
      fill &&
        !fill.error &&
        (fill.native === true || Number.isFinite(fill.net)),
      "Missing paired depth",
    );
    return fill.native ? c.actual : fill.net;
  };
  const candidate = price("base"),
    stress = price("stress");
  const early = use && !alternative.base.native;
  assert([c.actual, candidate, stress].every(Number.isFinite));
  return {
    id: c.id,
    entryAt: c.entryAt,
    exitAt: c.exitAt,
    risk: c.risk,
    actual: c.actual,
    candidate,
    stress,
    sl: c.reason === "sl",
    triggered: skip || early,
    skip,
    early,
  };
}

// Discovery only. Rank by the smaller net improvement after removing the
// single best five-minute cluster. Compare the net objective to a second
// fit which also disallows giving back any part of a prior winner.
// These fitting requirements never stand in for the release assessment.
function rank(pairs, objective) {
  const changes = pairs.filter((p) => p.triggered);
  if (
    new Set(changes.map((x) => Math.floor(x.entryAt / day))).size < 2 ||
    (objective === "preserve" &&
      changes.some(
        (x) =>
          x.actual > 0 && Math.min(x.candidate, x.stress) < x.actual - 1e-8,
      ))
  )
    return 0;
  const blocks = Map.groupBy(changes, (p) => Math.floor(p.entryAt / 300000));
  if (blocks.size < 5) return 0;
  const robust = (key) => {
    const delta = (x) => x[key] - x.actual;
    return (
      sum(changes, delta) -
      Math.max(0, ...[...blocks.values()].map((xs) => sum(xs, delta)))
    );
  };
  return Math.min(robust("candidate"), robust("stress"));
}
function choose(options, objective, pairs) {
  let best = "scanner",
    value = 0;
  for (const key of options.slice(1)) {
    const score = rank(pairs(key), objective);
    if (score > value) {
      best = key;
      value = score;
    }
  }
  return best;
}

// Freeze at each UTC midnight, then stop learning at the caller's fixed cut.
// An entry that crosses a boundary cannot contribute its later result.
export function fit(cells, alternatives, cut, objective) {
  assert(["preserve", "net"].includes(objective));
  assert(Number.isSafeInteger(cut) && cut > 0 && cut % day === 0);
  const byScope = Map.groupBy(cells, scope),
    plans = new Map();
  const times = new Set([cut, ...cells.map((c) => before(c.entry.at, cut))]);
  for (const [key, group] of byScope) {
    for (const at of times) {
      const past = group.filter((c) => c.exitAt < at);
      const entry = choose(entryRules, objective, (rule) =>
        past.map((c) => outcome(c, entryPattern(c, c.entry, rule))),
      );
      const kept = past.filter((c) => !entryPattern(c, c.entry, entry));
      const exit = choose(exitRules, objective, (rule) =>
        kept.map((c) => outcome(c, false, alternatives.get(rule).get(c.id))),
      );
      plans.set(at + "/" + key, { entry, exit });
    }
  }
  return (s, t) => plans.get(before(t, cut) + "/" + scope(s)) ?? native;
}

// Diagnostic ablation of the old advice. Let a strengthening close beyond
// both EMA8 and VWAP overrule history alone. Keep independent objections.
export function reclaim(s, review) {
  const f = review.indicators?.signal;
  if (
    !review.weakHistory ||
    review.chief.opposed ||
    review.sniper ||
    !f ||
    f.tf !== s.tf ||
    !(f.receivedAt >= f.closedAt && f.receivedAt < review.at) ||
    review.at >= f.closedAt + parseInt(s.tf, 10) * 60000
  )
    return false;
  const d = s.side === "long" ? 1 : -1;
  return (
    d * (f.close - f.ema8) > 0 &&
    d * (f.close - f.vwap) > 0 &&
    d * (f.rsi - f.previousRsi) > 0
  );
}

export function auditHistory(cells, cut) {
  const memory = cells
    .filter((c) => c.entry.indicators && c.exitAt < cut)
    .sort((x, y) => x.entry.at - y.entry.at)
    .map((c) => ({
      tf: c.tf,
      at: c.entry.at,
      closed: c.exitAt,
      values: features(c.entry.indicators, c.side),
      r: c.actual / c.risk,
      key: scope(c),
    }));
  return cells.map((c) => {
    const e = c.entry,
      v = e.indicators;
    const near = v ? nearestHistory(v, c.side, e.at, memory) : [];
    assert.equal(near.length, v?.history?.count ?? 0);
    if (near.length)
      assert(
        Math.abs(sum(near, (x) => x.r) / near.length - v.history.meanR) < 1e-10,
      );
    const causes = [
      e.weakHistory && "history",
      e.chief.opposed && "chief",
      e.sniper && "sniper",
    ].filter(Boolean);
    assert.equal(e.wait, causes.length > 0);
    return {
      id: c.id,
      scanner: c.scanner,
      tf: c.tf,
      side: c.side,
      source: c.source,
      policy: c.policy,
      decision: e.at,
      entryAt: c.entryAt,
      exitAt: c.exitAt,
      reason: c.reason,
      setup: v?.reason,
      causes: causes.join("+"),
      examples: near.length,
      exact: near.filter((x) => x.key === scope(c)).length,
    };
  });
}

export function metrics(pairs) {
  const a = assessRetreat(pairs, pairs.length, false);
  assert(!a.reviewReady && a.paperAction === "keep-current");
  const skipped = pairs.filter((x) => x.skip),
    winners = skipped.filter((x) => x.actual > 0);
  return {
    trades: a.controls,
    days: a.entryDays,
    scanner: a.actualNet,
    net: a.candidateNet,
    stress: a.stressNet,
    delta: a.candidateNet - a.actualNet,
    skipped: skipped.length,
    skippedWinners: winners.length,
    skippedProfit: sum(winners, (x) => x.actual),
    skippedLoss: sum(
      skipped.filter((x) => x.actual < 0),
      (x) => x.actual,
    ),
    early: pairs.filter((x) => x.early).length,
    earlyRed: pairs.filter((x) => x.early && x.candidate < 0).length,
    stops: a.stopsAfter,
    stopsBefore: a.stopsBefore,
    stopsToWin: pairs.filter((x) => x.sl && x.actual < 0 && x.candidate > 0)
      .length,
    cut: a.winnersCut,
    lost: a.winnersLost,
    stressCut: a.stressWinnersCut,
    triggers: a.triggers,
    blockers: a.blockers,
    action: a.paperAction,
  };
}
function compare(rows) {
  const names = Object.keys(rows[0].arms);
  return Object.fromEntries(
    names.map((name) => [name, metrics(rows.map((x) => x.arms[name]))]),
  );
}

export function paired(runs, cut) {
  const sets = new Map();
  let controls;
  for (const [name, reports] of runs) {
    let through = 0;
    const set = new Map();
    for (const r of reports) {
      assert(
        r.promotionEligible === false && r.cut === cut && r.through > through,
      );
      for (const c of r.cells.filter(closed)) {
        assert(
          c.model === "coordinated-depth-v1" &&
            c.entry?.at > through &&
            c.exitAt <= r.through &&
            !set.has(c.id),
        );
        assert(
          c.verified &&
            c.entry.at <= c.entryAt &&
            c.risk > 0 &&
            c.entryAt < c.exitAt,
        );
        if (controls) {
          const orig = controls.get(c.id);
          assert(
            orig &&
              scope(orig) === scope(c) &&
              orig.entryAt === c.entryAt &&
              orig.exitAt === c.exitAt &&
              orig.actual === c.actual &&
              orig.risk === c.risk &&
              orig.reason === c.reason,
            "Control mismatch",
          );
          assert.deepEqual(c.entry, orig.entry);
        }
        set.set(c.id, c);
      }
      through = r.through;
    }
    if (!controls) {
      assert.equal(name, "v2");
      controls = set;
    }
    assert(set.size > 0 && set.size === controls.size, "Incomplete cohort");
    sets.set(name, set);
  }
  return sets;
}

export async function run(cut, dirs) {
  assert(dirs.length > 0 && cut % day === 0, "Expected a UTC midnight split");
  const data = dirs.map((dir) =>
    JSON.parse(gunzipSync(readFileSync(join(dir, "controls.gz")))),
  );
  const assigned = data[0].assigned;
  const ledger = new Map();
  for (const file of data) {
    assert.deepEqual(file.assigned, assigned);
    for (const p of file.positions) {
      assert(!ledger.has(p.id), "Overlapping position snapshots");
      ledger.set(p.id, p);
    }
  }
  const runs = new Map();
  async function replay(name, plan) {
    const reports = [];
    for (const dir of dirs)
      reports.push(
        await study(dir, cut, dir === dirs[0] ? undefined : dirs[0], plan),
      );
    if (reports.length > 1) {
      const frozen = JSON.parse(
        readFileSync(join(dirs[0], "eth-indicator-history.json")),
      );
      assert.deepEqual(
        frozen,
        runs.get("v2")?.[0].memory ?? reports[0].memory,
        "History differs from training",
      );
    }
    runs.set(name, reports);
  }
  await replay("v2");
  for (const exit of exitRules.slice(1))
    await replay(exit, () => ({ entry: "scanner", exit }));
  const trials = paired(runs, cut);
  const controls = [...trials.get("v2").values()];
  assert.equal(
    controls.length,
    [...ledger.values()].filter(
      (p) => p.status === "closed" && p.exit_reason !== "manual",
    ).length,
  );
  const select = fit(controls, trials, cut, "net");
  const preserve = fit(controls, trials, cut, "preserve");
  await replay("tuned", select);
  await replay("preserve", preserve);
  const all = paired(runs, cut);
  const tuned = all.get("tuned");
  const attribution = auditHistory(controls, cut);
  const rows = controls.map((c, i) => {
    const e = c.entry,
      t = tuned.get(c.id),
      p = ledger.get(c.id);
    const trial = t.trial;
    const strict = all.get("preserve").get(c.id);
    assert(
      trial && !(trial.skip && t.cue) && !(strict.trial.skip && strict.cue),
    );
    const arms = {
      scanner: outcome(c, false),
      v2: outcome(c, e.wait, c),
      v2Entry: outcome(c, e.wait),
      v2Exit: outcome(c, false, c),
      noPooledVeto: outcome(c, e.chief.opposed || e.sniper, c),
      reclaimEntry: outcome(c, e.wait && !reclaim(c, e)),
      v2Buffered: outcome(c, e.wait, trials.get("buffered").get(c.id)),
      reclaimBuffered: outcome(
        c,
        e.wait && !reclaim(c, e),
        trials.get("buffered").get(c.id),
      ),
      ...Object.fromEntries(
        entryRules
          .slice(1)
          .map((rule) => [rule, outcome(c, entryPattern(c, e, rule))]),
      ),
      net: outcome(c, false, trials.get("net").get(c.id)),
      buffered: outcome(c, false, trials.get("buffered").get(c.id)),
      confirmed: outcome(c, false, trials.get("confirmed").get(c.id)),
      preserve: outcome(c, strict.trial.skip, strict),
      tunedEntry: outcome(c, trial.skip),
      tuned: outcome(c, trial.skip, t),
    };
    return {
      ...attribution[i],
      actual: c.actual,
      fees: p.fees,
      gross: p.realized_pnl,
      arms,
      entryRule: trial.entry,
      exitRule: trial.exit,
      fitThrough: before(e.at, cut),
      exitCue: t.cue?.at,
      base: t.base,
      stress: t.stress,
    };
  });
  const summarize = (list) => {
    const earlier = list.filter((x) => x.exitAt < cut),
      later = list.filter((x) => x.decision >= cut);
    return {
      all: compare(list),
      earlier: earlier.length ? compare(earlier) : null,
      later: later.length ? compare(later) : null,
      crossing: list.length - earlier.length - later.length,
    };
  };
  const exact = [...Map.groupBy(rows, scope).values()].map((list) => {
    const { scanner, tf, side, source, policy } = list[0];
    return {
      scanner,
      tf,
      side,
      source,
      policy,
      frozen: select(list[0], cut),
      preserve: preserve(list[0], cut),
      ...summarize(list),
    };
  });
  const scanners = assigned.map(([scanner, tf]) => {
    const list = rows.filter((x) => x.scanner === scanner && x.tf === tf);
    return {
      scanner,
      tf,
      ...(list.length
        ? summarize(list)
        : { all: null, later: null, earlier: null }),
    };
  });
  const through = runs.get("v2").at(-1).through;
  return {
    version: "eth-tuning-study",
    promotionEligible: false,
    cut,
    through,
    ...summarize(rows),
    exact,
    scanners,
    rows,
  };
}
if (import.meta.main) {
  const [, , cut, ...dirs] = process.argv;
  console.log(JSON.stringify(await run(Number(cut), dirs)));
}
