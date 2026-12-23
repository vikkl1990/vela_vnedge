// ETH Paper performance by current scanner assignment. Preserve inactive and
// incomplete evidence separately for reconciliation with raw account results.
import { readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";
import assert from "node:assert/strict";
import { loadControls, net } from "./eth-exit-controls.mjs";
import { csv } from "./eth-combined-report.mjs";
import { verifiedFills } from "./eth-five-live.mjs";
const [file, out, after] = process.argv.slice(2);
const d = JSON.parse(gunzipSync(readFileSync(file)));
const start = Number(after),
  since = Math.max(d.start, d.cutoff - 48 * 3600000);
const controls = loadControls(d);
assert.equal(controls.length, d.positions.length);
const fills = verifiedFills(d, start);
const assigned = new Set(d.assigned.map(([scanner, tf]) => scanner + "/" + tf));
assert.equal(assigned.size, d.assigned.length);
const pairs = new Map();
const key = (p) => [p.scannerId, p.tf, p.side].join("/");
for (const [scannerId, tf] of d.assigned)
  for (const side of ["long", "short"])
    pairs.set(key({ scannerId, tf, side }), []);
for (const c of controls) {
  const id = key(c.p);
  if (!pairs.has(id)) pairs.set(id, []);
  pairs.get(id).push(c);
}
function stats(rows) {
  const n = rows.length,
    wins = rows.filter(({ p }) => net(p) > 0).length;
  return {
    n,
    wins,
    wrPct: n ? +((100 * wins) / n).toFixed(2) : "",
    feesUSD: +rows.reduce((v, { p }) => v + p.fees, 0).toFixed(6),
    netUSD: +rows.reduce((v, { p }) => v + net(p), 0).toFixed(6),
  };
}
const prefix = (label, values) =>
  Object.fromEntries(
    Object.entries(values).map(([k, v]) => [label + "_" + k, v]),
  );
function summary(rows) {
  const closed = rows.filter((c) => c.p.status === "closed");
  const proof = closed.filter((c) => c.cell.verified);
  return {
    ...stats(proof),
    open: rows.filter((c) => c.p.status === "open").length,
    unverified: rows.filter((c) => !c.cell.verified).length,
    ...prefix("raw", stats(closed)),
    ...prefix("entryLast48h", stats(proof.filter((c) => c.p.entryAt >= since))),
    postEntries: rows.filter((c) => c.p.entryAt >= start && c.cell.verified)
      .length,
    ...prefix("postExit", stats(proof.filter((c) => c.p.exitAt >= start))),
  };
}
const report = Array.from(pairs, ([id, rows]) => {
  const [scanner, tf, side] = id.split("/");
  return {
    scanner,
    side,
    tf,
    active: assigned.has(scanner + "/" + tf),
    ...summary(rows),
  };
});
assert.equal(report.filter((r) => r.active).length, d.assigned.length * 2);
assert.equal(
  report.reduce((s, r) => s + r.raw_n + r.open, 0),
  controls.length,
);
csv(join(out, "eth-scanner-side-frame.csv"), report);
const groups = [];
for (const tf of ["1m", "3m", "5m", "15m", "30m"])
  for (const side of ["long", "short"])
    groups.push({
      tf,
      side,
      ...summary(controls.filter(({ p }) => p.side === side && p.tf === tf)),
    });
csv(join(out, "eth-frame-side.csv"), groups);
if (fills.length) csv(join(out, "verified-fills.csv"), fills);
const result = {
  fromUTC: new Date(d.start).toISOString(),
  cutoffUTC: new Date(d.cutoff).toISOString(),
  activationUTC: new Date(start).toISOString(),
  assignments: assigned.size,
  inactiveCells: report.length - assigned.size * 2,
  postFills: fills.length,
  ...summary(controls),
};
writeFileSync(
  join(out, "eth-summary.json"),
  JSON.stringify(result, null, 2) + "\n",
);
console.log(JSON.stringify(result));
