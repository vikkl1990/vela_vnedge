// Offline ETH Paper study. No bot configuration, live feed, or order routes.
import assert from "node:assert/strict";
import { createReadStream, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createGunzip, gunzipSync } from "node:zlib";
import { loadControls, sign } from "./eth-exit-controls.mjs";
import { identity } from "./eth-momentum-tape.mjs";
import { priceJobs } from "./eth-timeframe-study.mjs";
import {
  candidates,
  cohort,
  firstAction,
  frames,
  makeJob,
  summarize,
} from "./eth-timeframe.mjs";

const span = (tf) => parseInt(tf, 10) * 60000;
const avg = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const entries = ["mcginley", "adx", "supertrend", "rsi", "width", "prior3m"];
const exits = [...candidates, "donchian", "atrClose"];
function wilder(n) {
  let v = 0,
    count = 0;
  return (x) => {
    if (++count <= n) v += x / n;
    else v += (x - v) / n;
    return count >= n ? v : null;
  };
}
function indicators() {
  const tr14 = wilder(14),
    tr10 = wilder(10),
    up = wilder(14),
    down = wilder(14),
    dx = wilder(14),
    gain = wilder(14),
    loss = wilder(14),
    window = [],
    widths = [];
  let prev,
    baseline,
    upper,
    lower,
    bull = true;
  return (bar) => {
    const { high: h, low: l, close: c } = bar,
      p = prev?.close ?? c;
    baseline = prev
      ? baseline + (c - baseline) / (14 * (c / baseline) ** 4)
      : c;
    const range = Math.max(h - l, Math.abs(h - p), Math.abs(l - p)),
      atr = tr14(range),
      fast = tr10(range);
    let adx = null,
      rsi = null;
    if (prev) {
      const a = h - prev.high,
        b = prev.low - l,
        plus = up(a > b && a > 0 ? a : 0),
        minus = down(b > a && b > 0 ? b : 0);
      const g = gain(Math.max(c - p, 0)),
        d = loss(Math.max(p - c, 0));
      if (plus != null) {
        adx = dx(
          plus + minus ? (100 * Math.abs(plus - minus)) / (plus + minus) : 0,
        );
        rsi = g + d ? (100 * g) / (g + d) : 50;
      }
    }
    if (fast != null) {
      const u = (h + l) / 2 + 3 * fast,
        v = (h + l) / 2 - 3 * fast;
      upper = upper == null || p > upper ? u : Math.min(u, upper);
      lower = lower == null || p < lower ? v : Math.max(v, lower);
      bull = bull ? c >= lower : c > upper;
    }
    const high = Math.max(...window.map((x) => x.high)),
      low = Math.min(...window.map((x) => x.low));
    window.push(bar);
    if (window.length > 20) window.shift();
    prev = bar;
    if (window.length < 20) return null;
    const m = avg(window.map((x) => x.close)),
      width = (4 * Math.sqrt(avg(window.map((x) => (x.close - m) ** 2)))) / m;
    const expanding = width > avg(widths);
    widths.push(width);
    if (widths.length <= 20) return null;
    widths.shift();
    return { price: c, atr, high, low, baseline, adx, bull, rsi, expanding };
  };
}
// Each frame must independently warm up after a gap. Late corrections
// cannot rewrite a previously available bar or supply a future signal.
export function observed(events) {
  const byFrame = new Map(frames.map((tf) => [tf, new Map()]));
  const states = new Map();
  let last = 0;
  for (const e of events) {
    const { tf, bar, historical, receivedAt } = e.payload;
    assert(
      e.symbol === "ETHUSD" &&
        e.payload.symbol === "ETHUSD" &&
        e.kind === "candle_closed" &&
        e.source === "execution-candles",
    );
    assert(
      Number.isSafeInteger(e.receivedAt) && e.receivedAt >= last,
      "Receipt order",
    );
    last = e.receivedAt;
    if (historical !== false || !byFrame.has(tf)) continue;
    const size = span(tf),
      close = bar.time + size,
      old = states.get(tf);
    assert(
      Number.isSafeInteger(bar.time) &&
        bar.time % size === 0 &&
        receivedAt === last,
    );
    assert(
      [bar.open, bar.close, bar.low, bar.high].every(
        (x) => Number.isFinite(x) && x > 0 && x >= bar.low && x <= bar.high,
      ),
    );
    if (old && close <= old.close) continue;
    if (last < close || last >= close + size) continue;
    const step = old?.close === bar.time ? old.step : indicators();
    states.set(tf, { close, step });
    const features = step(bar);
    if (features) byFrame.get(tf).set(close, { ...features, close, at: last });
  }
  return byFrame;
}
export function entryTests(row, bar) {
  const out = { prior3m: row.prior["3m"] !== "opposed" };
  if (!bar || bar.close !== row.close || bar.at > row.signalAt) return out;
  const dir = row.side === "long" ? 1 : -1;
  return {
    ...out,
    mcginley: dir * (bar.price - bar.baseline) > 0,
    adx: bar.adx >= 25,
    supertrend: bar.bull === (dir === 1),
    rsi: dir * (bar.rsi - 50) > 0,
    width: bar.expanding,
  };
}
export function closeCues(item, bars) {
  const { p, cell } = item,
    first = bars.get(cell.close),
    until = firstAction(item),
    size = span(p.tf);
  const out = {},
    dir = sign(p);
  if (!first || first.at > cell.signalAt) return out;
  // Alternative close instructions only. Keep the initial stop and all
  // existing fills or exit intents with priority, including during latency.
  const stop = p.entryPrice - dir * 1.5 * first.atr;
  for (let t = cell.close + size; t < until; t += size) {
    const b = bars.get(t);
    if (!b || b.at >= until) break;
    if (t <= p.entryAt) continue;
    if (dir * (stop - p.slOriginal) > 0 && dir * (b.price - stop) <= 0)
      out.atrClose ??= { at: b.at, clocks: true };
    if (dir * (b.price - (dir > 0 ? b.low : b.high)) < 0)
      out.donchian ??= { at: b.at, clocks: true };
    if (out.atrClose && out.donchian) break;
  }
  return out;
}
export function admission(rows, key) {
  const removed = rows.filter((r) => r.filters[key] === false),
    buckets = new Map();
  for (const r of removed) {
    const t = Math.floor(r.signalAt / 300000);
    buckets.set(t, (buckets.get(t) ?? 0) - r.actual);
  }
  const delta = removed.reduce((s, r) => s - r.actual, 0);
  return {
    key,
    available: rows.filter((r) => r.filters[key] != null).length,
    skipped: removed.length,
    winnersMissed: removed.filter((r) => r.actual > 0).length,
    stopsSkipped: removed.filter((r) => r.reason === "sl").length,
    delta,
    withoutBest: delta - Math.max(0, ...buckets.values()),
    clusters: buckets.size,
  };
}
export function fit(train) {
  assert(
    train.every((r) => r.group === "train"),
    "Training rows only",
  );
  let entry = "native",
    exit = "native",
    inScore = 0,
    outScore = 0;
  for (const k of entries) {
    const a = admission(train, k);
    if (
      a.available !== train.length ||
      a.skipped < 10 ||
      a.clusters < 3 ||
      train.length - a.skipped < 10
    )
      continue;
    if (a.withoutBest > inScore + 1e-8) {
      entry = k;
      inScore = a.withoutBest;
    }
  }
  for (const k of exits) {
    const a = summarize(train, k),
      score = Math.min(a.withoutBest, a.stressWithoutBest);
    if (
      a.changed < 10 ||
      a.clusters < 3 ||
      a.errors ||
      a.clockPairs !== a.changed
    )
      continue;
    if (score > outScore + 1e-8) {
      exit = k;
      outScore = score;
    }
  }
  return { entry, exit };
}
const keyOf = (r) => [r.scanner, r.tf, r.source, r.policy].join("/");
function queue(jobs, item, k, cue) {
  if (!cue) return;
  item.cell.tests[k] = { cue };
  for (const stress of [false, true]) jobs.push(makeJob(item, k, cue, stress));
}
function maker(rows) {
  const pairs = rows
    .map((r) => r.cost)
    .filter((c) => c?.base?.out?.inside && c?.stress?.out?.inside);
  return {
    pairs: pairs.length,
    base: pairs.reduce((s, c) => s + c.base.out.saving, 0),
    stress: pairs.reduce((s, c) => s + c.stress.out.saving, 0),
  };
}
export async function study(dir) {
  const read = (f) => readFileSync(join(dir, f)),
    bytes = read("controls.gz"),
    raw = JSON.parse(gunzipSync(bytes)),
    hash = identity(bytes),
    train = JSON.parse(read("train.json")),
    check = JSON.parse(read("check.json")),
    m = JSON.parse(read("momentum.json")),
    costs = new Map(m.cells.map((c) => [c.id, c]));
  assert.equal(train.hash, hash);
  assert.equal(check.hash, hash);
  assert.deepEqual(train.plan, check.plan);
  const { cut, boundary } = train.plan;
  const bars = observed(
    gunzipSync(read("bars.gz"))
      .toString()
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l)),
  );
  const price = (jobs) =>
    priceJobs(
      jobs,
      createReadStream(join(dir, "events.gz")).pipe(createGunzip()),
      hash,
    );
  const input = [
      ...train.rows,
      ...check.rows.filter((r) => r.group === "test"),
    ],
    byId = new Map(input.map((c) => [c.id, c]));
  const jobs = [],
    items = [];
  for (const item of loadControls(raw)) {
    const r = byId.get(item.p.id),
      group = cohort(item.cell, cut, boundary);
    if (!["train", "test"].includes(group)) {
      assert(!r);
      continue;
    }
    assert(
      r &&
        r.group === group &&
        r.verified &&
        r.actual === item.cell.actual &&
        keyOf(r) === keyOf(item.cell),
    );
    const cost = costs.get(r.id);
    assert(cost && keyOf(r) === keyOf(cost) && cost.entryAt === r.entryAt);
    item.cell = r;
    items.push(item);
    r.cost = cost.cost;
    const frame = bars.get(r.tf);
    r.filters = entryTests(r, frame.get(r.close));
    for (const [k, cue] of Object.entries(closeCues(item, frame)))
      queue(jobs, item, k, cue);
  }
  assert(items.length === input.length);
  await price(jobs);
  const groups = Map.groupBy(input, keyOf),
    locked = new Map();
  for (const [key, rows] of groups)
    locked.set(key, fit(rows.filter((c) => c.group === "train")));
  const combined = [];
  for (const item of items) {
    const r = item.cell;
    if (r.group !== "test") continue;
    const policy = locked.get(keyOf(r));
    r.filters.locked = r.filters[policy.entry] ?? true;
    // Re-price the selected exits together because policies share the book.
    queue(combined, item, "locked", r.tests[policy.exit]?.cue);
  }
  await price(combined);
  const test = check.rows.filter((c) => c.group === "test");
  const report = (rows) => ({
    count: rows.length,
    actual: rows.reduce((s, r) => s + r.actual, 0),
    stops: rows.filter((r) => r.reason === "sl").length,
    entries: [...entries, "locked"].map((k) => admission(rows, k)),
    maker: maker(rows),
    exits: [...exits, "locked", "global", "adaptive"].map((k) =>
      summarize(rows, k),
    ),
  });
  const cells = [];
  for (const [scanner, tf] of raw.assigned) {
    const match = [...groups].filter(
      ([, r]) => r[0].scanner === scanner && r[0].tf === tf,
    );
    if (!match.length)
      cells.push({
        scanner,
        tf,
        train: 0,
        days: 0,
        entry: "native",
        exit: "native",
        ...report([]),
      });
    for (const [key, rows] of match) {
      const { source, policy } = rows[0];
      cells.push({
        scanner,
        tf,
        source,
        policy,
        train: rows.filter((r) => r.group === "train").length,
        days: new Set(rows.map((r) => Math.floor(r.entryAt / 86400000))).size,
        ...locked.get(key),
        ...report(rows.filter((r) => r.group === "test")),
      });
    }
  }
  assert(cells.reduce((s, c) => s + c.count, 0) === test.length);
  return {
    promotionEligible: false,
    mode: "Fixed recorded entries. Each alternative is evaluated separately.",
    hash,
    cut,
    boundary,
    through: raw.cutoff,
    train: train.rows.length,
    crossing: check.rows.length - test.length,
    all: report(test),
    byFrame: frames.map((tf) => ({
      tf,
      ...report(test.filter((r) => r.tf === tf)),
    })),
    cells,
  };
}

export function exportRows(cells) {
  return cells.flatMap((c) =>
    c.exits.map((x) => {
      const e = c.entries.find((y) => y.key === "locked");
      return {
        scanner: c.scanner,
        frame: c.tf,
        source: c.source,
        policy: c.policy,
        days: c.days,
        train: c.train,
        holdout: c.count,
        actualNet: c.actual,
        stops: c.stops,
        entryChoice: c.entry,
        entrySkipped: e.skipped,
        winnersSkipped: e.winnersMissed,
        entryOnlyDelta: e.delta,
        makerPairs: c.maker.pairs,
        makerSaving: c.maker.base,
        makerStressSaving: c.maker.stress,
        exitChoice: c.exit,
        exitTest: x.key,
        paired: x.paired,
        unpriced: x.errors,
        changed: x.changed,
        pairedActual: x.actual,
        exitOnlyNet: x.value,
        exitOnlyDelta: x.delta,
        stressDelta: x.stressDelta,
        stopsReplaced: x.slAvoided,
        stopsToWin: x.slToWin,
        winnersCut: x.winnersCut,
        winnersLost: x.winnersLost,
        status: "HOLD",
      };
    }),
  );
}
if (import.meta.main) {
  const dir = process.argv[2],
    out = await study(dir),
    rows = exportRows(out.cells);
  const fmt = (x) =>
    typeof x === "number"
      ? Number(x.toFixed(6))
      : x == null
        ? ""
        : '"' + String(x).replaceAll('"', '""') + '"';
  const csv = (a) =>
    [
      Object.keys(a[0]).join(","),
      ...a.map((row) => Object.values(row).map(fmt).join(",")),
    ].join("\n") + "\n";
  writeFileSync(join(dir, "calibration.csv"), csv(rows), { mode: 0o600 });
  writeFileSync(
    join(dir, "locked.csv"),
    csv(rows.filter((r) => r.exitTest === "locked")),
    { mode: 0o600 },
  );
  console.log(JSON.stringify(out));
}
