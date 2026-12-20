// Offline only. node ops/eth-stale-study.mjs private-directory [later-directory ...]
// Each input pairs controls.gz from --phase3-current with events.gz from
// eth-momentum-tape.mjs. No replacement trades or recycled margin.
import assert from "node:assert/strict";
import { createReadStream, readFileSync } from "node:fs";
import { join } from "node:path";
import { createGunzip, gunzipSync } from "node:zlib";
import { createInterface } from "node:readline";
import {
  StaleMonitor,
  staleRules,
} from "../server/src/research/ethStaleExit.ts";
import { assessRetreat } from "../server/src/research/retreatEvidence.ts";
import { priceExit } from "../server/src/paper/exitExecution.ts";
import { loadControls, sign } from "./eth-exit-controls.mjs";
import { projected } from "./eth-exit-study.mjs";
import { asOf } from "./eth-reversal-study.mjs";
import { firstAction, makeJob, advance } from "./eth-timeframe.mjs";
import { identity } from "./eth-momentum-tape.mjs";

const hour = 3600000;
export function executableMark(item, e) {
  const b = e.book,
    p = asOf(item, e.at);
  const q = priceExit(
    b,
    p.side,
    p.qtyOpen,
    e.at,
    1000,
    p.side === "long" ? e.bidUsed : e.askUsed,
  );
  if (
    q.qty !== p.qty ||
    p.qty !== p.qtyOpen ||
    !Number.isFinite(p.sl) ||
    p.sl <= 0 ||
    sign(p) * (q.price - p.sl) <= 0
  )
    return null;
  return {
    at: e.at,
    exchange: b.exchangeAt,
    received: b.receivedAt,
    net: projected(p, q.price, e.at + item.cfg.latencyMs, item.cfg),
  };
}

export async function replay(items, events, digest) {
  let start,
    end,
    prevKey,
    books = 0,
    last = 0,
    index = 0;
  const active = new Set(),
    pending = new Set(),
    used = new Map();
  for (const i of items) {
    assert(i.cell.verified && i.cell.model === "coordinated-depth-v1");
    i.until = firstAction(i);
    i.monitor = new StaleMonitor(i.p.entryAt, i.p.tf, i.cell.risk);
    i.cell.tests = {};
    i.cell.fees = i.p.fees;
    i.cell.entryDay = new Date(i.p.entryAt).toISOString().slice(0, 10);
    i.cell.entryPrice = i.p.entryPrice;
    i.cell.entryFee = i.p.fills[0].fee;
    i.cell.nativeAt = Number.isFinite(i.until) ? i.until : null;
  }
  for await (const e of events) {
    if (e.kind === "start") {
      assert(
        !start &&
          e.controls === digest &&
          e.first === items[0].p.entryAt &&
          e.through === Math.max(...items.map((i) => i.p.exitAt ?? 0)),
        "Mismatched control window",
      );
      start = e;
      continue;
    }
    assert(start && !end && Number.isSafeInteger(e.at) && e.at >= last);
    last = e.at;
    if (e.kind === "end") {
      end = e;
      continue;
    }
    if (e.kind === "book") books++;
    if (e.kind === "trade" || last > start.through) continue;
    if (e.kind === "gap") {
      for (const i of active) i.monitor.interrupt();
    } else {
      assert.equal(e.kind, "book");
      const key = e.book.exchangeAt + "/" + e.book.seq;
      if (key !== prevKey) used.clear();
      prevKey = key;
      while (items[index]?.p.entryAt <= last) active.add(items[index++]);
      for (const i of active) {
        // A native intent, stop or first TP has priority, including during latency.
        if (last >= i.until) {
          active.delete(i);
          continue;
        }
        const m = executableMark(i, e);
        if (!m) {
          i.monitor.interrupt();
          continue;
        }
        for (const rule of i.monitor.observe(m)) {
          i.cell.tests[rule] = { cue: m };
          for (const stress of [false, true])
            pending.add(makeJob(i, rule, m, stress));
        }
      }
    }
    for (const job of pending) {
      advance(job, e, used);
      if (!job.result) continue;
      job.item.cell.tests[job.key][job.stress ? "stress" : "base"] = job.result;
      pending.delete(job);
    }
  }
  assert(
    start &&
      end &&
      end.at >= start.through &&
      books > 0 &&
      end.stats.books === books,
    "Incomplete tape",
  );
  for (const j of pending)
    j.item.cell.tests[j.key][j.stress ? "stress" : "base"] = {
      error: "end of tape",
    };
  return { start, end, rows: items.map((i) => i.cell) };
}

export function score(rows, rule) {
  assert(staleRules.includes(rule));
  const pairs = [];
  let missed = 0,
    preempted = 0,
    foregone = 0,
    saved = 0,
    improved = 0,
    worse = 0,
    fees = 0,
    altFees = 0;
  let triggeredActual = 0,
    triggeredCandidate = 0,
    triggeredStress = 0;
  const closed = rows.filter((c) => c.exitAt != null);
  for (const c of closed) {
    const t = c.tests[rule];
    assert(Number.isFinite(c.actual) && c.verified);
    if (
      t &&
      [t.base, t.stress].some(
        (x) => !x || x.error || (!x.native && !Number.isFinite(x.net)),
      )
    ) {
      missed++;
      continue;
    }
    const actual = c.actual,
      candidate = t?.base.net ?? actual,
      stress = t?.stress.net ?? actual;
    const triggered = !!t && !t.base.native;
    if (t?.base.native) preempted++;
    if (triggered) {
      triggeredActual += actual;
      triggeredCandidate += candidate;
      triggeredStress += stress;
      if (candidate > actual + 1e-8) improved++;
      if (candidate < actual - 1e-8) {
        worse++;
        if (actual > 0) foregone += actual - candidate;
      }
      if (c.reason === "sl" && actual < 0 && candidate > actual + 1e-8) saved++;
    }
    fees += c.fees;
    altFees += t?.base.fees ?? c.fees;
    pairs.push({
      id: c.id,
      entryAt: c.entryAt,
      exitAt: c.exitAt,
      risk: c.risk,
      sl: c.reason === "sl",
      triggered,
      actual,
      candidate,
      stress,
    });
  }
  // Normalized historical books are sampled. Never certify tick continuity
  // or turn a profitable aggregate into an executable policy.
  const review = assessRetreat(pairs, closed.length, false);
  return {
    rule,
    open: rows.length - closed.length,
    aged: closed.filter((c) => c.exitAt - c.entryAt >= hour).length,
    ...review,
    missed,
    preempted,
    improved,
    worse,
    foregone,
    saved,
    fees,
    altFees,
    triggeredActual,
    triggeredCandidate,
    triggeredStress,
    delta: review.candidateNet - review.actualNet,
    stressDelta: review.stressNet - review.actualNet,
  };
}

export function breakdown(rows, assigned) {
  const group = (fields, empty = []) => {
    const cells = Map.groupBy(rows, (c) =>
      JSON.stringify(fields.map((k) => c[k])),
    );
    for (const a of empty)
      if (!cells.has(JSON.stringify(a))) cells.set(JSON.stringify(a), []);
    return [...cells].flatMap(([k, v]) => {
      const dims = JSON.parse(k);
      return staleRules.map((rule) => ({
        ...Object.fromEntries(fields.map((f, i) => [f, dims[i]])),
        ...score(v, rule),
      }));
    });
  };
  return {
    all: group([]),
    frames: group(["tf"]),
    direction: group(["side"]),
    byDay: group(["side", "entryDay"]),
    scanners: group(["scanner", "tf"], assigned),
    exact: group(["scanner", "tf", "side", "source", "policy"]),
  };
}
async function* readTape(file) {
  const stream = createReadStream(file),
    unzip = createGunzip();
  stream.on("error", (err) => unzip.destroy(err));
  for await (const line of createInterface({
    input: stream.pipe(unzip),
    crlfDelay: Infinity,
  }))
    yield JSON.parse(line);
}

if (import.meta.main) {
  const dirs = process.argv.slice(2),
    rows = [],
    windows = [];
  assert(dirs.length > 0);
  let assigned;
  for (const dir of dirs) {
    const bytes = readFileSync(join(dir, "controls.gz")),
      data = JSON.parse(gunzipSync(bytes));
    assert(
      data.paper_exit_intents.every((x) => x.status === "filled"),
      "Unresolved native exit",
    );
    assigned ??= data.assigned;
    assert.deepEqual(data.assigned, assigned);
    const {
      start,
      end,
      rows: part,
    } = await replay(
      loadControls(data),
      readTape(join(dir, "events.gz")),
      identity(bytes),
    );
    assert(start.first > (windows.at(-1)?.through ?? 0), "Overlapping samples");
    windows.push({ ...start, cutoff: data.cutoff, stats: end.stats });
    rows.push(...part);
  }
  assert.equal(new Set(rows.map((c) => c.id)).size, rows.length);
  console.log(
    JSON.stringify({ windows, assigned, rows, ...breakdown(rows, assigned) }),
  );
}
