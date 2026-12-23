// Separate candle sensitivity study. No order book or account calls. Never used by execution.
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";
import assert from "node:assert/strict";
import { analyze, step } from "../meme/scanners.ts";
import { regimeNames, regimeTests } from "./meme-regime.mjs";
import { costs } from "../meme/book.ts";
import { frames } from "../shared/meme.ts";
const [dir, out] = process.argv.slice(2);
const markets = readdirSync(dir)
  .filter((x) => x.endsWith("-1m.json.gz"))
  .sort()
  .map((x) => x.split("-")[0]);
const day = 86400000;
const read = (s, tf) =>
  JSON.parse(gunzipSync(readFileSync(join(dir, s + "-" + tf + ".json.gz"))));
const end = read(markets[0], "1m").end * 1000;
const rawStart = end - 28 * day,
  mid = end - 14 * day;
const cells = new Map(),
  manifest = [];
const variants = ["base", "active6of12", "max2ATR", "both", ...regimeNames];
for (const fold of ["first14", "last14"])
  for (const scanner of ["Momentum", "EMA 9/21", "Band reclaim", "Liquidity"])
    for (const side of ["short", "long"])
      for (const tf of frames) {
        const row = {
          fold,
          scanner,
          side,
          tf,
          status:
            scanner === "Liquidity" ? "needs historical quotes" : "OHLCV only",
          signals: 0,
          noTradeOrGap: 0,
          bounds: 0,
        };
        for (const v of variants)
          row[v] = { n: 0, w: 0, net: 0, stress: 0, stop: 0, fees: 0 };
        cells.set([fold, scanner, side, tf].join("/"), row);
      }
function clean(rows) {
  return rows.map((x) => {
    const y = {
      time: x.time * 1000,
      open: +x.open,
      high: +x.high,
      low: +x.low,
      close: +x.close,
      volume: +x.volume,
    };
    assert(
      Object.values(y).every(Number.isFinite) &&
        y.high >= Math.max(y.open, y.close) &&
        y.low <= Math.min(y.open, y.close) &&
        y.low > 0 &&
        y.volume >= 0,
    );
    return y;
  });
}
for (const symbol of markets) {
  const minutes = new Map(
    clean(read(symbol, "1m").rows).map((x) => [x.time, x]),
  );
  for (const tf of frames) {
    const data = read(symbol, tf);
    assert(
      data.tf === tf && data.end * 1000 === end && data.a.symbol === symbol,
    );
    const b = clean(data.rows),
      a = data.a,
      dt = step(tf);
    let continuous = 0,
      windows = 0,
      positive = 0;
    for (let i = 0; i < b.length; i++) {
      const x = b[i],
        at = x.time + dt;
      continuous = i && x.time - b[i - 1].time === dt ? continuous + 1 : 1;
      if (continuous < 96 || at < rawStart || at >= end) continue;
      windows++;
      if (!x.volume) continue;
      positive++;
      const fold = at < mid ? "first14" : "last14",
        until = at < mid ? mid : end;
      const bars = b.slice(i - 95, i + 1);
      // Neutral quote only to call the canonical candle rules. No quote-derived
      // trigger, spread, score or risk field is usable as historical evidence.
      const r = analyze(a, tf, bars, {
        bid: x.close,
        ask: x.close,
        bidQty: 1,
        askQty: 1,
        at,
        turnover: 0,
        change: 0,
      });
      for (const t of r.triggers) {
        assert(t.scanner !== "Liquidity");
        const cell = cells.get([fold, t.scanner, t.side, tf].join("/"));
        cell.signals++;
        const sign = t.side === "long" ? 1 : -1;
        // Wait one full minute, then only use a printed open. There must
        // be an unbroken 1m path until the exit, including the waiting bar.
        const enter = at + 60000,
          first = minutes.get(enter);
        if (!minutes.has(at) || !first?.volume || enter >= until) {
          cell.noTradeOrGap++;
          continue;
        }
        const px = first.open,
          dist = sign * (px - t.stop),
          qty = Math.ceil(250 / (px * a.cv) - 1e-10);
        const target = Math.round((px + sign * 2 * dist) / a.tick) * a.tick;
        const fee = costs(a, qty, px),
          risk = qty * dist * a.cv + fee + costs(a, qty, t.stop);
        if (
          sign * (target - px) <= 0 ||
          target <= 0 ||
          dist <= a.tick * 1e-8 ||
          dist / px + a.maintenance >= 0.2 ||
          risk > 10 ||
          Math.abs(px / x.close - 1) > 0.015 ||
          px * qty * a.cv > 500 + 1e-8
        ) {
          cell.bounds++;
          continue;
        }
        let finished = false;
        for (let now = enter; now < until; now += 60000) {
          const m = minutes.get(now);
          if (!m) break;
          const stop =
            m.volume > 0 && (sign > 0 ? m.low <= t.stop : m.high >= t.stop);
          const take =
            m.volume > 0 && (sign > 0 ? m.high >= target : m.low <= target);
          if (!stop && !take && now + 60000 < enter + 12 * dt) continue;
          // Use the next open after a completed trigger minute, never its high/low.
          const exit = now + 60000,
            last = minutes.get(exit);
          if (!last?.volume || exit >= until) break;
          const fill = last.open,
            fee2 = costs(a, qty, fill),
            fees = fee + (exit - enter <= 900000 ? 0 : fee2);
          const gross = sign * (fill - px) * qty * a.cv,
            net = gross - fees;
          const stress = gross - fee - fee2 - (px + fill) * qty * a.cv * 0.0005;
          const active =
            bars.slice(-13, -1).filter((c) => c.volume > 0).length >= 6;
          const small = Math.abs(x.close - bars.at(-2).close) <= r.atr * 2;
          for (const [idx, test] of [
            true,
            active,
            small,
            active && small,
            ...regimeTests(t.scanner, r.spark),
          ].entries()) {
            if (!test) continue;
            const z = cell[variants[idx]];
            z.n++;
            z.w += Number(net > 0);
            z.net += net;
            z.stress += stress;
            z.stop += Number(stop);
            z.fees += fees;
          }
          finished = true;
          break;
        }
        if (!finished) cell.noTradeOrGap++;
      }
    }
    manifest.push({
      symbol,
      tf,
      fromUTC: new Date(rawStart).toISOString(),
      toExclusiveUTC: new Date(end).toISOString(),
      expected: (end - rawStart) / dt,
      windows,
      positive,
    });
  }
}
const lines = [];
for (const c of cells.values()) {
  const { fold, scanner, side, tf, status, signals, noTradeOrGap, bounds } = c;
  assert(signals === noTradeOrGap + bounds + c.base.n);
  for (const variant of variants) {
    const z = c[variant],
      na = scanner === "Liquidity";
    lines.push({
      fold,
      scanner,
      side,
      tf,
      variant,
      status,
      signals: na ? "" : signals,
      noTradeOrGap: na ? "" : noTradeOrGap,
      bounds: na ? "" : bounds,
      n: na ? "" : z.n,
      wins: na ? "" : z.w,
      winPct: z.n ? ((100 * z.w) / z.n).toFixed(3) : "",
      netUSD: z.n ? z.net.toFixed(4) : "",
      feesUSD: z.n ? z.fees.toFixed(4) : "",
      stressNetUSD: z.n ? z.stress.toFixed(4) : "",
      stops: na ? "" : z.stop,
      cutWinners: na ? "" : c.base.w - z.w,
      stopsRemoved: na ? "" : c.base.stop - z.stop,
    });
  }
}
for (const [name, rows] of Object.entries({
  "meme-walk": lines,
  "meme-coverage": manifest,
}))
  writeFileSync(
    join(out, name + ".csv"),
    [Object.keys(rows[0]), ...rows.map((x) => Object.values(x))]
      .map((x) => x.join(","))
      .join("\n") + "\n",
  );
console.log(markets.length, manifest.length, lines.length);
