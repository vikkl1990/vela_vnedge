import assert from "node:assert/strict";
import test from "node:test";
import { entryReview, PaperBook, type Depth } from "./book.ts";
import { analyze } from "./scanners.ts";
import type { Asset, Side } from "../shared/meme.ts";

const at = 1800000000000;
const asset: Asset = {
  symbol: "DOGEUSD",
  id: 3,
  cv: 10,
  tick: 0.00001,
  fee: 0.0005,
  maintenance: 0.025,
  active: true,
  maxLev: 20,
};
const bars = Array.from({ length: 96 }, (_, i) => ({
  time: at - (96 - i) * 60000,
  open: 0.1,
  high: 0.1002,
  low: 0.0998,
  close: 0.1,
  volume: i === 95 || i < 83 || i >= 89 ? 1 : 0,
}));
const reading = analyze(asset, "1m", bars, {
  bid: 0.1,
  ask: 0.10001,
  bidQty: 2000,
  askQty: 1500,
  turnover: 1e6,
  at,
  change: 0,
});

test("activity excludes the trigger and all bars before the prior twelve", () => {
  assert.equal(reading.activePrior12, 6);
  const sample = { ...reading, atr: 0.00001 + (0.1 + 0.09999) * 0.0005 * 1.18 };
  const exact = entryReview(sample, asset, 250, 0.1, 0.09999);
  assert.ok(Math.abs(exact.budget - exact.cost) < 1e-10);
  assert.equal(exact.reason, null);
  assert.equal(
    entryReview({ ...sample, activePrior12: 5 }, asset, 250, 0.1, 0.09999)
      .reason,
    "Thin recent volume",
  );
  assert.equal(
    entryReview({ ...sample, atr: sample.atr - 1e-6 }, asset, 250, 0.1, 0.09999)
      .reason,
    "Trading cost above ATR",
  );
  assert.equal(
    entryReview({ atr: 1 }, asset, 250, 0.1, 0.09999).reason,
    "Missing entry evidence",
  );
  assert.equal(
    entryReview({ ...sample, atr: NaN }, asset, 250, 0.1, 0.09999).reason,
    "Missing entry evidence",
  );
});

function depth(side: Side): Depth {
  const bid = side === "long" ? 0.09999 : 0.1;
  return {
    symbol: asset.symbol,
    requested: at + 800,
    received: at + 900,
    exchange: at + 850,
    bids: [{ price: bid, size: 2000 }],
    asks: [{ price: bid + 0.00001, size: 2000 }],
  };
}
test("full exit depth and both fees constrain longs and shorts only when enabled", () => {
  for (const side of ["long", "short"] as const)
    for (const mode of [undefined, "enforce"] as const)
      for (const caseName of ["cost", "thin", "pass", "missing"]) {
        const book = new PaperBook(":memory:", at - 1, mode);
        try {
          const dir = side === "long" ? 1 : -1;
          const d = depth(side);
          const exit = dir === 1 ? d.bids : d.asks;
          if (caseName === "cost") {
            exit[0].size = 125;
            exit.push({ price: exit[0].price - dir * 0.0002, size: 125 });
          }
          const r = {
            ...reading,
            atr: 0.0002,
            activePrior12:
              caseName === "missing" ? undefined : caseName === "thin" ? 5 : 6,
          };
          const t = { scanner: "Momentum", side, stop: 0.1 - dir * 0.001 };
          book.signal(asset, r, t, at);
          book.depth(d, d.received, asset);
          const snapshot = book.snapshot();
          const review = JSON.parse(
            String(book.db.prepare("select data from signals").get()!.data),
          ).entryReview;
          const expected =
            caseName === "pass"
              ? null
              : caseName === "thin"
                ? "Thin recent volume"
                : caseName === "cost"
                  ? "Trading cost above ATR"
                  : "Missing entry evidence";
          assert.equal(review.policy, mode ?? "observe");
          assert.equal(review.reason, expected);
          assert.equal(review.qty, 250);
          assert.equal(snapshot.pending, 0);
          if (mode === "enforce" && expected) {
            assert.equal(snapshot.signals[0].status, expected);
            assert.equal(snapshot.cash, 1000);
            assert.equal(snapshot.fees, 0);
            assert.equal(snapshot.fills.length, 0);
            assert.equal(snapshot.positions.length, 0);
            assert.deepEqual(book.s.used, {});
          } else {
            assert.equal(snapshot.signals[0].status, "Filled");
            assert.equal(snapshot.positions.length, 1);
            assert.equal(snapshot.fills.length, 1);
            assert.ok(
              Math.abs(snapshot.positions[0].target - (0.1 + dir * 0.002)) <
                1e-10,
            );
          }
        } finally {
          book.db.close();
        }
      }
});
