// Offline audit. Reads a private directory of assignments, scanner settings and closed candles.
// Verify all warm executions against full PineTS results, including plots and alert metadata.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ScannerRegistry } from "../server/src/scanners/registry.ts";
import { installEthPaperSources } from "../server/src/scanners/ethPaperSources.ts";
import { readingLegacy } from "../server/src/scanners/legacy.ts";
import { preparePrefix, eligible } from "../server/src/pine/ethPrefix.ts";
import { runJob } from "../server/src/pine/worker.ts";
const dir = process.argv[2];
const read = (name) => JSON.parse(readFileSync(dir + "/" + name + ".json"));
const reg = new ScannerRegistry();
installEthPaperSources(reg.all());
const config = read("resolved"),
  history = read("history"),
  enabled = read("assignments");
const proof = [],
  toTest = [];
let k = 0;
for (const [scannerId, s] of Object.entries(enabled)) {
  const source = reg.get(scannerId).patched,
    sc = config[scannerId] ?? {},
    hash = createHash("sha256").update(source).digest("hex");
  for (const { tf } of s.pairs) {
    const bars = history[tf].slice(-1001);
    const time = bars.at(-1).time + parseInt(tf) * 60000;
    const job = {
      id: ++k,
      source,
      scannerId,
      symbol: "ETHUSD",
      tf,
      tickSize: 0.05,
      bars: bars.slice(1),
      tailBars: 3,
      plotTail: sc.rule ? 1000 : 400,
      inputs:
        sc.inputs && Object.keys(sc.inputs).length ? sc.inputs : undefined,
      timezone: sc.timezone,
      legacyConditionTitles: readingLegacy().has(scannerId),
    };
    const prior = { ...job, bars: bars.slice(0, -1) };
    if (!eligible(job, time)) continue;
    const row = {
      scannerId,
      tf,
      hash,
      eligible: eligible(job, time),
      ms: 0,
      identical: false,
    };
    proof.push(row);
    const start = performance.now();
    const resume = await preparePrefix(prior, runJob);
    row.ms = Math.round(performance.now() - start);
    if (resume) toTest.push({ resume, job, row });
  }
  global.gc?.();
  console.log(
    scannerId,
    toTest.length,
    Math.round(process.memoryUsage().heapUsed / 1048576),
  );
}
function save() {
  writeFileSync(dir + "/parity.json", JSON.stringify(proof));
}
save();
for (const a of toTest) {
  const { job, row } = a;
  const at = performance.now();
  const fast = await a.resume(job);
  a.resume = null;
  row.finish = Math.round(performance.now() - at);
  const ordinary = await runJob(job);
  row.identical =
    !!fast?.ok &&
    ordinary.ok &&
    isDeepStrictEqual({ ...ordinary, ms: 0 }, { ...fast, ms: 0 });
  if (!row.identical) console.log("miss", row.scannerId, job.tf);
  save();
}
assert(
  proof.length > 0 && proof.every((r) => r.identical),
  "Prefix parity failed",
);
console.log(
  "matched",
  proof.filter((r) => r.identical).length,
  "of",
  proof.length,
);
