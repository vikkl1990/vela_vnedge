import test from "node:test";
import assert from "node:assert/strict";
import { compareEntries } from "./meme-entry-filter.mjs";

test("only observation-mode closed trades contribute to matched entry performance", () => {
  const sample = (id, reason, policy = "observe") => ({
    id,
    status: policy === "enforce" && reason ? reason : "Filled",
    entryReview: { policy, reason },
  });
  const report = compareEntries({
    signals: [
      sample(1, null),
      sample(2, "Thin recent volume"),
      sample(3, null),
      sample(4, "Trading cost above ATR", "enforce"),
      sample(5, null, "enforce"),
      { id: 6, status: "Filled" },
      sample(7, null),
    ],
    fills: [
      { id: 1, net: null },
      { id: 1, net: 2 },
      { id: 2, net: -4 },
      { id: 3, net: null },
      { id: 5, net: 777 },
      { id: 6, net: 99 },
      { id: 7, net: 0 },
    ],
  });
  assert.equal(report.outsideObservation, 2);
  assert.equal(report.pendingOutcome, 1);
  assert.equal(report.enforcedRefusals, 1);
  assert.equal(report.observed.profitFactor, 0.5);
  assert.equal(report.observed.netUSD, -2);
  assert.equal(report.wouldKeep.closed, 2);
  assert.equal(report.wouldKeep.winPct, 50);
  assert.equal(report.wouldKeep.profitFactor, null);
  assert.equal(report.wouldSkip.netUSD, -4);
  assert.equal(report.wouldSkip.profitFactor, 0);
});
