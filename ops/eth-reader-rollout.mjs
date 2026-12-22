// Prepare a new private configuration for a separate maintenance step. Never write to the running book.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  ConfigStore,
  ETH_SCANNER_PAPER_FRAMES as frames,
  paperOnlyCell,
  validateConfig,
} from "../server/src/config.ts";
import { ScriptHealth } from "../server/src/scanners/health.ts";
import { ScannerRegistry } from "../server/src/scanners/registry.ts";
import { installEthPaperSources } from "../server/src/scanners/ethPaperSources.ts";
import {
  zeiPlan,
  zeiReaders,
  validZeiReading,
} from "../server/src/scanners/ethZeiierman.ts";
import { willyContract } from "../shared/willyContracts.ts";
import { assertPaper } from "./fleet-maintenance.ts";
import { extra, options, digest, readingHash } from "./eth-reader-check.mjs";

export function allocation(id) {
  // The two readers of the same publication must never double-enter.
  return frames
    .filter((tf) =>
      id === "liquidity-trail-matrix-atr-maker"
        ? tf === "15m"
        : id === "liquidity-trail-matrix-author-native"
          ? tf !== "15m"
          : true,
    )
    .map((tf) => ({ symbol: "ETHUSD", tf }));
}
export function checkProof(sc, id, tf, s, proof) {
  const key = id + " " + tf;
  assert(s?.status === "ok", key + " source unavailable");
  assert(
    proof?.id === id &&
      proof.tf === tf &&
      proof.run === true &&
      proof.warnings === 0,
    key + " failed replay",
  );
  assert(
    proof.source === digest(s.patched) &&
      proof.reading === readingHash(sc, id, tf, s),
    key + " reading changed",
  );
  if (zeiPlan(id))
    assert(
      validZeiReading(id, sc) &&
        proof.prefix === true &&
        proof.entries === proof.protected &&
        proof.entries === proof.alerts,
      key + " unproven plan",
    );
}
export function prepare(raw, cfg, held) {
  assertPaper(cfg);
  assert.equal(cfg.runtimeProfile, "eth-scalping");
  assert(cfg.ethScannerPaper?.independentSides);
  assert(frames.every((tf) => paperOnlyCell(cfg, { symbol: "ETHUSD", tf })));
  const next = structuredClone(raw);
  next.ethScannerPaper.reserveOpposite = true;
  const published = new Set();
  const ids = new Set([
    ...Object.keys(cfg.scanners).filter((id) => cfg.scanners[id].enabled),
    ...extra,
    ...zeiReaders(),
  ]);
  for (const id of ids) {
    const cur = cfg.scanners[id];
    assert(
      !held.has(id) && !ScriptHealth.operatorHeld(id) && !cur?.hidden,
      id + " hidden or held",
    );
    const author = willyContract(id);
    assert(author || zeiPlan(id), id + " unknown");
    assert(cur?.enabled || extra.includes(id) || zeiPlan(id));
    const sc = options(id, cur);
    assert(sc, id + " missing reader");
    const pairs = allocation(id);
    for (const { tf } of pairs) {
      const key = (author?.publication || id) + "/" + tf;
      assert(!published.has(key), key + " duplicate assignment");
      published.add(key);
    }
    next.scanners[id] = {
      symbols: null,
      timeframes: null,
      ...sc,
      enabled: true,
      hidden: false,
      pairs,
    };
  }
  return { next, ids };
}
if (import.meta.main) {
  const [file, dbfile, runs, output] = process.argv.slice(2);
  const db = new DatabaseSync(dbfile, { readOnly: true });
  const held = new Set(
    db
      .prepare("select scanner_id from script_health where quarantined=1")
      .all()
      .map((r) => r.scanner_id),
  );
  db.close();
  const read = (path) => JSON.parse(readFileSync(path, "utf8"));
  const cfg = new ConfigStore(file).get();
  const { next, ids } = prepare(read(file), cfg, held);
  const registry = new ScannerRegistry();
  installEthPaperSources(registry.all());
  const rows = read(runs);
  assert.equal(rows.length, ids.size * frames.length);
  const proofs = new Map(rows.map((r) => [r.id + "/" + r.tf, r]));
  assert.equal(proofs.size, rows.length);
  const verify = (effective) => {
    assertPaper(effective);
    assert.deepEqual(validateConfig(effective), []);
    for (const key of ["execution", "risk", "paper", "incubator"])
      assert.deepEqual(effective[key], cfg[key]);
    assert.deepEqual(effective.ethScannerPaper, {
      ...cfg.ethScannerPaper,
      reserveOpposite: true,
    });
    for (const id of ids) {
      const sc = effective.scanners[id];
      assert(sc.enabled && !sc.hidden);
      assert.deepEqual(sc.pairs, allocation(id));
      for (const tf of frames)
        checkProof(sc, id, tf, registry.get(id), proofs.get(id + "/" + tf));
    }
  };
  verify({
    ...cfg,
    scanners: {
      ...cfg.scanners,
      ...Object.fromEntries([...ids].map((id) => [id, next.scanners[id]])),
    },
    ethScannerPaper: next.ethScannerPaper,
  });
  writeFileSync(output, JSON.stringify(next, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  verify(new ConfigStore(output).get());
  console.log(
    "ETH Paper verified",
    ids.size,
    "readers",
    frames.map((tf) => [
      tf,
      [...ids].filter((id) => allocation(id).some((p) => p.tf === tf)).length,
    ]),
    "held",
    held.size,
  );
}
