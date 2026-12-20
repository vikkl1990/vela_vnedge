import test from "node:test";
import assert from "node:assert/strict";
import { compare, report } from "./eth-three-minute.mjs";
function trade(id = 1) {
  const fill = {
    qty: 2,
    exchange: 50,
    receipt: 51,
    ready: 45,
    at: 52,
    net: 0.3,
    fees: 0.18,
  };
  const cue = {
    clocks: true,
    at: 25,
    scanners: ["a", "b"],
    frames: ["3m", "3m"],
  };
  return {
    id,
    scanner: "s",
    tf: "1m",
    source: "x",
    policy: "a",
    group: "test",
    verified: true,
    reason: "sl",
    qty: 2,
    fees: 0.2,
    entryAt: 20,
    firstAction: 90,
    actual: -1,
    tests: { "3m": { base: fill, stress: { ...fill, net: -0.2 }, cue } },
  };
}
test("3m review pairs only clocked executable exits and honors original exit priority", () => {
  const t = trade(),
    u = trade(2),
    v = trade(3);
  u.tests["3m"].cue.clocks = false;
  v.tests["3m"].stress = { native: true };
  const c = compare([t, u, v]);
  assert.equal(c.paired, 2);
  assert.equal(c.excluded, 1);
  assert.equal(c.stopsToProfit, 2);
  assert.equal(c.stressDelta, 0.8);
  t.tests["3m"].base.exchange = 44;
  assert.throws(() => compare([t]));
});
test("3m review rejects self-confirmation and keeps policies and quiet frames separate", () => {
  const t = trade(),
    u = trade(2);
  u.policy = "b";
  u.group = "train";
  const r = report(
    [
      ["s", "1m"],
      ["s", "30m"],
    ],
    [t, u],
  );
  assert.equal(r.cells.length, 3);
  assert.equal(r.later.closed, 1);
  assert.equal(r.cells[2].allClosed, 0);
  assert(r.cells.every((c) => c.status === "HOLD"));
  t.tests["3m"].cue.scanners = ["a", "a"];
  assert.throws(() => compare([t]));
});
