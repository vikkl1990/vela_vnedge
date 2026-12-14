#!/usr/bin/env node
/** Preview or apply ETHUSD Willy allocations and retire the ETH scalping shadow schedule. */
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ConfigStore,
  validateConfig,
  type AppConfig,
  type ScannerConfig,
} from "../server/src/config.ts";
import { ScannerRegistry } from "../server/src/scanners/registry.ts";
import { scannerPairs } from "../server/src/scanners/allocation.ts";
import { sourceReader } from "../server/src/scanners/sourceReaders.ts";
import { candleReplayBlock } from "../server/src/paper/basket.ts";
import { ScriptHealth } from "../server/src/scanners/health.ts";
import {
  WILLY_CONTRACTS,
  willyNativeProfileId,
  willyReplayable,
  willyScannerCandidates,
} from "../shared/willyContracts.ts";

const apply = process.argv.includes("--apply");
if (
  apply &&
  ["vnedge", "vnedge-api"].some(
    (unit) =>
      execFileSync(
        "systemctl",
        ["show", unit, "--property=ActiveState", "--value"],
        { encoding: "utf8" },
      ).trim() !== "inactive",
  )
)
  throw Error("Stop both services before applying the cutover");

const file = path.resolve(process.env.VNEDGE_CONFIG ?? "data/config.json");
const before = fs.readFileSync(file, "utf8");
const raw = JSON.parse(before) as AppConfig;
const cfg = new ConfigStore(file).get();
if (cfg.execution.mode !== "paper" || cfg.execution.allowProduction)
  throw Error("The ETH cutover requires paper mode with production disabled");

const symbol = "ETHUSD";
const frames = ["1m", "3m", "5m", "15m", "30m"];
const scalp = (cell: { symbol: string; tf: string }) =>
  cell.symbol === symbol && frames.includes(cell.tf);
const registry = new ScannerRegistry();
const db = new DatabaseSync(path.join(path.dirname(file), "vnedge.db"), {
  readOnly: true,
});
const held = new Map(
  (
    db
      .prepare(
        "SELECT scanner_id,reason FROM script_health WHERE quarantined=1",
      )
      .all() as Array<{ scanner_id: string; reason: string | null }>
  ).map((r) => [r.scanner_id, r.reason ?? "Runtime quarantine"]),
);
db.close();
const quarantinedSources = new Set(
  [...held.keys()].flatMap((id) => {
    const source = registry.get(id)?.source;
    return source ? [source] : [];
  }),
);

const refusal = (id: string) => {
  if (ScriptHealth.operatorHeld(id)) return "Operator hold";
  const scanner = registry.get(id);
  if (held.has(id)) return held.get(id);
  if (!scanner || scanner.status !== "ok")
    return scanner?.reason ?? "Runnable source unavailable";
  if (quarantinedSources.has(scanner.source))
    return "Source matches a quarantined scanner";
  if (sourceReader(id) || candleReplayBlock(id))
    return "Requires the isolated execution adapter";
  if (!cfg.scanners[id]) return "Configured reading unavailable";
  if (cfg.scanners[id].hidden) return "Scanner hidden";
  return null;
};

const scanners = { ...raw.scanners };
const allocations: Array<{ scannerId: string; tf: string }> = [];
const skipped: Array<{
  name: string;
  tf: string;
  reason: string | null | undefined;
}> = [];
const chartOnly: string[] = [];
// Run one account reading per author publication and frame. Keep the existing
// account variant first, then port the configured native research frame.
for (const contract of WILLY_CONTRACTS) {
  if (!willyReplayable(contract.role)) {
    chartOnly.push(contract.name);
    continue;
  }
  const native = willyNativeProfileId(contract.scannerIds[0]);
  const ids = willyScannerCandidates(contract);
  for (const tf of frames) {
    const cell = { symbol, tf };
    const current = ids.find(
      (id) =>
        cfg.scanners[id]?.enabled &&
        scannerPairs(cfg.scanners[id], cfg.timeframes).some(
          (p) => p.symbol === symbol && p.tf === tf,
        ),
    );
    const priorNative =
      native &&
      cfg.executionPlans?.some(
        (p) =>
          p.enabled &&
          p.scannerId === native &&
          p.symbol === symbol &&
          p.tf === tf,
      );
    if (!current && tf !== "15m" && !priorNative) continue;
    const candidates = [current, priorNative ? native : null, ...ids].filter(
      (id): id is string => Boolean(id),
    );
    const id = candidates.find((candidate) => !refusal(candidate));
    if (!id) {
      skipped.push({ name: contract.name, tf, reason: refusal(candidates[0]) });
      continue;
    }
    const sc: ScannerConfig = { ...cfg.scanners[id], ...scanners[id] };
    const pairs = sc.enabled ? scannerPairs(sc, cfg.timeframes) : [];
    scanners[id] = {
      ...sc,
      enabled: true,
      pairs: [...pairs.filter((p) => p.symbol !== symbol || p.tf !== tf), cell],
    };
    allocations.push({ scannerId: id, tf });
  }
}
const plans = (raw.executionPlans ?? []).map((p) =>
  scalp(p) && p.enabled ? { ...p, enabled: false } : p,
);
const paperOnlyCells = [
  ...(cfg.incubator.paperOnlyCells ?? []).filter((p) => !scalp(p)),
  ...frames.map((tf) => ({ symbol, tf })),
];
const next: AppConfig = {
  ...raw,
  scanners,
  executionPlans: plans,
  incubator: { ...raw.incubator, paperOnlyCells },
};
const merged = {
  ...cfg,
  scanners: { ...cfg.scanners, ...scanners },
  executionPlans: plans,
  incubator: { ...cfg.incubator, paperOnlyCells },
};
const errors = validateConfig(merged);
if (errors.length) throw Error(errors.join("; "));
const cap = cfg.incubator.promote.maxFleet;
if (
  cfg.incubator.promote.countLimitsEnabled !== false &&
  Object.values(merged.scanners)
    .filter((sc) => sc.enabled && !sc.hidden)
    .reduce((n, sc) => n + scannerPairs(sc, cfg.timeframes).length, 0) > cap
)
  throw Error("The cutover exceeds the configured fleet cap");
if (!allocations.length) throw Error("No runnable Willy scanners for ETH");

const disabledPlans = (raw.executionPlans ?? []).filter(
  (p) => p.enabled && scalp(p),
).length;
console.log(
  JSON.stringify({
    dryRun: !apply,
    allocations,
    skipped,
    chartOnly,
    disabledPlans,
  }),
);
if (apply) {
  if (fs.readFileSync(file, "utf8") !== before)
    throw Error("Configuration changed during cutover");
  const backup = `${file}.before-eth-willy-paper-${Date.now()}`;
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(backup, before, { mode: 0o600, flag: "wx" });
  try {
    fs.writeFileSync(temporary, JSON.stringify(next, null, 2) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
  console.log(JSON.stringify({ backup }));
}
