import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { analyze, step } from "./scanners.ts";
import { signals, type Sample } from "./forward/rules.ts";
import { start, advance, report } from "./forward/simulation.ts";
import { ForwardObserver } from "./forward/observer.ts";
import {
  frames,
  type Frame,
  type Bar,
  type ForwardView,
} from "../shared/meme.ts";

const T = 1800000000000,
  M = 60000;
const asset = {
  id: 1,
  symbol: "DOGEUSD",
  tick: 0.01,
  cv: 1,
  fee: 0.0005,
  maintenance: 0.02,
  maxLev: 50,
  active: true,
};
function sample(
  end: number,
  tf: Frame = "1m",
  last: Partial<Bar> = {},
): Sample {
  const bars = Array.from({ length: 96 }, (_, i) => ({
    time: end - (96 - i) * step(tf),
    open: 100,
    high: 100.2,
    low: 99.8,
    close: 100,
    volume: 1000,
  }));
  Object.assign(bars.at(-1)!, last);
  const reading = analyze(asset, tf, bars, {
    bid: 99.99,
    ask: 100.01,
    bidQty: 500,
    askQty: 500,
    turnover: 1e6,
    change: 0,
    at: end,
  });
  return { bars, reading, asset };
}
const breakout = (tf: Frame = "15m", up = true) =>
  sample(T, tf, up ? { close: 101, high: 101.2 } : { close: 99, low: 98.8 });
const band = (tf: Frame = "1m", long = true, volume = 1500) =>
  sample(
    T,
    tf,
    long
      ? { open: 99.7, low: 99, close: 100.05, volume }
      : { open: 100.3, high: 101, close: 99.95, volume },
  );
function run() {
  const state = start(T - 2 * M, T - M),
    events: { kind: string; detail: any }[] = [];
  function feed(end: number, ...items: Sample[]) {
    advance(state, end, items, items.length, (_, kind, detail) =>
      events.push({ kind, detail }),
    );
  }
  return { state, feed, events };
}
test("Momentum reverses a real trigger on a later failed close in both directions on slow frames only", () => {
  for (const tf of frames)
    for (const up of [true, false]) {
      const b = breakout(tf, up),
        old = structuredClone(b);
      const initial = signals([b], [], T);
      assert.deepEqual(b, old);
      assert.equal(initial.momentum.length, 0);
      if (step(tf) < 15 * M) {
        assert.equal(initial.next.length, 0);
        continue;
      }
      const end = T + step(tf),
        f = sample(end, tf);
      f.bars[94] = { ...b.bars[95] };
      const { momentum, next } = signals([f], initial.next, end);
      assert.equal(next.length, 0);
      assert.equal(momentum.length, 1);
      assert.equal(momentum[0].sign, up ? -1 : 1);
      assert.equal(momentum[0].origin, T);
      assert.ok(Math.abs(momentum[0].stop - (up ? 101.21 : 98.79)) < 1e-9);
    }
});
test("A retest cancels the reversal, a gap invalidates it, and only three subsequent closes count", () => {
  const watch = signals([breakout()], [], T).next,
    dt = 15 * M;
  const retest = sample(T + dt, "15m", {
    open: 100.2,
    low: 100.2,
    close: 100.25,
    high: 100.3,
  });
  retest.reading.triggers = [];
  assert.equal(signals([retest], watch, T + dt).next.length, 0);
  assert.equal(
    signals([sample(T + 2 * dt, "15m")], watch, T + 2 * dt).momentum.length,
    0,
  );
  let waiting = watch;
  for (let i = 1; i <= 3; i++) {
    const end = T + i * dt;
    if (i === 3)
      assert.equal(
        signals([sample(end, "15m")], waiting, end).momentum.length,
        1,
      );
    waiting = signals([sample(end, "15m", { volume: 0 })], waiting, end).next;
  }
  assert.equal(waiting.length, 0);
});
test("Band needs prior volume, 1.5x actual volume, a band recross and adequate room at the delayed entry", () => {
  for (const tf of frames)
    for (const long of [true, false]) {
      const s = band(tf, long);
      assert.equal(signals([s], [], T).band[0].sign, long ? 1 : -1);
      assert.equal(signals([band(tf, long, 1499)], [], T).band.length, 0);
      const outside = structuredClone(s);
      outside.reading[long ? "lower" : "upper"] = s.reading.price;
      assert.equal(signals([outside], [], T).band.length, 0);
      for (const b of s.bars.slice(-21, -1)) b.volume = 0;
      assert.equal(signals([s], [], T).band.length, 0);
    }
  const { state, feed, events } = run();
  const tight = band();
  tight.bars.at(-1)!.low = 99.6;
  tight.reading.triggers.find((t) => t.scanner === "Band reclaim")!.stop =
    99.59;
  feed(T, tight);
  feed(T + M, sample(T + M));
  feed(T + 2 * M, sample(T + 2 * M));
  assert.equal(events.at(-1)?.detail.reason, "stop inside cost budget");
  assert.equal(report(state).rows[1].rejected, 1);
});
test("Momentum uses 3R, 24 bars, delayed printed exits, and pays both fees after 15 minutes", () => {
  const { feed, events, state } = run();
  const t = T + 15 * M,
    f = sample(t, "15m");
  f.bars[94] = breakout().bars[95];
  feed(T, breakout());
  feed(t, f);
  feed(t + M, sample(t + M));
  assert.equal(state.portfolios[0].positions.length, 0);
  feed(t + 2 * M, sample(t + 2 * M));
  const x = state.portfolios[0].positions[0];
  assert.equal(x.time, t + M);
  assert.equal(x.due, t + 361 * M);
  assert.ok(Math.abs(x.target - (x.entry - 3 * (x.stop - x.entry))) < 1e-9);
  for (let i = 3; i <= 362; i++) feed(t + i * M, sample(t + i * M));
  assert.equal(x.exit?.reason, "time");
  feed(t + 363 * M, sample(t + 363 * M, "1m", { volume: 0 }));
  assert.equal(state.portfolios[0].closed, 0);
  feed(t + 364 * M, sample(t + 364 * M));
  const last = events.at(-1)!.detail;
  assert.equal(last.closedAt, t + 363 * M);
  assert.ok(last.exitFee > 0 && last.net < 0);
  assert.equal(report(state).rows[0].pf, 0);
});
test("Band trails only after a 1R minute close, never loosens, and uses the next delayed open", () => {
  const { feed, events, state } = run();
  feed(T, band());
  feed(T + M, sample(T + M));
  feed(T + 2 * M, sample(T + 2 * M, "1m", { high: 101.5 }));
  const x = state.portfolios[1].positions[0];
  assert.equal(x.time, T + M);
  assert.equal(x.due, T + 13 * M);
  assert.equal(x.guard, x.stop);
  assert.ok(Math.abs(x.target - (x.entry + 2 * (x.entry - x.stop))) < 1e-9);
  feed(T + 3 * M, sample(T + 3 * M, "1m", { close: 101.5, high: 101.6 }));
  assert.ok(x.guard > x.entry && !x.exit);
  const g = x.guard;
  feed(
    T + 4 * M,
    sample(T + 4 * M, "1m", {
      low: 101.2,
      high: 101.5,
      open: 101.3,
      close: 101.3,
    }),
  );
  assert.equal(x.guard, g);
  feed(T + 5 * M, sample(T + 5 * M));
  assert.equal(state.portfolios[1].positions[0].exit?.reason, "trail");
  feed(T + 6 * M, sample(T + 6 * M));
  assert.equal(state.portfolios[1].closed, 0);
  feed(T + 7 * M, sample(T + 7 * M, "1m", { open: 101, high: 101.2 }));
  const close = events.at(-1)!.detail;
  assert.equal(close.closedAt, T + 6 * M);
  assert.equal(close.price, 100.97);
  assert.equal(close.exitFee, 0);
  assert.ok(close.net > 0);
  assert.equal(report(state).rows[1].pf, null);
  assert.equal(report(state).rows[1].wins, 1);
});
test("Stop wins an ambiguous minute, duplicate polling is idempotent and a missing entry never fills later", () => {
  const { feed, state } = run();
  feed(T, band(), band("3m"));
  feed(T, band());
  feed(T + M, sample(T + M));
  feed(T + 2 * M, sample(T + 2 * M, "1m", { high: 104, low: 98 }));
  const p = state.portfolios[1];
  assert.equal(p.setups, 2);
  assert.equal(p.rejected, 1);
  assert.equal(p.positions.length, 1);
  assert.equal(p.positions[0].exit?.reason, "stop");
  const gap = run();
  gap.feed(T, band());
  gap.feed(T + 2 * M);
  gap.feed(T + 3 * M, sample(T + 3 * M));
  assert.equal(gap.state.portfolios[1].rejected, 1);
  assert.equal(gap.state.portfolios[1].positions.length, 0);
});

test("Portfolio caps, same symbol across rules and incomplete paths stay isolated", () => {
  const { state, feed } = run();
  const markets = Array.from({ length: 12 }, (_, i) => ({
    ...asset,
    symbol: "TOKEN" + i + "USD",
    id: i + 1,
  }));
  const input = (s: Sample) =>
    markets.map((a) => ({
      ...s,
      asset: a,
      reading: { ...s.reading, symbol: a.symbol },
    }));
  feed(T, ...input(band()));
  state.portfolios[0].pending.push({ ...state.portfolios[1].pending[0] });
  state.portfolios[0].setups++;
  feed(T + M, ...input(sample(T + M)));
  feed(T + 2 * M, ...input(sample(T + 2 * M)));
  const [momentum, reclaim] = state.portfolios;
  assert.equal(momentum.positions.length, 1);
  assert.equal(reclaim.positions.length, 10);
  assert.equal(reclaim.rejected, 2);
  assert.equal(
    momentum.positions[0].asset.symbol,
    reclaim.positions[0].asset.symbol,
  );
  feed(T + 3 * M);
  feed(T + 4 * M, ...input(sample(T + 4 * M)));
  assert.equal(momentum.positions[0].through, T + 4 * M);
  feed(T + 110 * M);
  assert.equal(reclaim.incomplete, 10);
  assert.equal(reclaim.closed, 0);
  assert.equal(momentum.incomplete, 1);
});

test("Daily Sharpe requires seven full IST returns and includes idle days", () => {
  const midnight = Date.parse("2026-12-01T00:00:00+05:30");
  const state = start(1, midnight - M);
  const row = sample(midnight);
  for (let i = 0; i <= 7 * 1440; i++) {
    const at = midnight + i * M;
    if (i === 1440) state.portfolios[0].gains = 10;
    row.reading.at = at;
    advance(state, at, [row], 1, () => {});
    if (i === 7 * 1440 - 1) assert.equal(report(state).rows[0].sharpe, null);
  }
  const [m, b] = report(state).rows;
  assert.equal(m.days, 7);
  assert.ok(Math.abs(m.sharpe! - 1 / Math.sqrt(7)) < 1e-9);
  assert.equal(b.sharpe, null);
  const at = midnight + 8 * 1440 * M;
  row.reading.at = at;
  advance(state, at, [row], 1, () => {});
  assert.equal(report(state).rows[0].days, 7);
});

test("Read-only snapshots survive restart, never backfill pre-start triggers, and isolate purse sessions", (t) => {
  const root = mkdtempSync(join(tmpdir(), "meme-forward-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [dir, data, out] = ["view", "private", "results"].map((s) => {
    const sub = join(root, s);
    mkdirSync(sub);
    return sub;
  });
  const read = (): ForwardView =>
    JSON.parse(readFileSync(join(out, "forward.json"), "utf8"));
  let account = T - 10 * M;
  function view(s: Sample, now: number, lag = 2000) {
    const { asset: a, bars, reading: r } = s;
    writeFileSync(
      join(dir, a.symbol + "-" + r.tf + ".json"),
      JSON.stringify({
        at: r.at + lag,
        symbol: a.symbol,
        tf: r.tf,
        bars,
        asset: a,
      }),
    );
    writeFileSync(
      join(dir, "view.json"),
      JSON.stringify({
        mode: "paper",
        version: 1,
        desk: "meme",
        start: account,
        at: now,
        productsAt: now,
        symbols: [a.symbol],
        rows: [r],
        cash: 849.3,
        paused: true,
        positions: [{ symbol: a.symbol }],
        fills: [],
        signals: [],
        pending: 0,
      }),
    );
  }
  let worker = new ForwardObserver(data);
  view(sample(T - M), T - M + 31000);
  worker.poll(dir, out, T - M + 31000);
  assert.deepEqual(readdirSync(out), []);
  const short = band();
  short.bars = short.bars.slice(-50);
  view(short, T + 32000);
  const snapshot = () =>
    readdirSync(dir)
      .sort()
      .map((k) => [k, readFileSync(join(dir, k), "utf8")]);
  const original = snapshot();
  worker.poll(dir, out, T + 32000);
  worker.close();
  worker = new ForwardObserver(data);
  worker.poll(dir, out, T + 33000);
  assert.deepEqual(snapshot(), original);
  assert.equal(read().rows[1].pending, 1);
  assert.throws(() => worker.poll(dir, out, T + 47000), /Stale/);
  for (let i = 1; i <= 2; i++) {
    const at = T + i * M + 32000;
    const minute = sample(T + i * M);
    minute.bars = minute.bars.slice(-95);
    view(minute, at);
    worker.poll(dir, out, at);
  }
  assert.equal(read().rows[1].open, 1);
  view(sample(T + 3 * M), T + 3 * M + 34000, 32000);
  worker.poll(dir, out, T + 3 * M + 34000);
  assert.equal(read().scanned, 0);
  account = T + 3 * M + 35000;
  view(sample(T + 3 * M), account);
  worker.poll(dir, out, account);
  view(sample(T + 4 * M), T + 4 * M + 31000);
  worker.poll(dir, out, T + 4 * M + 31000);
  assert.equal(read().account, account);
  assert.equal(read().rows[1].setups, 0);
  assert.equal(read().scanned, 1);
  for (const i of [5, 6, 7, 8]) {
    const at = T + i * M,
      invalid = sample(at);
    if (i === 5) invalid.bars = invalid.bars.slice(-49);
    if (i === 6) invalid.bars.splice(25, 1);
    if (i === 7) invalid.bars.at(-1)!.time = at;
    if (i === 8)
      invalid.bars.unshift({ ...invalid.bars[0], time: at - 97 * M });
    view(invalid, at + 31000);
    worker.poll(dir, out, at + 31000);
    assert.equal(read().scanned, 0);
  }
  worker.close();
  const db = new DatabaseSync(join(data, "forward.db"), { readOnly: true });
  assert.equal(db.prepare("select count(*) as n from sessions").get()?.n, 2);
  assert.equal(
    db.prepare("select sum(shortWindows) as n from coverage").get()?.n,
    3,
  );
  assert.deepEqual(
    db
      .prepare("select kind from events order by rowid")
      .all()
      .map((x) => x.kind),
    ["setup", "setup", "entry", "entry"],
  );
  db.close();
});

test("Filtered tests use the confirmation spread, charge both fees and leave both reference rules alone", () => {
  const { state, feed, events } = run();
  const b = band();
  b.reading.spread = 40;
  feed(T, b, breakout());
  feed(T + 2 * M, sample(T + 2 * M));
  assert.equal(state.portfolios[1].positions.length, 1);
  assert.equal(state.portfolios[3].filtered, 1);
  assert.equal(state.portfolios[3].positions.length, 0);
  const f = sample(T + 15 * M, "15m");
  f.reading.atr = 0.15;
  f.reading.spread = 4;
  feed(T + 15 * M, f);
  const [m, , mf] = report(state).rows;
  assert.equal(m.pending, 1);
  assert.equal(m.filtered, 0);
  assert.equal(mf.rejected, 1);
  assert.equal(mf.filtered, 1);
  assert.equal(events.at(-1)?.detail.reason, "spread and fees above ATR");
});
test("Filtered variants require six preceding traded candles and a valid spread", () => {
  for (const [n, spread, pass] of [
    [5, 4, false],
    [6, 4, true],
    [6, NaN, false],
    [6, 0, false],
  ] as const) {
    const { state, feed } = run();
    const b = band();
    for (const [i, v] of b.bars.slice(-13, -1).entries())
      if (i >= n) v.volume = 0;
    b.reading.spread = spread;
    feed(T, b);
    const rows = report(state).rows;
    assert.equal(rows[1].pending, 1);
    assert.equal(rows[3].pending, Number(pass));
    assert.equal(rows[3].filtered, Number(!pass));
  }
});
