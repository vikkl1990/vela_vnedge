// Read-only paired study. The only control is a reconciled ETH Paper fill.
// The scanner book keeps its original ordering, limits and native exits.
// No synthetic replacement trades or extra margin from declined entries.
import assert from "node:assert/strict";
import { createReadStream, readFileSync } from "node:fs";
import { createGunzip, gunzipSync } from "node:zlib";
import { createInterface } from "node:readline";
import { join } from "node:path";
import {
  AGENT_VERSION,
  comparisons,
  flowAtDecision,
  voteFor,
  frameAt,
  evaluate,
  confirmed,
  insideStop,
} from "../server/src/research/ethAgentPolicy.ts";
import { IntrabarFlow } from "../server/src/orderflow/intrabar.ts";
import { assessRetreat } from "../server/src/research/retreatEvidence.ts";
import { loadControls, fresh, applyFunding } from "./eth-exit-controls.mjs";
import {
  entryPattern,
  exitAfterCosts,
} from "../server/src/research/ethAgentTuning.ts";
import { identity } from "./eth-momentum-tape.mjs";
import { firstAction, makeJob, advance } from "./eth-timeframe.mjs";

import {
  compareHistory,
  features,
  memoryFormat,
  loadMemory,
} from "../server/src/research/ethIndicatorHistory.ts";
import { IndicatorTape } from "../server/src/research/ethIndicators.ts";
const arms = comparisons;
function skippedBy(arm, entry) {
  if (!entry) return false;
  const view = entry.indicators;
  switch (arm) {
    case "history":
      return entry.weakHistory;
    case "indicators":
      return view?.setup === "wait";
    case "continuation":
    case "reversal":
      return !!view && view.setup !== arm;
    case "entry":
      return entry.chief.opposed || entry.sniper;
    case "exit":
      return false;
    case "chief":
      return entry.chief.opposed;
    case "sniper":
      return entry.sniper;
    case "whale":
    case "rug":
      return entry.context?.[arm];
    case "shill":
      return entry.context?.whale && entry.context.shill;
    case "combined":
      return entry.wait;
  }
}
export function score(cells, arm) {
  assert(arms.includes(arm));
  const pairs = [],
    errors = {};
  let skipped = 0,
    early = 0,
    earlyRed = 0,
    green = 0,
    available = 0;
  const technical = ["indicators", "continuation", "reversal"].includes(arm);
  for (const c of cells) {
    const view = c.entry?.indicators;
    const skip = skippedBy(arm, c.entry);
    const exit = !skip && (arm === "exit" || arm === "combined") && c.cue;
    const fail = !c.verified
      ? c.error || "Control unavailable"
      : !c.entry
        ? "No matching decision clock"
        : exit && (!c.base || !c.stress || c.base.error || c.stress.error)
          ? "Missing alternative depth"
          : null;
    if (fail) {
      errors[fail] = (errors[fail] ?? 0) + 1;
      continue;
    }
    // An unavailable market reading leaves the native trade unchanged.
    if (
      arm === "history"
        ? view?.history
        : technical
          ? view
          : arm === "combined"
            ? view?.history && c.entry.context
            : c.entry.context
    )
      available++;
    const actual = c.actual;
    const candidate = skip ? 0 : exit ? (c.base.net ?? actual) : actual;
    const stress = skip ? 0 : exit ? (c.stress.net ?? actual) : actual;
    assert([actual, candidate, stress].every(Number.isFinite));
    if (skip) skipped++;
    if (exit && !c.base.native) {
      early++;
      if (candidate < 0) earlyRed++;
    }
    if (c.reason === "sl" && actual < 0 && candidate > 0) green++;
    pairs.push({
      id: c.id,
      entryAt: c.entryAt,
      exitAt: c.exitAt,
      risk: c.risk,
      actual,
      candidate,
      stress,
      sl: c.reason === "sl",
      triggered: !!(skip || (exit && !c.base.native)),
    });
  }
  const r = assessRetreat(pairs, cells.length, false);
  assert(!r.reviewReady && r.paperAction === "keep-current");
  if (arm !== "chief" && cells.length && available / cells.length < 0.9)
    r.blockers.push("Less than 90% with required entry readings");
  return {
    arm,
    total: cells.length,
    paired: pairs.length,
    available,
    days: r.entryDays,
    skipped,
    early,
    earlyRed,
    actual: r.actualNet,
    candidate: r.candidateNet,
    delta: r.candidateNet - r.actualNet,
    stressDelta: r.stressNet - r.actualNet,
    stops: r.stopsBefore,
    avoided: r.stopsBefore - r.stopsAfter,
    green,
    cut: r.winnersCut,
    lost: r.winnersLost,
    blockers: r.blockers,
    errors,
    release: "hold",
  };
}

// Bounded aggregate only. No historical control IDs, feed data or execution switches.
export function dashboard(report) {
  assert(
    report.version === AGENT_VERSION && report.promotionEligible === false,
  );
  const scopes = {};
  const rows = report.cells.filter(
    (c) => c.actual != null && c.reason !== "manual",
  );
  const select = (list) =>
    arms.map((arm) => {
      const {
        total,
        paired,
        available,
        actual,
        candidate,
        stressDelta,
        avoided,
        green,
        cut,
        lost,
        skipped,
        early,
      } = score(list, arm);
      return {
        arm,
        total,
        paired,
        available,
        actual,
        candidate,
        stressDelta,
        avoided,
        green,
        cut,
        lost,
        skipped,
        early,
      };
    });
  for (const key of [(c) => c.tf + "/", (c) => c.tf + "/" + c.scanner]) {
    for (const [scope, cs] of Map.groupBy(rows, key))
      scopes[scope] = {
        all: select(cs),
        later: select(cs.filter((c) => c.entryAt >= report.cut)),
      };
  }
  return {
    version: AGENT_VERSION,
    promotionEligible: false,
    cut: report.cut,
    through: report.through,
    scopes,
  };
}

export function summarize(cells, assigned, cut) {
  const all = cells.filter((c) => c.actual != null && c.reason !== "manual");
  // Remove boundary-spanning trades from both temporal subsets.
  const later = all.filter((c) => c.entryAt >= cut);
  const earlier = all.filter((c) => c.exitAt < cut);
  const metrics = (rows) => arms.map((k) => score(rows, k));
  const groups = Map.groupBy(all, (c) => c.scanner + "/" + c.tf);
  const rows = [];
  for (const [scanner, tf] of assigned) {
    const g = Map.groupBy(groups.get(scanner + "/" + tf) ?? [], (c) =>
      [c.source, c.policy, c.side].join("/"),
    );
    if (!g.size) g.set("", []);
    for (const group of g.values()) {
      for (const [period, list] of [
        ["all", group],
        ["later", group.filter((c) => c.entryAt >= cut)],
      ]) {
        for (const measure of metrics(list))
          rows.push({
            scanner,
            tf,
            side: group[0]?.side,
            source: group[0]?.source,
            policy: group[0]?.policy,
            period,
            ...measure,
          });
      }
    }
  }
  return {
    promotionEligible: false,
    version: AGENT_VERSION,
    cut,
    crossing: all.length - later.length - earlier.length,
    all: metrics(all),
    earlier: metrics(earlier),
    later: metrics(later),
    rows,
  };
}

async function* each(path) {
  const src = createReadStream(path),
    gz = createGunzip();
  src.on("error", (e) => gz.destroy(e));
  for await (const line of createInterface({
    input: src.pipe(gz),
    crlfDelay: Infinity,
  }))
    yield JSON.parse(line);
}
// An optional research selector receives only the decision clock and identity.
// Re-run the whole book with a single shared depth ledger for the chosen rules.
export async function study(dir, cut, priorDir, select) {
  const read = (f) => readFileSync(join(dir, f + ".gz"));
  const parse = (f) => JSON.parse(gunzipSync(read(f)));
  const bytes = read("controls"),
    data = JSON.parse(gunzipSync(bytes));
  const items = loadControls(data);
  assert(items.every((i) => i.cell.model === "coordinated-depth-v1"));
  const inputs = parse("alerts"),
    traces = parse("received");
  const clocks = new Map(traces.map((t) => [t.id, t]));
  const votes = [],
    targets = [];
  const allowed = new Set(data.assigned.map(([s, t]) => s + "/" + t));
  const signals = new Map(inputs.signals.map((s) => [s.id, s]));
  assert(
    signals.size === inputs.signals.length && clocks.size === traces.length,
  );
  for (const s of inputs.signals) {
    const t = clocks.get(s.id);
    if (!t || !allowed.has(s.scanner_id + "/" + s.tf)) continue;
    const v = voteFor(
      { ...s, scannerId: s.scanner_id, barTime: s.bar_time, kind: "entry" },
      t.recorded,
    );
    if (v) votes.push(v);
  }
  votes.sort((a, b) => a.at - b.at || a.id - b.id);
  const ids = new Map(data.positions.map((p) => [p.id, p.signal_id]));
  for (const item of items) {
    const c = item.cell,
      t = clocks.get(ids.get(c.id)),
      s = signals.get(ids.get(c.id));
    if (!c.verified || !s || !t || c.actual == null) continue;
    assert(
      c.policy === t.policy &&
        c.source === t.source &&
        s.position_id === c.id &&
        s.scanner_id === c.scanner &&
        s.tf === c.tf &&
        s.side === c.side &&
        s.at <= t.decision &&
        t.decision <= t.recorded &&
        t.recorded <= c.entryAt,
    );
    if (
      !voteFor(
        { ...s, scannerId: s.scanner_id, barTime: s.bar_time, kind: "entry" },
        t.decision,
      )
    )
      continue;
    targets.push({ c, at: t.decision });
    item.until = firstAction(item);
  }
  targets.sort((a, b) => a.at - b.at);
  const candles = gunzipSync(read("candles"))
    .toString()
    .trim()
    .split("\n")
    .map((line) => {
      const x = JSON.parse(line);
      assert(
        x.symbol === "ETHUSD" &&
          x.kind === "candle_closed" &&
          x.source === "execution-candles" &&
          x.receivedAt === x.payload.receivedAt &&
          x.payload.symbol === x.symbol,
      );
      return x.payload;
    })
    .sort((a, b) => a.receivedAt - b.receivedAt);
  const chart = new IndicatorTape();
  let ci = 0;
  function readBars(at) {
    while (ci < candles.length && candles[ci].receivedAt < at)
      chart.push(candles[ci++]);
  }
  const memory = priorDir ? loadMemory(priorDir, cut) : [];
  if (priorDir) assert(memory.length > 0, "Missing frozen indicator sample");
  const tape = each(join(dir, "flow.gz"));
  let next = await tape.next();
  const flow = new IntrabarFlow();
  let vi = 0,
    ti = 0,
    pi = 0,
    last = 0,
    through,
    market,
    stats,
    prevKey,
    prints = 0;
  const peers = [],
    active = new Set(),
    jobs = [],
    used = new Map();
  function advanceVotes(at) {
    while (votes[vi]?.at < at) peers.push(votes[vi++]);
    while (peers.length && peers[0].at < at - 90000) peers.shift();
  }
  let flowReceipt = 0;
  async function readFlow(at) {
    while (!next.done && next.value.receivedAt <= at) {
      const r = next.value;
      assert(
        r.kind === "trade" &&
          r.source === "maker-execution-depth" &&
          r.payload.symbol === "ETHUSD" &&
          r.receivedAt === r.payload.receivedAt,
      );
      assert(flowReceipt <= r.receivedAt);
      flowReceipt = r.receivedAt;
      flow.onTrade(r.payload, r.receivedAt);
      prints++;
      next = await tape.next();
    }
  }
  async function enroll(at) {
    while (targets[ti]?.at < at) {
      const t = targets[ti++];
      advanceVotes(t.at);
      readBars(t.at);
      await readFlow(t.at - 1);
      const refreshed = flowAtDecision(
        t.at,
        market,
        flow.snapshot("ETHUSD", t.at),
      );
      const raw = chart.setup(t.c.tf, t.c.side, t.at);
      const indicators = compareHistory(raw, t.c.side, t.at, memory);
      t.c.entry = evaluate(t.c, peers, t.at, refreshed, 0, { indicators });
      if (select) {
        const { scanner, tf, side, source, policy } = t.c;
        const subject = { scanner, tf, side, source, policy };
        const plan = select(subject, t.at);
        t.c.trial = {
          ...plan,
          skip: entryPattern(subject, t.c.entry, plan.entry),
        };
      }
      if (raw && t.c.exitAt < cut && t.c.reason !== "manual" && t.c.risk > 0)
        memory.push({
          tf: t.c.tf,
          at: t.at,
          closed: t.c.exitAt,
          r: t.c.actual / t.c.risk,
          values: features(raw, t.c.side),
        });
    }
  }
  for await (const e of each(join(dir, "events.gz"))) {
    if (e.kind === "start") {
      assert(
        !through &&
          e.controls === identity(bytes) &&
          inputs.start < e.first - 90000 &&
          inputs.through >= e.through &&
          (priorDir ? cut <= e.first : e.first < cut) &&
          cut < e.through,
      );
      through = e.through;
      flow.observeSymbols(["ETHUSD"], e.first);
      flow.connection(true, e.first);
      continue;
    }
    assert(through && !stats && Number.isSafeInteger(e.at) && e.at >= last);
    last = e.at;
    if (e.kind === "end") {
      stats = e.stats;
      continue;
    }
    if (e.kind === "trade") continue;
    assert(e.kind === "book" || e.kind === "gap");
    await enroll(last + 1);
    readBars(last);
    await readFlow(last);
    if (e.kind === "gap") {
      market = undefined;
      advanceVotes(last);
      peers.length = 0;
      flow.connection(false, last);
      flow.connection(true, last);
      for (const i of active) i.previous = undefined;
    } else {
      flow.pulse(last);
      const f = frameAt(last, e.book, flow.snapshot("ETHUSD", last), market);
      if (f) market = f;
      const k = e.book.exchangeAt + "/" + e.book.seq;
      if (prevKey !== k) used.clear();
      prevKey = k;
      advanceVotes(last);
      while (items[pi]?.p.entryAt <= last) {
        const item = items[pi++];
        const trial = item.cell.trial;
        if (trial?.skip || trial?.exit === "scanner") continue;
        if (item.cell.entry && item.until > last) active.add(item);
      }
      for (const i of active) {
        if (last >= i.until) {
          active.delete(i);
          continue;
        }
        if (!f) {
          i.previous = undefined;
          continue;
        }
        const a = evaluate(i.cell, peers, last, f, i.p.entryAt, {
          minute: chart.frame("1m", last),
          entryPrice: i.p.entryPrice,
        });
        if (select && a.exit) {
          const p = fresh(i.p);
          for (const fill of i.p.fills.slice(1)) {
            if (fill.at > last) break;
            assert.equal(fill.reason, "funding");
            applyFunding(p, fill, p.qty);
            p.fills.push(fill);
          }
          const consumed = p.side === "long" ? e.bidUsed : e.askUsed;
          a.exit = exitAfterCosts(
            p,
            i.cfg,
            a,
            e.book,
            consumed,
            i.cell.trial.exit,
          );
        }
        if (confirmed(i.previous, a)) {
          const stop =
            i.stops.findLast((x) => x.active_at <= last)?.stop ??
            i.p.slOriginal;
          if (!insideStop(i.p.side, stop, f)) {
            i.previous = undefined;
            continue;
          }
          i.cell.cue = a;
          for (const stress of [false, true])
            jobs.push(makeJob(i, "agents", a, stress));
          active.delete(i);
        } else i.previous = a;
      }
    }
    for (let j = 0; j < jobs.length;) {
      const job = jobs[j];
      advance(job, e, used);
      if (!job.result) {
        j++;
        continue;
      }
      job.item.cell[job.stress ? "stress" : "base"] = job.result;
      jobs.splice(j, 1);
    }
  }
  await tape.return();
  assert(stats && last >= through && ti === targets.length && prints > 0);
  const cells = items.map((i) => i.cell);
  // A trial must never be published as v2 or used to warm its history.
  if (select)
    return {
      version: "eth-tuning-study",
      promotionEligible: false,
      cut,
      through,
      cells,
    };
  return {
    ...summarize(cells, data.assigned, cut),
    through,
    stats,
    prints,
    votes: votes.length,
    memory: { version: memoryFormat, through: cut, rows: memory },
    cells,
  };
}

if (import.meta.main) {
  const [, , dir, cut, priorDir] = process.argv;
  console.log(JSON.stringify(await study(dir, Number(cut), priorDir)));
}
