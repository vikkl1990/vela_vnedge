import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG } from "../server/src/config.ts";
import { openPosition } from "../server/src/paper/logic.ts";
import { proposeRotation } from "../server/src/research/ethReversal.ts";
import {
  asOf,
  simulate,
  summary,
  separate,
  unwindResults,
  sizeAt,
} from "./eth-reversal-study.mjs";

const at = 1800000001000,
  until = at + 900000;
const cfg = {
  ...structuredClone(DEFAULT_CONFIG.paper),
  latencyMs: 1500,
  quotedSlippageBps: 0,
  depthUsdPerBp: 0,
  feeRatePct: 0.05,
  feeTaxPct: 18,
  quoteMaxAgeMs: 10000,
  liquidation: true,
  sizingMode: "margin",
  marginPerTrade: 50,
  maxLeverage: 50,
  minLeverage: 5,
  maxStopLossPct: 3,
  scriptTargets: "use",
  tpSplit: [0, 0, 1],
  ethScannerPaper: {
    wholeContractBounds: true,
    minLeverage: 5,
    maxLeverage: 50,
    minMarginUsd: 50,
    maxMarginUsd: 100,
  },
  scalperOffer: {
    enabled: true,
    joinedAt: 1,
    majors: ["ETHUSD"],
    majorsMinutes: 30,
    othersMinutes: 15,
    excluded: [],
  },
};
const v = {
  scanner: "reader",
  side: "short",
  tf: "1m",
  at,
  close: at - 1000,
  id: 50,
};
function makeJob() {
  const items = [1, 2].map((id) => ({
    cfg,
    stops: [],
    market: new Map(),
    p: openPosition({
      id,
      scannerId: "old" + id,
      scannerName: "old",
      tf: "1m",
      symbol: "ETHUSD",
      side: "long",
      qty: 17,
      contractValue: 0.01,
      entryPrice: 1500,
      at: at - 4000000,
      sl: 1490,
      tp: [1510, 1520, 1530],
      quoted: true,
      signalId: id,
      levelsSource: "script",
      cfg,
      marginLeverage: 5,
      riskAmount: 2,
      bt: false,
    }),
  }));
  const s = {
    id: 50,
    scanner_id: v.scanner,
    tf: "1m",
    side: "short",
    bar_time: v.close - 60000,
  };
  return {
    s,
    items,
    plan: proposeRotation(
      v,
      [],
      items.map((x) => x.p),
      false,
    ),
    changes: [],
    funding: [],
    unsettled: () => false,
    info: {
      market: {
        contractValue: 0.01,
        tickSize: 0.05,
        maintenanceMarginPct: 0.25,
        maxLeverage: 200,
      },
      sizeScale: 1,
      scannerStop: 1510,
      scannerTargets: [1490, 1480, 1470],
      quote: { bestBid: 1500, bestAsk: 1500.05 },
    },
    policy: { paper: cfg, sizing: cfg, exitMode: "both" },
    until,
    wallet: 1000,
    leverage: 5,
  };
}
function book(t, price = 1500, size = 1000) {
  return {
    kind: "book",
    at: t,
    bidUsed: 0,
    askUsed: 0,
    quote: {
      bookTimeMs: t - 30,
      receivedAt: t - 5,
      bestBid: price,
      bestAsk: price + 0.05,
    },
    book: {
      exchangeAt: t - 50,
      receivedAt: t - 10,
      bids: [{ price, size }],
      asks: [{ price: price + 0.05, size }],
    },
  };
}
const events = () => [
  book(at + 2000),
  book(at + 4000),
  book(until + 2000, 1498),
];
const ref = { hold: 1, initial: 0 };
test("a complete close precedes fresh opposite depth, preserving sizing and paid fees", () => {
  const j = makeJob(),
    r = simulate(j, events(), ref, false);
  assert.equal(r.receipts.length, 2);
  assert(r.entryExchange >= r.entryReady && r.entryReady > r.settled);
  assert.equal(r.qty, 17);
  assert.equal(r.margin, 51);
  assert.equal(r.leverage, 5);
  assert(r.closeFees > 0 && r.fees > 0 && r.waived > 0);
  assert(Math.abs(r.replacement - ((r.entry - r.exit) * 0.17 - r.fees)) < 1e-8);
  assert(Math.abs(r.delta - (r.net - ref.hold)) < 1e-10);
  assert(j.items.every((x) => x.p.status === "open" && x.p.fills.length === 1));
});
test("reserved size cannot be reused, a stale or crossed quote cannot start the other leg", () => {
  const a = events();
  a[0] = book(at + 2000, 1500, 40);
  a[0].bidUsed = 7;
  assert.match(
    simulate(makeJob(), a, ref, false).error,
    /shared closing depth/,
  );
  const b = events();
  b[1].quote.bookTimeMs = at;
  assert.match(simulate(makeJob(), b, ref, false).flatOnly, /fresh quote/);
  const c = events();
  c[1] = book(at + 4000, 1512);
  assert.match(simulate(makeJob(), c, ref, false).flatOnly, /revalidation/);
  assert.match(
    simulate({ ...makeJob(), unsettled: () => true }, events(), ref, false)
      .flatOnly,
    /book changed/,
  );
  assert.equal(sizeAt(makeJob(), 1500, 10), undefined);
});
test("native priority, latency and executable stops take precedence over favorable later prices", () => {
  const j = makeJob();
  j.items[1].market.set(1, { trigger: at + 700 });
  assert(simulate(j, events(), ref, false).unchanged);
  const e = [
    book(at + 2000),
    book(at + 4000),
    book(at + 9000, 1511),
    book(at + 11000, 1512),
    book(until + 2000, 1480),
  ];
  const r = simulate(makeJob(), e, ref, false);
  assert.equal(r.reason, "sl");
  assert.equal(r.exit, 1512.05);
  assert.equal(r.exitAt, at + 11000);
  assert(simulate(makeJob(), events(), ref, true).error);
});
test("account reconstruction ignores future fills and later stop changes", () => {
  const i = makeJob().items[0];
  i.p.fills.push(
    { at: at - 1, reason: "funding", qty: 0, pnl: 0.2, fee: 0 },
    { at: at + 1, reason: "sl", qty: 17, pnl: -10, fee: 0.2 },
  );
  i.stops.push({ active_at: at + 5, stop: 1498 });
  assert.equal(asOf(i, at).realizedPnl, 0.2);
  assert.equal(asOf(i, at).sl, 1490);
  assert.equal(asOf(i, at).qtyOpen, 17);
  assert.equal(asOf(i, at + 2).qtyOpen, 0);
});
test("non-overlap selection uses decisions before outcomes, and failed evidence stays in the denominator", () => {
  const rows = [
    { id: 1, at },
    { id: 2, at: at + 3000 },
    { id: 3, at: until + 10000 },
  ];
  assert.deepEqual(
    separate(rows.reverse()).map((x) => x.id),
    [1, 3],
  );
  const r = summary(rows);
  assert.equal(r.windows, 2);
  assert.equal(r.paired, 0);
  assert.equal(r.release, "hold");
});
test("an isolated release needs both clocks and a later signal, with no duplicate incumbent exits", () => {
  const a = {
    id: 1,
    at,
    blockers: [7, 8],
    unwind: {
      position: 7,
      base: { settled: at + 3 },
      stress: { settled: at + 9 },
    },
  };
  const b = {
    id: 2,
    at: at + 1,
    blockers: [7, 8],
    unwind: {
      position: 8,
      base: { settled: at + 4 },
      stress: { settled: at + 8 },
    },
  };
  const out = unwindResults([
    a,
    b,
    { ...a, at: at + 9, id: 3 },
    { ...a, at: at + 10, id: 4 },
  ]);
  assert.equal(out.records.length, 2);
  assert.deepEqual(out.clear, [4]);
});
