// Independent reporting for a fixed 3m exit hypothesis, never a release command.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { identity } from "./eth-momentum-tape.mjs";
import { summarize, frames } from "./eth-timeframe.mjs";

const key = (r) => [r.scanner, r.tf, r.source, r.policy].join("/");
const add = (a, b) => a + b;
export function compare(rows) {
  const counted = [],
    seen = new Set();
  for (const row of rows) {
    assert(row.verified && Number.isFinite(row.actual) && !seen.has(row.id));
    seen.add(row.id);
    const test = row.tests["3m"];
    if (test) {
      const { cue, base, stress } = test;
      if (!cue.clocks || base.error || stress.error) continue;
      assert(cue.at > row.entryAt && cue.at < row.firstAction);
      assert(
        new Set(cue.scanners).size === 2 &&
          cue.frames.length === 2 &&
          cue.frames.every((f) => f === "3m"),
      );
      for (const fill of [base, stress]) {
        if (fill.native) continue;
        assert(
          Number.isFinite(fill.net) &&
            fill.qty === row.qty &&
            fill.ready >= cue.at &&
            fill.exchange >= fill.ready &&
            fill.receipt >= fill.ready &&
            fill.at < row.firstAction,
        );
      }
    }
    counted.push(row);
  }
  const r = summarize(counted, "3m");
  return {
    closed: rows.length,
    excluded: rows.length - counted.length,
    paired: r.paired,
    signals: r.triggered,
    changed: r.changed,
    days: new Set(counted.map((x) => Math.floor(x.entryAt / 86400000))).size,
    actual: r.actual,
    candidate: r.value,
    delta: r.delta,
    stressed: r.stressed,
    stressDelta: r.stressDelta,
    stressWithoutBest: r.stressWithoutBest,
    stops: counted.filter((x) => x.reason === "sl").length,
    stopsReplaced: r.slAvoided,
    stopsToProfit: r.slToWin,
    winnersCut: r.winnersCut,
    winnersLost: r.winnersLost,
    feesSaved: r.feesSaved,
  };
}

export function report(assigned, rows) {
  assert(rows.every((r) => ["train", "test"].includes(r.group)));
  const cells = [];
  for (const [scanner, tf] of assigned) {
    const groups = Map.groupBy(
      rows.filter((x) => x.scanner === scanner && x.tf === tf),
      key,
    );
    for (const items of groups.size ? groups.values() : [[]]) {
      const early = compare(items.filter((r) => r.group === "train"));
      const later = compare(items.filter((r) => r.group === "test"));
      const all = compare(items);
      cells.push({
        scanner,
        tf,
        source: items[0]?.source ?? "",
        policy: items[0]?.policy ?? "",
        allDays: all.days,
        allClosed: all.closed,
        allPaired: all.paired,
        allChanged: all.changed,
        earlier: early.closed,
        earlierDelta: early.delta,
        earlierStressDelta: early.stressDelta,
        ...later,
        status: "HOLD",
        reason:
          later.closed === 0
            ? "No validation closes"
            : all.days < 14
              ? "Under 14 independent entry days"
              : "Prospective evidence required",
      });
    }
  }
  assert.equal(cells.map((c) => c.allClosed).reduce(add, 0), rows.length);
  const tests = rows.filter((r) => r.group === "test");
  return {
    promotionEligible: false,
    all: compare(rows),
    later: compare(tests),
    byFrame: frames.map((tf) => ({
      tf,
      ...compare(tests.filter((r) => r.tf === tf)),
    })),
    cells,
  };
}

if (import.meta.main) {
  const dir = process.argv[2],
    read = (f) => readFileSync(join(dir, f));
  const bytes = read("controls.gz"),
    raw = JSON.parse(gunzipSync(bytes));
  const train = JSON.parse(read("train.json")),
    check = JSON.parse(read("check.json"));
  assert(
    train.hash === identity(bytes) &&
      check.hash === train.hash &&
      train.source === identity(read("signals.gz")) &&
      check.source === train.source,
  );
  assert.deepEqual(train.plan, check.plan);
  assert(
    train.rows.every((r) => r.group === "train" && r.exitAt < train.plan.cut),
  );
  const test = check.rows.filter((r) => r.group === "test");
  assert(test.every((r) => r.entryAt >= train.plan.cut));
  const out = report(raw.assigned, [...train.rows, ...test]);
  const text = (x) =>
    typeof x === "number"
      ? Number(x.toFixed(6))
      : '"' + String(x).replaceAll('"', '""') + '"';
  const csv =
    [
      Object.keys(out.cells[0]).join(","),
      ...out.cells.map((c) => Object.values(c).map(text).join(",")),
    ].join("\n") + "\n";
  writeFileSync(join(dir, "3m.csv"), csv, { mode: 0o600 });
  console.log(
    JSON.stringify({
      ...out,
      cutoff: raw.cutoff,
      split: train.plan.cut,
      crossing: check.rows.length - test.length,
    }),
  );
}
