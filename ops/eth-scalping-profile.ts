import { validZeiReading } from "../server/src/scanners/ethZeiierman.ts";
/** Derive a dedicated runtime configuration while retaining the previous config on disk. */
import fs from "node:fs";
import {
  ConfigStore,
  ETH_SCANNER_PAPER_FRAMES,
  isEthScalpCell,
  type AppConfig,
  validateConfig,
} from "../server/src/config.ts";
import { scannerPairs } from "../server/src/scanners/allocation.ts";
import { willyContract } from "../shared/willyContracts.ts";

export function ethScalpingConfiguration(
  raw: AppConfig,
  effective: AppConfig,
): AppConfig {
  if (
    effective.execution.mode !== "paper" ||
    effective.execution.allowProduction
  )
    throw Error("ETH scalping requires the Paper account");
  const scanners = { ...raw.scanners };
  let cells = 0;
  for (const [scannerId, s] of Object.entries(effective.scanners)) {
    if (!s.enabled) continue;
    const pairs =
      !s.hidden && (willyContract(scannerId) || validZeiReading(scannerId,s))
        ? scannerPairs(s, effective.timeframes).filter(isEthScalpCell)
        : [];
    scanners[scannerId] = pairs.length
      ? { ...scanners[scannerId], enabled: true, pairs }
      : { ...scanners[scannerId], enabled: false };
    cells += pairs.length;
  }
  if (!cells) throw Error("No configured ETH scalping cells");
  return {
    ...raw,
    runtimeProfile: "eth-scalping",
    symbols: ["ETHUSD"],
    timeframes: [...ETH_SCANNER_PAPER_FRAMES],
    universe: { ...effective.universe, mode: "list" },
    scanners,
    executionPlans: (raw.executionPlans ?? []).map((p) =>
      p.enabled ? { ...p, enabled: false } : p,
    ),
    ml: { ...effective.ml, minProb: 0, useAsScore: false },
    autoTune: {
      ...effective.autoTune,
      enabled: false,
      oos: { ...effective.autoTune.oos, enabled: false },
    },
    incubator: {
      ...raw.incubator,
      enabled: false,
      promote: { ...effective.incubator.promote, auto: false },
      ...(effective.incubator.agents
        ? { agents: { ...effective.incubator.agents, enabled: false } }
        : {}),
      ...(effective.incubator.mirror
        ? { mirror: { ...effective.incubator.mirror, enabled: false } }
        : {}),
    },
    validation: {
      ...effective.validation,
      walkForward: { ...effective.validation.walkForward, autoRun: false },
      shadow: { ...effective.validation.shadow, enabled: false },
    },
  };
}

if (import.meta.main) {
  const [source, target] = process.argv.slice(2);
  if (!source || !target)
    throw Error("Supply the current config and a new staging filename");
  const raw = JSON.parse(fs.readFileSync(source, "utf8")) as AppConfig;
  const current = new ConfigStore(source).get();
  const next = ethScalpingConfiguration(raw, current);
  const errors = validateConfig({
    ...current,
    ...next,
    scanners: { ...current.scanners, ...next.scanners },
  });
  if (errors.length) throw Error(errors.join("; "));
  fs.writeFileSync(target, JSON.stringify(next, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  try {
    const prepared = new ConfigStore(target).get();
    console.log(
      JSON.stringify({
        profile: prepared.runtimeProfile,
        mode: prepared.execution.mode,
        pairs: Object.values(prepared.scanners)
          .filter((s) => s.enabled)
          .reduce((n, s) => n + (s.pairs?.length ?? 0), 0),
      }),
    );
  } catch (e) {
    fs.unlinkSync(target);
    throw e;
  }
}
