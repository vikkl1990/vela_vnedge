import assert from "node:assert/strict";
import test from "node:test";
import { feeFor } from "../server/src/paper/logic.ts";
import {
  replay,
  breakdown,
  score,
  executableMark,
} from "./eth-stale-study.mjs";

const at = 1797500000000,
  entryAt = at - 3600000,
  exitAt = at + 9000;
const cfg = {
  latencyMs: 1500,
  feeRatePct: 0.05,
  feeTaxPct: 18,
  scalperOffer: {
    enabled: true,
    joinedAt: entryAt - 60000,
    majors: ["ETHUSD"],
    majorsMinutes: 30,
    othersMinutes: 15,
  },
};
function item(id = 1, side = "long") {
  const p = {
    id,
    symbol: "ETHUSD",
    tf: "3m",
    side,
    entryAt,
    openedAt: entryAt,
    exitAt,
    entryPrice: 1500,
    slOriginal: side === "long" ? 1490 : 1510,
    qty: 10,
    qtyOpen: 0,
    contractValue: 0.01,
    marginLeverage: 5,
    liqPrice: null,
    fees: 0.16,
    fills: [
      { reason: "entry", at: entryAt, fee: 0.08 },
      { reason: "funding", at: at + 2400, qty: 0, pnl: -0.01, fee: 0 },
      { reason: "sl", at: exitAt, qty: 10 },
    ],
  };
  const cell = {
    id,
    scanner: "one",
    tf: p.tf,
    side,
    source: "v1",
    policy: "a",
    verified: true,
    model: "coordinated-depth-v1",
    risk: 1,
    actual: -1,
    entryAt,
    exitAt,
    reason: "sl",
  };
  return {
    p,
    cell,
    cfg,
    stops: [],
    market: new Map([["sl", { trigger: at + 7500 }]]),
  };
}
function book(ms) {
  return {
    kind: "book",
    at: at + ms,
    bidUsed: 2,
    askUsed: 1,
    book: {
      receivedAt: at + ms - 5,
      exchangeAt: at + ms - 20,
      seq: ms,
      bids: [
        { price: 1502, size: 12 },
        { price: 1501, size: 10 },
      ],
      asks: [{ price: 1503, size: 11 }],
    },
  };
}
const tape = () => [
  { kind: "start", controls: "abc", first: entryAt, through: exitAt },
  ...Array.from({ length: 9 }, (_, i) => book(1000 * i)),
  { kind: "end", at: exitAt, stats: { books: 9 } },
];

test("independent delayed close charges exit fees, includes only accrued funding, and reserves shared depth per direction", async () => {
  const { rows } = await replay(
    [item(), item(2), item(3, "short")],
    tape(),
    "abc",
  );
  const [a, b, c] = rows.map((x) => x.tests["1h"]);
  assert.deepEqual(
    [a.cue.at, a.base.at, a.stress.at],
    [at + 1000, at + 3000, at + 6000],
  );
  assert.deepEqual([a.base.used, b.base.used, c.base.used], [2, 12, 1]);
  assert.deepEqual(
    [a.base.price, b.base.price, c.base.price],
    [1502, 1501, 1503],
  );
  const fee = feeFor(1502, 10, 0.01, cfg);
  assert(fee > 0 && a.base.fee === fee);
  assert(Math.abs(a.cue.net - (0.2 - 0.08 - fee)) < 1e-9);
  assert(Math.abs(a.base.net - (a.cue.net - 0.01)) < 1e-9);
  assert(a.stress.net < a.base.net && c.stress.net < c.base.net);
  assert.deepEqual(rows[0].tests["12-bars"], a);
});

test("stops, resting TPs, original intents, missing books and non-causal inputs take priority", async () => {
  const m = item();
  m.stops = [{ active_at: at + 1000, stop: 1502 }];
  assert(executableMark(m, book(0)));
  assert.equal(executableMark(m, book(1000)), null);
  const i = item();
  i.market.get("sl").trigger = at + 2000;
  const j = item(2);
  j.p.fills.splice(1, 0, { reason: "tp1", at: at + 1000, qty: 3 });
  const { rows } = await replay([i, j], tape(), "abc");
  assert(rows[0].tests["1h"].base.native);
  assert(!rows[1].tests["1h"]);
  assert.equal(score(rows, "1h").triggers, 0);
  const broken = tape();
  broken[3] = { kind: "gap", at: at + 2000 };
  await assert.rejects(replay([item()], broken, "abc"), /Incomplete/);
  broken.at(-1).stats.books--;
  const failed = await replay([item()], broken, "abc");
  const s = score(failed.rows, "1h");
  assert.equal(s.missed, 1);
  assert.equal(s.controls, 0);
  assert.equal(s.reviewReady, false);
  await assert.rejects(replay([item()], tape(), "bad"), /Mismatched/);
  await assert.rejects(
    replay([item()], tape().slice(0, -1), "abc"),
    /Incomplete/,
  );
  const bad = item();
  bad.cell.verified = false;
  await assert.rejects(replay([bad], tape(), "abc"));
});

test("unsettled positions cannot generate profits, reduce losses, or qualify a scanner", async () => {
  const { rows } = await replay([item(), item(2), item(3)], tape(), "abc");
  const [a, b, c] = rows;
  a.actual = 1;
  b.actual = 0.1;
  b.policy = "b";
  b.tests["1h"].base.net = -0.2;
  c.actual = null;
  c.exitAt = null;
  c.tests["1h"].base.net = 999;
  const table = breakdown(rows, [
    ["one", "3m"],
    ["empty", "1m"],
  ]);
  assert.equal(table.exact.length, 12);
  assert.equal(table.scanners.length, 12);
  const s = table.all.find((x) => x.rule === "1h");
  assert.equal(s.totalClosed, 2);
  assert.equal(s.open, 1);
  assert.equal(s.winnersCut, 2);
  assert.equal(s.winnersLost, 1);
  assert(s.candidateNet < 0);
  assert(table.exact.every((x) => !x.reviewReady));
});
