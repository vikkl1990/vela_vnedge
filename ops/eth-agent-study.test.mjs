import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dashboard, score, summarize } from "./eth-agent-study.mjs";
import { loadAgentStudies } from "../server/src/isolation/ethAgentJournal.ts";
const t = 1800000000000;
const s = {
  id: 1,
  actual: -2,
  reason: "sl",
  risk: 3,
  scanner: "reader",
  tf: "1m",
  side: "long",
  source: "abc",
  policy: "aaa",
  entryAt: t,
  exitAt: t + 30000,
  entry: {
    context: { whale: true, rug: false, shill: true },
    chief: { opposed: true },
    sniper: true,
    wait: true,
  },
  verified: true,
};
const second = {
  ...s,
  id: 2,
  actual: 4,
  reason: "tp3",
  entryAt: t + 60000,
  exitAt: t + 70000,
};
test("agent comparison never double counts an avoided trade, or adds its later hypothetical exit", () => {
  const a = { ...s, cue: {}, base: { net: 1 }, stress: { net: -1 } };
  const out = score([a, second], "combined");
  assert.equal(out.delta, -2);
  assert.equal(out.candidate, 0);
  assert.equal(out.skipped, 2);
  assert.equal(out.early, 0);
  assert.equal(out.green, 0);
  assert.equal(out.cut, 1);
  assert.equal(out.lost, 1);
  assert.equal(out.avoided, 1);
  const exit = score([a, second], "exit");
  assert.equal(exit.delta, 3);
  assert.equal(exit.stressDelta, 1);
  assert.equal(exit.green, 1);
  assert.equal(exit.release, "hold");
});
test("uncertain depth, native intent priority and no market coverage are visible and never grant approval", () => {
  assert.equal(
    score(
      [{ ...s, cue: {}, base: { net: 8 }, stress: { error: "missing" } }],
      "exit",
    ).paired,
    0,
  );
  const fallback = {
    ...s,
    entry: { chief: { opposed: false }, context: null },
    cue: {},
    base: { native: true },
    stress: { native: true },
  };
  const r = score([fallback], "combined");
  assert.equal(r.available, 0);
  assert.equal(r.candidate, s.actual);
  assert.equal(r.early, 0);
  assert.equal(r.release, "hold");
  assert.equal(
    score([{ ...s, verified: false, error: "missing" }], "entry").paired,
    0,
  );
});
test("boundary trades, per-side rules and historical dashboard snapshots stay separate", () => {
  const cells = [s, { ...second, side: "short" }];
  const report = {
    ...summarize(cells, [["reader", "1m"]], t + 1000),
    cells,
    through: t + 90000,
  };
  assert.equal(report.crossing, 1);
  assert.equal(report.earlier[0].total, 0);
  assert.equal(report.later[0].total, 1);
  assert.equal(
    report.rows.filter((r) => r.period === "all" && r.arm === "combined")
      .length,
    2,
  );
  const board = dashboard(report);
  assert.deepEqual(Object.keys(board.scopes).sort(), ["1m/", "1m/reader"]);
  assert.ok(!JSON.stringify(board).includes("entryAt"));
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "agent-"));
  try {
    const file = path.join(d, "eth-agent-study.json");
    const fixture = { ...board, cut: 100, through: 200 };
    fs.writeFileSync(file, JSON.stringify(fixture));
    assert.equal(loadAgentStudies(d).get("1m/reader").all[0].actual, 2);
    fixture.scopes["1m/reader"].all[0].lost = 100;
    fs.writeFileSync(file, JSON.stringify(fixture));
    assert.equal(loadAgentStudies(d).size, 0);
    assert.throws(() => dashboard({ ...report, promotionEligible: true }));
  } finally {
    fs.rmSync(d, { force: true, recursive: true });
  }
});

test("strict setups, history and flow stay independent, missing history has no veto", () => {
  const veto = {
    ...s,
    entry: {
      chief: { opposed: false },
      sniper: false,
      wait: true,
      weakHistory: true,
      indicators: { setup: "wait", history: { weak: true } },
      context: {},
    },
  };
  const accepted = {
    ...second,
    entry: {
      chief: { opposed: false },
      sniper: false,
      wait: false,
      weakHistory: false,
      indicators: { setup: "reversal" },
      context: null,
    },
  };
  const rows = [veto, accepted];
  assert.equal(score(rows, "entry").skipped, 0);
  assert.equal(score(rows, "combined").candidate, 4);
  assert.equal(score(rows, "history").available, 1);
  assert.equal(score(rows, "history").skipped, 1);
  assert.equal(score(rows, "reversal").skipped, 1);
  assert.equal(score(rows, "continuation").skipped, 2);
  assert.equal(score([{ ...s, verified: false }], "history").paired, 0);
  assert.equal(score([s], "indicators").candidate, -2);
});

test("startup export rejects a missing interval and preserves actual receipt times", async () => {
  const { warmup } = await import("./eth-agent-artifacts.mjs");
  const { gzipSync } = await import("node:zlib");
  const rows = [];
  for (const tf of ["1m", "3m", "5m", "15m", "30m"]) {
    const ms = parseInt(tf) * 60000;
    for (let i = 40; i > 0; i--) {
      const time = t - i * ms,
        receivedAt = time + ms + 50;
      rows.push({
        symbol: "ETHUSD",
        kind: "candle_closed",
        source: "execution-candles",
        receivedAt,
        payload: {
          tf,
          symbol: "ETHUSD",
          historical: false,
          receivedAt,
          bar: { time, open: 10, close: 11, high: 11, low: 9, volume: 10 },
        },
      });
    }
  }
  const dump = () => gzipSync(rows.map((r) => JSON.stringify(r)).join("\n"));
  const result = warmup(dump(), t + 100);
  assert.equal(result.length, 200);
  assert.equal(result.at(-1).receivedAt, t + 50);
  assert.throws(() => warmup(dump(), t));
  rows[15].payload.historical = true;
  assert.throws(() => warmup(dump(), t + 100));
});
