import test from "node:test";
import assert from "node:assert/strict";
import { fit, metrics, outcome, paired, reclaim } from "./eth-winner-study.mjs";
import { dashboard } from "./eth-agent-study.mjs";
import { exitRules, native } from "../server/src/research/ethAgentTuning.ts";
const day = 86400000,
  cut = 20000 * day;
function cell(i, actual = -1, at = cut - 2 * day + i * 21600000) {
  const f = {
    tf: "1m",
    closedAt: at,
    receivedAt: at + 1,
    relativeVolume: 0.5,
    rsi: 48,
    previousRsi: 49,
    close: 100,
    vwap: 98,
    ema8: 96,
    ema21: 95,
  };
  return {
    id: i,
    scanner: "reader",
    tf: "1m",
    side: "long",
    source: "source",
    policy: "policy",
    actual,
    entryAt: at + 20,
    exitAt: at + 120000,
    reason: "sl",
    verified: true,
    model: "coordinated-depth-v1",
    risk: 1,
    entry: {
      at: at + 10,
      chief: { opposed: false },
      sniper: false,
      weakHistory: true,
      indicators: { setup: "wait", signal: f, context: { ...f, tf: "5m" } },
    },
  };
}
const list = Array.from({ length: 5 }, (_, i) => cell(i));
function train(xs, objective = "preserve", alt = (x) => x) {
  const trials = new Map(
    exitRules
      .slice(1)
      .map((name) => [name, new Map(xs.map((c) => [c.id, alt(c, name)]))]),
  );
  return fit(xs, trials, cut, objective);
}
test("frozen fit cannot borrow trades from other days, readers, frames, sides, sources or policies", () => {
  const plan = train(list);
  assert.deepEqual(plan(list[0], cut), { entry: "thin", exit: "scanner" });
  assert.deepEqual(plan(list[0], cut - day), native);
  for (const key of ["scanner", "tf", "side", "source", "policy"]) {
    const changed = { ...list[0], [key]: "other" };
    assert.deepEqual(plan(changed, cut), native);
    assert.deepEqual(train([changed, ...list.slice(1)])(list[0], cut), native);
  }
  const future = cell(9, 99, cut + 300000);
  assert.deepEqual(
    train([...list, future])(future, cut + day),
    plan(list[0], cut),
  );
  assert.deepEqual(
    train([...list.slice(0, 4), { ...list[4], exitAt: cut }])(list[0], cut),
    native,
  );
  assert.deepEqual(train([...list, cell(5, 0.1)])(list[0], cut), native);
  assert.equal(
    train([...list, cell(5, 0.1)], "net")(list[0], cut).entry,
    "thin",
  );
});
test("one cluster cannot carry the fit and a winning prior trade cannot be cut under stress in preserve mode", () => {
  const cases = list.map((x) => ({
    ...x,
    entry: { ...x.entry, indicators: null },
  }));
  const best = (x, k) =>
    k === "net" ? { cue: {}, base: { net: 1 }, stress: { net: 0.5 } } : x;
  assert.equal(train(cases, "preserve", best)(cases[0], cut).exit, "net");
  const one = (x) => ({
    cue: {},
    base: { net: x.id === 1 ? 100 : -2 },
    stress: { net: x.id === 1 ? 100 : -2 },
  });
  assert.deepEqual(train(cases, "net", one)(cases[0], cut), native);
  assert.deepEqual(
    train(
      [{ ...cases[0], actual: 0.7 }, ...cases.slice(1)],
      "preserve",
      best,
    )(cases[0], cut),
    native,
  );
});
test("skip takes precedence, native intent wins over a delayed fill, missing evidence cannot be scored", () => {
  const c = cell(1, 2);
  const alt = { cue: {}, base: { net: 0.5 }, stress: { native: true } };
  const skip = outcome(c, true, alt);
  assert.equal(skip.candidate, 0);
  assert.equal(skip.early, false);
  const keep = outcome(c, false, alt);
  assert.equal(keep.candidate, 0.5);
  assert.equal(keep.stress, 2);
  assert.equal(metrics([keep]).cut, 1);
  assert.equal(metrics([keep]).lost, 0);
  assert.equal(metrics([skip]).skippedProfit, 2);
  assert.equal(metrics([skip]).action, "keep-current");
  assert.throws(() =>
    outcome(c, false, { ...alt, stress: { error: "depth gap" } }),
  );
  assert.throws(() => outcome({ ...c, verified: false }, false));
});
test("reject duplicate, mismatched and incomplete controls. Trial cannot be published to the live agent board", () => {
  const report = {
    version: "eth-tuning-study",
    promotionEligible: false,
    cut,
    through: cut + day,
    cells: list,
  };
  const load = (cells) =>
    paired(
      new Map([
        ["v2", [report]],
        ["net", [{ ...report, cells }]],
      ]),
      cut,
    );
  assert.equal(load(list).get("net").size, 5);
  assert.throws(() => load([...list, list[0]]));
  assert.throws(() => load(list.slice(1)));
  assert.throws(() =>
    load([{ ...list[0], source: "other" }, ...list.slice(1)]),
  );
  assert.throws(() => load([{ ...list[0], actual: 99 }, ...list.slice(1)]));
  assert.throws(() => dashboard(report));
});
test("momentum recovery can only cancel a history-only objection, with a current closed bar", () => {
  const c = cell(1),
    a = c.entry;
  assert(!reclaim(c, a));
  a.indicators.signal.rsi = 55;
  assert(reclaim(c, a));
  assert(!reclaim(c, { ...a, chief: { opposed: true } }));
  assert(!reclaim(c, { ...a, sniper: true }));
  assert(!reclaim(c, { ...a, at: a.at + 60000 }));
  assert(!reclaim(c, { ...a, weakHistory: false }));
});
