// Offline adapter to the canonical scanner. Never infer trade-side imbalance from candles.
import { gunzipSync, createGzip } from "node:zlib";
import { createWriteStream, readFileSync, readdirSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { once } from "node:events";
import { join } from "node:path";
import assert from "node:assert/strict";
import { analyze, step } from "../../meme/scanners.ts";
import { frames } from "../../shared/meme.ts";
const [history, btc, dst] = process.argv.slice(2);
const read = (file) => JSON.parse(gunzipSync(readFileSync(file)));
const markets = readdirSync(history)
  .filter((x) => x.endsWith("-1m.json.gz"))
  .map((x) => x.split("-")[0])
  .sort();
assert(markets.length && !markets.includes("BTCUSD"));
const benchmark = read(btc);
const output = createGzip({ level: 1 });
const done = pipeline(output, createWriteStream(dst, { mode: 0o600 }));
function aggregate(rows, tf) {
  const n = parseInt(tf),
    bars = [];
  for (let i = 0; i < rows.length;) {
    const start = rows[i][0];
    if (start % (60 * n) || rows[i + n - 1]?.[0] !== start + (n - 1) * 60) {
      i++;
      continue;
    }
    const chunk = rows.slice(i, i + n);
    bars.push({
      time: start,
      open: rows[i][1],
      high: Math.max(...chunk.map((x) => x[2])),
      low: Math.min(...chunk.map((x) => x[3])),
      close: chunk.at(-1)[4],
      volume: chunk.reduce((x, y) => x + y[5], 0),
    });
    i += n;
  }
  return bars;
}
let signals = 0,
  windows = 0;
for (const symbol of [...markets, "BTCUSD"]) {
  for (const tf of frames) {
    const asset =
      symbol === "BTCUSD"
        ? {
            symbol,
            tick: +benchmark.product.tick_size,
            cv: +benchmark.product.contract_value,
          }
        : null;
    const src = asset
      ? {
          a: asset,
          rows: aggregate(benchmark.rows, tf),
          start: benchmark.start,
          end: benchmark.end,
        }
      : read(join(history, symbol + "-" + tf + ".json.gz"));
    const bars = [],
      dt = step(tf),
      first = asset ? src.start : src.end - 28 * 86400;
    assert.equal(src.a.symbol, symbol);
    let last = 0;
    for (const b of src.rows) {
      const bar = {
        time: b.time * 1000,
        open: +b.open,
        close: +b.close,
        high: +b.high,
        low: +b.low,
        volume: +b.volume,
      };
      assert(
        bar.time > last &&
          bar.time % dt === 0 &&
          Object.values(bar).every(Number.isFinite) &&
          bar.high >= Math.max(bar.open, bar.close) &&
          bar.low <= Math.min(bar.open, bar.close) &&
          bar.low > 0 &&
          bar.volume >= 0,
      );
      if (last + dt !== bar.time) bars.length = 0;
      last = bar.time;
      bars.push(bar);
      if (bars.length > 96) bars.shift();
      const at = bar.time + dt;
      if (
        bars.length !== 96 ||
        !bar.volume ||
        at < first * 1000 ||
        at >= src.end * 1000
      )
        continue;
      windows++;
      const r = analyze(src.a, tf, bars, {
        bid: bar.close,
        ask: bar.close,
        bidQty: 1,
        askQty: 1,
        turnover: 0,
        change: 0,
        at,
      });
      for (const t of r.triggers) {
        assert(t.scanner !== "Liquidity");
        signals++;
        if (
          !output.write(
            JSON.stringify([
              symbol,
              tf,
              t.scanner,
              t.side,
              at / 1000,
              t.stop,
              r.spark,
            ]) + "\n",
          )
        )
          await once(output, "drain");
      }
    }
  }
}
output.end();
await done;
console.log({ markets: markets.length, windows, signals });
