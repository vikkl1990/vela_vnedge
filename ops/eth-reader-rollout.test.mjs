import test from "node:test";
import assert from "node:assert/strict";
import { allocation, prepare, checkProof } from "./eth-reader-rollout.mjs";
import { digest, options, readingHash } from "./eth-reader-check.mjs";
import { ETH_SCANNER_PAPER_FRAMES as frames } from "../server/src/config.ts";
import { ethPaperSource } from "../server/src/scanners/ethPaperSources.ts";
import {
  zeiReaders,
  validZeiReading,
} from "../server/src/scanners/ethZeiierman.ts";
import { assignedReaders } from "../server/src/api/ethFrameTiming.ts";
const cfg = {
  execution: { mode: "paper", allowProduction: false },
  runtimeProfile: "eth-scalping",
  ethScannerPaper: { independentSides: true },
  incubator: { paperOnlyCells: allocation("ict-structure-engine") },
  scanners: {
    "kalman-supertrend-sentinel-v1-native": {
      enabled: false,
      reader: 2,
      sources: ["derived"],
    },
  },
};
test("each ETH frame receives exactly one Liquidity Trail reader and every approved structural reader", () => {
  const { next } = prepare(cfg, cfg, new Set());
  assert.equal(next.ethScannerPaper.reserveOpposite, true);
  assert.equal(cfg.ethScannerPaper.reserveOpposite, undefined);
  for (const tf of frames) {
    const split = [
      "liquidity-trail-matrix-atr-maker",
      "liquidity-trail-matrix-author-native",
    ];
    assert.equal(
      split.filter((id) => allocation(id).some((p) => p.tf === tf)).length,
      1,
    );
    for (const id of zeiReaders())
      assert(assignedReaders(next, tf).includes(id));
  }
  assert.deepEqual(assignedReaders(next, "1h"), []);
});
test("production, holds, hidden studies and ML RSI fail closed", () => {
  const [id] = zeiReaders();
  for (const c of [
    { ...cfg, execution: { mode: "live" } },
    { ...cfg, scanners: { ...cfg.scanners, [id]: { hidden: true } } },
    {
      ...cfg,
      scanners: {
        ...cfg.scanners,
        "machine-learning-rsi-ai-classification-ranking-zeiierman": {
          enabled: true,
        },
      },
    },
  ])
    assert.throws(() => prepare(c, c, new Set()));
  assert.throws(() => prepare(cfg, cfg, new Set([id])));
});
test("reject source, timeframe and reader drift, alternate alerts and unprotected plans", () => {
  const [id] = zeiReaders(),
    sc = options(id),
    tf = "3m";
  const s = { patched: 'study("fixture")', status: "ok" };
  assert.throws(() => ethPaperSource(id, s.patched), /revision/);
  for (const change of [
    { inputs: { foo: 1 } },
    { sources: ["alertcondition"] },
    { invert: true },
    { entryProtection: "atr" },
  ])
    assert(!validZeiReading(id, { ...sc, ...change }));
  const p = {
    id,
    tf,
    run: true,
    source: digest(s.patched),
    reading: readingHash(sc, id, tf, s),
    warnings: 0,
    prefix: true,
    entries: 1,
    alerts: 1,
    protected: 1,
  };
  checkProof(sc, id, tf, s, p);
  for (const change of [
    { tf: "15m" },
    { source: "x" },
    { warnings: 1 },
    { prefix: false },
    { reading: "" },
    { protected: 0 },
  ])
    assert.throws(() => checkProof(sc, id, tf, s, { ...p, ...change }));
});
