// Public historical data only. No execution or account credentials.
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  renameSync,
} from "node:fs";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import { markets } from "../meme/scanners.ts";
import { frames } from "../shared/meme.ts";
const [dir, cut] = process.argv.slice(2),
  end = Number(cut);
assert(dir && end % 1800 === 0 && end * 1000 <= Date.now());
mkdirSync(dir, { recursive: true, mode: 0o700 });
const curl = promisify(execFile);
let next = 0;
async function get(url) {
  for (let i = 0; i < 4; i++) {
    const t = Math.max(next, Date.now());
    next = t + 225;
    await sleep(t - Date.now());
    try {
      const { stdout } = await curl(
        "curl",
        [
          "-fsS",
          "--max-time",
          "14",
          "https://api.india.delta.exchange/v2/" + url,
        ],
        { maxBuffer: 16_777_216 },
      );
      const body = JSON.parse(stdout);
      if (body.success && Array.isArray(body.result)) return body.result;
    } catch (e) {
      if (String(e.stderr).includes("429")) next = Date.now() + 30000;
    }
    await sleep((i + 1) * 1500);
  }
  throw Error("Unavailable public data for " + url);
}
const path = join(dir, "products.json");
if (!existsSync(path))
  writeFileSync(
    path,
    JSON.stringify(
      await get(
        "products?contract_types=perpetual_futures&states=live&page_size=500",
      ),
    ),
  );
const assets = markets(JSON.parse(readFileSync(path))).filter((x) => x.active);
console.log("contracts", assets.length);
const jobs = [];
for (const a of assets)
  for (const tf of frames) {
    const file = join(dir, a.symbol + "-" + tf + ".json.gz");
    if (existsSync(file)) continue;
    jobs.push(async () => {
      const dt = parseInt(tf) * 60,
        start = end - 28 * 86400 - 96 * dt;
      const byTime = new Map();
      for (let to = end; to > start;) {
        const from = Math.max(start, to - dt * 1998);
        const bars = await get(
          "history/candles?resolution=" +
            tf +
            "&symbol=" +
            a.symbol +
            "&start=" +
            from +
            "&end=" +
            to,
        );
        for (const bar of bars) {
          const t = Number(bar.time);
          if (t >= from && t < to && t % dt === 0) byTime.set(t, bar);
        }
        to = from;
      }
      const rows = [...byTime.values()].sort((x, y) => x.time - y.time);
      writeFileSync(
        file + ".tmp",
        gzipSync(JSON.stringify({ a, tf, start, end, rows })),
      );
      renameSync(file + ".tmp", file);
      console.log(a.symbol, tf, rows.length, (end - start) / dt - rows.length);
    });
  }
let failures = 0;
async function worker() {
  while (jobs.length) {
    try {
      await jobs.shift()();
    } catch (e) {
      console.error(e.message);
      failures++;
    }
  }
}
await Promise.all([worker(), worker(), worker()]);
process.exitCode = failures ? 1 : 0;
