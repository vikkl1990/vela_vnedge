// Read-only compatibility and causal prefix check against ETHUSD candles.
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import assert from "node:assert/strict";
import { ScannerRegistry } from "../server/src/scanners/registry.ts";
import { installEthPaperSources } from "../server/src/scanners/ethPaperSources.ts";
import { zeiReaders, zeiPlan } from "../server/src/scanners/ethZeiierman.ts";
import { PinePool } from "../server/src/pine/pool.ts";
import { extractEvents } from "../server/src/scanners/extractor.ts";
import { readingOf } from "../server/src/scanners/reading.ts";
import { applyRules } from "../server/src/scanners/rules.ts";
import { willyContract } from "../shared/willyContracts.ts";
import { csv } from "./eth-combined-report.mjs";
export const extra = [
  "ict-structure-engine",
  "harmonic-gartley-engine",
  "kalman-supertrend-sentinel-v1-native",
];
export function options(id, current) {
  if (
    ["adaptive-momentum-classifier", "adaptive-volatility-trend"].includes(id)
  )
    return { ...current, sources: ["alert"] };
  if (zeiPlan(id))
    return {
      reader: 1,
      sources: ["alert"],
      labels: [],
      sides: {},
      entryProtection: "native",
      entryExecution:
        id === "trend-impulse-channels-zeiierman" ? undefined : "market",
      exitMode: "both",
    };
  if (extra.includes(id) && id !== "kalman-supertrend-sentinel-v1-native")
    return {
      reader: 3,
      sources: ["alert"],
      inputs: { webhookInput: true },
      exitMode: "both",
    };
  return current;
}
export const digest = (s) => createHash("sha256").update(s).digest("hex");
export function readingHash(sc, id, tf, s) {
  const { extract, rule } = readingOf(
    sc,
    id,
    parseInt(tf) * 60000,
    s.patched,
    s.variantOf,
  );
  return digest(JSON.stringify({ extract, rule, timezone: sc.timezone }));
}
if (import.meta.main) {
  const dir = process.argv[2],
    get = (name) => JSON.parse(readFileSync(join(dir, name + ".json")));
  const cfg = get("cfg"),
    history = get("history");
  const registry = new ScannerRegistry();
  installEthPaperSources(registry.all());
  const ids = [
    ...new Set([
      ...zeiReaders(),
      ...extra,
      ...Object.keys(cfg.scanners).filter((id) => cfg.scanners[id].enabled),
    ]),
  ];
  const tasks = ids.flatMap((id) => cfg.frames.map((tf) => ({ id, tf })));
  const pool = new PinePool(3, 25000),
    results = [];
  const log = () =>
    writeFileSync(join(dir, "runs.json"), JSON.stringify(results));
  async function loop() {
    while (tasks.length) {
      const { id, tf } = tasks.shift();
      const row = {
        id,
        tf,
        author: zeiPlan(id) ? "Zeiierman" : "Willy Algo",
        run: false,
      };
      try {
        assert(!cfg.held[id] && !cfg.scanners[id]?.hidden);
        const s = registry.get(id);
        assert(s && s.status === "ok", s?.reason ?? "Source unavailable");
        assert(zeiPlan(id) || willyContract(id));
        const sc = options(id, cfg.scanners[id]),
          step = parseInt(tf) * 60000;
        const { extract, rule } = readingOf(
          sc,
          id,
          step,
          s.patched,
          s.variantOf,
        );
        const full = history[tf].slice(-1000);
        assert(
          full.length === 1000 &&
            full.every(
              (b, i) =>
                b.time % step === 0 &&
                (!i || b.time === full[i - 1].time + step) &&
                b.time + step <= Date.now(),
            ),
        );
        row.source = digest(s.patched);
        row.reading = readingHash(sc, id, tf, s);
        async function run(bars) {
          const r = await pool.run({
            scannerId: id,
            source: s.patched,
            symbol: "ETHUSD",
            tf,
            tickSize: 0.05,
            bars,
            tailBars: "all",
            plotTail: bars.length,
            inputs: sc.inputs,
            timezone: sc.timezone,
          });
          assert(r.ok, r.error || "worker failure");
          const derived = applyRules({
            scannerId: id,
            bars,
            alerts: r.alerts,
            shapes: r.shapes,
            labels: r.labels,
            plots: r.plots,
            mode: "backtest",
            ...rule,
          });
          const events = extractEvents(r.alerts, r.shapes, {
            ...extract,
            derived,
            drawn: r.labels,
          });
          return { events, alerts: r.alerts, warnings: r.dataWarnings };
        }
        const start = performance.now();
        const r = await run(full);
        row.ms = Math.round(performance.now() - start);
        const entries = r.events.filter((e) => e.kind === "entry");
        row.entries = entries.length;
        row.warnings = r.warnings?.length ?? 0;
        row.exits = r.events.filter((e) => e.kind === "exit").length;
        row.protected = entries.filter(
          (e) => e.sl > 0 && Number.isFinite(e.sl),
        ).length;
        row.long = entries.filter((e) => e.side === "long").length;
        row.short = entries.length - row.long;
        if (zeiPlan(id)) {
          const plans = r.alerts.filter(
            (a) =>
              a.type === "alert" &&
              /^(LONG|SHORT) ETH Paper Zeiierman structure/.test(a.message),
          );
          row.alerts = plans.length;
          row.blocked = r.alerts.filter((a) =>
            a.message?.includes("Zeiierman structure blocked"),
          ).length;
          assert.equal(row.alerts, row.entries);
          assert.equal(row.exits, 0);
          for (const e of entries) {
            const b = full[e.barIndex],
              d = e.side === "long" ? 1 : -1;
            assert(
              b.time === e.barTime &&
                e.price === b.close &&
                Number.isFinite(e.sl) &&
                d * (e.price - e.sl) > 0 &&
                e.sl > 0 &&
                e.tp.length === 3,
            );
            assert(
              e.tp.every(
                (px, i) =>
                  px > 0 &&
                  Math.abs(px - e.price - (e.price - e.sl) * 2 * (i + 1)) <
                    0.026,
              ),
            );
          }
          const checkpoint =
            entries.filter((e) => e.barIndex > 100 && e.barIndex < 999).at(-1)
              ?.barIndex ?? 849;
          const partial = await run(full.slice(0, checkpoint + 1));
          const atClose = (events) =>
            events.filter(
              (e) => e.kind === "entry" && e.barIndex === checkpoint,
            );
          assert.deepEqual(atClose(partial.events), atClose(r.events));
          row.prefix = true;
        }
        row.run = true;
      } catch (e) {
        row.error = e.message.slice(0, 150);
      }
      results.push(row);
      log();
      if (!row.run || results.length % 25 === 0)
        console.log(id, tf, row.run, row.error ?? "", results.length);
    }
  }
  try {
    await Promise.all([loop(), loop(), loop()]);
  } finally {
    await pool.stop();
  }
  csv(
    join(dir, "runs.csv"),
    results.map((r) => ({
      id: r.id,
      tf: r.tf,
      author: r.author,
      run: r.run,
      source: r.source,
      ms: r.ms,
      entries: r.entries,
      protected: r.protected,
      long: r.long,
      short: r.short,
      exits: r.exits,
      warnings: r.warnings,
      prefix: r.prefix,
      error: r.error,
    })),
  );
  console.log(
    "tested",
    results.length,
    "ok",
    results.filter((r) => r.run).length,
  );
}
