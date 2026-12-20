// Build private, observation-only inputs. Nothing here grants execution permission.
// node ops/eth-agent-artifacts.mjs report.json candles.gz new-private-directory
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { dashboard } from "./eth-agent-study.mjs";
import { loadAgentStudies } from "../server/src/isolation/ethAgentJournal.ts";
import {
  loadMemory,
  loadWarmup,
} from "../server/src/research/ethIndicatorHistory.ts";
import {
  IndicatorTape,
  windows,
} from "../server/src/research/ethIndicators.ts";
export function warmup(gz, now) {
  const tape = new IndicatorTape();
  const frames = new Map();
  const records = gunzipSync(gz)
    .toString()
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .sort((a, b) => a.receivedAt - b.receivedAt);
  for (const e of records) {
    if (
      e.kind !== "candle_closed" ||
      e.source !== "execution-candles" ||
      e.symbol !== "ETHUSD" ||
      e.receivedAt >= now ||
      e.receivedAt < now - 86400000 ||
      e.receivedAt !== e.payload.receivedAt ||
      !tape.push(e.payload)
    )
      continue;
    const rows = frames.get(e.payload.tf) ?? [];
    rows.push(e);
    if (rows.length > 40) rows.shift();
    frames.set(e.payload.tf, rows);
  }
  for (const tf of windows.keys()) {
    const last = frames.get(tf)?.at(-1);
    assert(
      last && tape.frame(tf, last.receivedAt + 1),
      "Insufficient continuous warmup on " + tf,
    );
  }
  return [...frames.values()]
    .flat()
    .sort((a, b) => a.receivedAt - b.receivedAt);
}
if (import.meta.main) {
  const [, , report, closes, dest] = process.argv;
  const now = Date.now();
  const r = JSON.parse(readFileSync(report, "utf8"));
  const board = dashboard(r);
  assert(
    r.memory.through === r.cut && r.through < now && r.memory.rows.length > 0,
  );
  const seed = warmup(readFileSync(closes), now);
  mkdirSync(dest, { mode: 0o700 });
  for (const [name, content] of [
    ["eth-agent-study", board],
    ["eth-indicator-history", r.memory],
    ["eth-indicator-warmup", seed],
  ])
    writeFileSync(join(dest, name + ".json"), JSON.stringify(content), {
      mode: 0o600,
      flag: "wx",
    });
  assert(loadWarmup(dest, now).length === seed.length);
  assert(loadAgentStudies(dest).size === Object.keys(board.scopes).length);
  assert(loadMemory(dest, now).length === r.memory.rows.length);
  console.log(
    "Validated",
    seed.length,
    "closes and",
    r.memory.rows.length,
    "historical cases",
  );
}
