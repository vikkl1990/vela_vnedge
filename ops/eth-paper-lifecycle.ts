/** Validate first. Apply while stopped. No book writes, force-close or reset. */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  commitFleetConfig,
  requireFleetMaintenance,
} from "./fleet-maintenance.ts";
import { expandPaper } from "./eth-paper-expansion.ts";
import {
  ConfigStore,
  DATA_DIR,
  validateConfig,
  type AppConfig,
} from "../server/src/config.ts";
import { ScannerRegistry } from "../server/src/scanners/registry.ts";
import { installEthPaperSources } from "../server/src/scanners/ethPaperSources.ts";
import { ETH_STRAT } from "../server/src/scanners/ethStrat.ts";

const additions = [
  "htf-sweep-cisd-market",
  "adaptive-squeeze-momentum-pro",
  "phantom-trend-cloud",
];
export function expandShortFrames(cfg: AppConfig) {
  // The previous cutover is a prerequisite. Never silently change a reading.
  const next = expandPaper(cfg);
  if (!isDeepStrictEqual(next, cfg))
    throw Error("Expected the reviewed ETH Paper readings and Both mode");
  for (const id of additions) {
    const sc = next.scanners[id];
    if (
      !sc?.enabled ||
      sc.hidden ||
      sc.sources?.join(",") !== "alert" ||
      !sc.pairs?.some((p) => p.symbol === "ETHUSD" && p.tf === "15m") ||
      sc.pairs.some((p) => p.symbol !== "ETHUSD") ||
      (id === "htf-sweep-cisd-market" &&
        (sc.inputs?.entryModeInput !== "Market" ||
          sc.inputs.webhookInput !== true ||
          sc.inputs.intrabarModelInput !== "Conservative"))
    )
      throw Error("Unexpected reading for " + id);
    for (const tf of ["1m", "3m", "5m"]) {
      if (!next.timeframes.includes(tf)) throw Error("Inactive frame " + tf);
      if (!sc.pairs.some((p) => p.tf === tf))
        sc.pairs.push({ symbol: "ETHUSD", tf });
    }
  }
  const errors = validateConfig(next);
  if (errors.length) throw Error(errors.join(", "));
  return next;
}

if (import.meta.main) {
  const apply = process.argv.includes("--apply");
  if (process.argv.slice(2).some((arg) => arg !== "--apply"))
    throw Error("Only --apply is supported");
  if (apply) requireFleetMaintenance();
  const file = path.join(DATA_DIR, "config.json");
  const before = fs.readFileSync(file, "utf8");
  const raw = JSON.parse(before) as AppConfig;
  const next = expandShortFrames(new ConfigStore(file).get());
  const registry = new ScannerRegistry();
  installEthPaperSources(registry.all());
  const db = new DatabaseSync(path.join(DATA_DIR, "vnedge.db"), {
    readOnly: true,
  });
  try {
    for (const id of [ETH_STRAT, ...additions]) {
      const script = registry.get(id);
      if (
        script?.status !== "ok" ||
        (id === ETH_STRAT && !script.patches.includes("eth-strat-paper-v2")) ||
        db
          .prepare(
            "SELECT 1 FROM script_health WHERE scanner_id=? AND quarantined=1",
          )
          .get(id)
      )
        throw Error("Source unavailable or held " + id);
      if (id !== ETH_STRAT) raw.scanners[id].pairs = next.scanners[id].pairs;
      console.log(
        id,
        next.scanners[id].pairs?.map((p) => p.tf),
        script.patches.at(-1),
      );
    }
  } finally {
    db.close();
  }
  if (apply)
    console.log(
      "Original settings saved",
      commitFleetConfig(
        file,
        before,
        JSON.stringify(raw, null, 2) + "\n",
        "eth-lifecycle-" + Date.now(),
        () => requireFleetMaintenance(),
      ),
    );
}
