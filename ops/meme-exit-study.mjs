// Offline only. Both paths use the production PaperBook with an in-memory ledger.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PaperBook, sweep, executable, costs } from "../meme/book.ts";
import { frames } from "../shared/meme.ts";

function netAtBook(p, d) {
  const side = p.side === "long" ? 1 : -1;
  const unwind = sweep(side === 1 ? d.bids : d.asks, p.qty);
  if (!unwind) return null;
  const fee =
    d.received - p.time <= 900000 ? 0 : costs(p.asset, p.qty, unwind.price);
  return side * (unwind.price - p.entry) * p.asset.cv * p.qty - p.fee - fee;
}

export function compare(s, f, x, path) {
  if (!path?.length) return { status: "missing" };
  if (x.reason === "Manual") return { status: "manual" };
  const a = f.position.asset,
    base = new PaperBook(":memory:", s.reading.at - 1),
    trial = new PaperBook(":memory:", s.reading.at - 1);
  try {
    for (const book of [base, trial]) {
      book.signal(a, s.reading, s.trigger, s.at);
      book.depth(f.depth, f.time, a);
      const p = book.s.positions[0];
      if (
        !p ||
        p.id !== f.id ||
        p.entry !== f.price ||
        p.qty !== f.qty ||
        p.fee !== f.fee ||
        p.stop !== f.position.stop ||
        p.target !== f.position.target
      )
        return { status: "entry mismatch" };
    }
    const risk = Math.abs(f.price - f.position.stop) * f.qty * a.cv;
    let maxGapMs = 0,
      prior = f.time,
      peak = -Infinity,
      trigger = null;
    for (const d of path) {
      maxGapMs = Math.max(maxGapMs, d.received - prior);
      if (
        !executable(d, f.symbol, 0, d.received) ||
        d.exchange <= f.exchange ||
        d.requested < prior ||
        d.received <= prior ||
        d.received > x.time
      )
        return { status: "invalid sample" };
      prior = d.received;
      base.depth(d, d.received, a);
      if (trial.s.closed) continue;
      trial.depth(d, d.received, a);
      const p = trial.s.positions[0];
      if (!p || p.intent) continue;
      const mark = netAtBook(p, d);
      if (mark === null) continue;
      peak = Math.max(peak, mark / risk);
      if (peak >= 0.2 && mark <= risk * 0.1) {
        trigger = d.received;
        // Manual intent only in the temporary replay. The normal latency,
        // exchange clock, size and fee rules apply on the following books.
        trial.control("close", p.id, trigger);
      }
    }
    const actual = base.snapshot().fills.find((z) => z.net !== null),
      candidate = trial.snapshot().fills.find((z) => z.net !== null);
    if (
      !actual ||
      prior !== x.time ||
      x.position.intent?.time !== baseExitTime(base) ||
      [
        "id",
        "reason",
        "time",
        "qty",
        "exchange",
        "price",
        "fee",
        "waived",
        "ready",
        "net",
      ].some((k) => actual[k] !== x[k])
    )
      return { status: "exit mismatch" };
    if (maxGapMs > 6000) return { status: "depth gap", maxGapMs };
    if (!candidate) return { status: "unfilled" };
    return {
      status: "matched",
      maxGapMs,
      trigger,
      exitMs: candidate.time,
      price: candidate.price,
      fee: candidate.fee,
      net: candidate.net,
    };
  } finally {
    base.db.close();
    trial.db.close();
  }
}
function baseExitTime(book) {
  const row = book.db
    .prepare("SELECT depth FROM receipts ORDER BY rowid DESC LIMIT 1")
    .get();
  return JSON.parse(row.depth).position.intent?.time;
}

function main([file, observations, dir, since]) {
  const { signals, fills } = JSON.parse(readFileSync(file)),
    paths = JSON.parse(readFileSync(observations));
  const lookup = new Map(signals.map((s) => [s.id, s])),
    closed = new Map(fills.filter((f) => f.net != null).map((f) => [f.id, f]));
  const rows = [];
  for (const f of fills) {
    if (f.net != null || f.time < Number(since) || !closed.has(f.id)) continue;
    const x = closed.get(f.id),
      result = compare(lookup.get(f.id), f, x, paths[f.id]);
    rows.push({
      id: f.id,
      scanner: f.scanner,
      side: f.side,
      tf: f.tf,
      actual: x.net,
      reason: x.reason,
      ...result,
    });
  }
  const cells = [];
  for (const scanner of ["Momentum", "EMA 9/21", "Band reclaim", "Liquidity"])
    for (const side of ["short", "long"])
      for (const tf of frames) {
        const group = rows.filter(
          (z) => z.scanner === scanner && z.side === side && z.tf === tf,
        );
        const r = group.filter((z) => z.status === "matched");
        const sum = (k) =>
          r.length ? r.reduce((s, z) => s + z[k], 0).toFixed(6) : "";
        const win = (k) =>
          r.length
            ? ((100 * r.filter((z) => z[k] > 0).length) / r.length).toFixed(2)
            : "";
        cells.push({
          scanner,
          side,
          tf,
          closed: group.length,
          matched: r.length,
          triggered: r.filter((z) => z.trigger).length,
          actualWinPct: win("actual"),
          candidateWinPct: win("net"),
          actualNet: sum("actual"),
          candidateNet: sum("net"),
          stopsTurnedPositive: r.filter(
            (z) => z.reason === "Stop" && z.actual <= 0 && z.net > 0,
          ).length,
          winnersReduced: r.filter((z) => z.actual > 0 && z.net < z.actual)
            .length,
          winnersLost: r.filter((z) => z.actual > 0 && z.net <= 0).length,
        });
      }
  const cols = Object.keys(cells[0]);
  writeFileSync(
    join(dir, "meme-exit-study.csv"),
    [cols, ...cells.map((c) => cols.map((k) => c[k]))]
      .map((x) => x.join(","))
      .join("\n") + "\n",
  );
  writeFileSync(
    join(dir, "meme-exit-study.json"),
    JSON.stringify(rows, null, 2) + "\n",
  );
  console.log(
    "Exit observations",
    Object.fromEntries(
      [...Map.groupBy(rows, (x) => x.status)].map(([s, r]) => [s, r.length]),
    ),
    "triggered",
    rows.filter((x) => x.trigger).length,
  );
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  main(process.argv.slice(2));
