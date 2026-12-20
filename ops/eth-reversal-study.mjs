// Independent ETH Paper event studies, never a trading route.
// node ops/eth-reversal-study.mjs controls.gz events.gz snapshot.gz > private.json
import assert from "node:assert/strict";
import { createReadStream, readFileSync } from "node:fs";
import { createGunzip, gunzipSync } from "node:zlib";
import { createInterface } from "node:readline";
import { loadControls, sign, net, fresh } from "./eth-exit-controls.mjs";
import { identity } from "./eth-momentum-tape.mjs";
import { stressMs, stressMove } from "./eth-momentum.mjs";
import { tradePolicyIdFor } from "../server/src/paper/tradePolicy.ts";
import { sourceHash } from "../server/src/paper/fingerprint.ts";
import { nativeGeometryError } from "../server/src/scanners/plotLifecycle.ts";
import { priceExit } from "../server/src/paper/exitExecution.ts";
import {
  openPosition,
  fillExit,
  recordLeverage,
  resolveLevels,
  roundTick,
  sizeContracts,
  pnlOf,
  applyFunding,
  reversalAllowed,
  closingFeeWaived,
  feeFor,
} from "../server/src/paper/logic.ts";
import { voteFor, spans } from "../server/src/research/ethAgentPolicy.ts";
import {
  proposeRotation,
  settledRotation,
  staleMs,
} from "../server/src/research/ethReversal.ts";
import { RETREAT_REVIEW } from "../server/src/research/retreatEvidence.ts";
const horizon = 15 * 60000;
const total = (xs, fn) => xs.reduce((s, x) => s + fn(x), 0);
const latest = (xs, at) => xs.findLast((x) => x.at <= at);
const cell = (s) => s.scanner_id + "/" + s.tf;
const key = (x) =>
  JSON.stringify([x.scanner, x.tf, x.side, x.source, x.policy]);

// Restore cash and remaining size at the decision time without reading later
// stops, final realized P&L or post-decision trail changes.
export function asOf(item, at) {
  const p = fresh(item.p);
  for (const f of item.p.fills.slice(1)) {
    if (f.at > at) break;
    p.realizedPnl += f.pnl;
    p.fees += f.fee;
    p.qtyOpen -= f.qty;
    p.fills.push(f);
  }
  p.sl = item.stops.findLast((x) => x.active_at <= at)?.stop ?? p.sl;
  p.scannerId = item.p.scannerId;
  p.tf = item.p.tf;
  return p;
}

export function prepare(raw, snap) {
  const controls = loadControls(raw);
  assert(
    controls.every(
      (x) => x.cell.verified && x.cell.model === "coordinated-depth-v1",
    ),
  );
  const byId = new Map(controls.map((x) => [x.p.id, x]));
  const policies = new Map(
    snap.policies.map((p) => {
      const policy = JSON.parse(p.snapshot);
      assert(
        p.id === policy.id &&
          tradePolicyIdFor(policy) === p.id &&
          policy.sourceHash === p.source_hash &&
          policy.symbol === "ETHUSD" &&
          policy.paper.ethScannerPaper.executionModel ===
            "coordinated-depth-v1",
      );
      return [p.id, policy];
    }),
  );
  for (const x of snap.sources) assert.equal(sourceHash(x.source), x.hash);
  const known = new Set(snap.sources.map((x) => x.hash));
  const allowed = new Set(raw.assigned.map((pair) => pair.join("/")));
  const receipts = new Map(),
    reservations = new Map();
  for (const t of snap.traces) {
    if (t.stage === "received") {
      assert(!receipts.has(t.id));
      receipts.set(t.id, t);
    }
    if (t.stage === "pending")
      reservations.set(t.id, { start: t.at, end: Infinity });
    if (["cancelled", "filled"].includes(t.stage) && reservations.has(t.id))
      reservations.get(t.id).end = t.at;
  }
  const pending = [...reservations.values()];
  const map = Map.groupBy(snap.signals, cell);
  const votes = [],
    jobs = [],
    rows = [],
    leverageTests = [];
  const account = (policy, at) => {
    const m = policy.sizing.marginLeverage;
    const history = controls
      .filter(
        (x) =>
          x.cell.exitAt != null &&
          x.cell.exitAt < at &&
          policies.get(x.cell.policy)?.strategyId === policy.strategyId,
      )
      .sort((a, b) => b.cell.exitAt - a.cell.exitAt || b.p.id - a.p.id);
    return recordLeverage(
      history.map((x) => x.cell.actual / x.cell.risk),
      m,
    ).leverage;
  };
  for (const s of snap.signals) {
    if (s.kind !== "entry") continue;
    const t = receipts.get(s.id),
      info = t?.packet,
      policy = policies.get(info?.policyId);
    const v =
      t &&
      voteFor({ ...s, scannerId: s.scanner_id, barTime: s.bar_time }, t.at);
    const compatible =
      v &&
      policy &&
      allowed.has(cell(s)) &&
      policy.tf === s.tf &&
      policy.scannerId === s.scanner_id &&
      info.sourceHash === policy.sourceHash &&
      known.has(policy.sourceHash) &&
      info.executionPlan === null &&
      info.sizeScale === 1 &&
      info.side === s.side &&
      info.signalAt >= s.at &&
      info.signalAt <= t.at &&
      info.scannerStop === s.sl &&
      JSON.stringify(info.scannerTargets) === s.tp;
    if (compatible) votes.push(v);
    if (s.at < snap.start || s.at >= snap.end) continue;
    if (compatible && byId.has(s.position_id)) {
      const p = byId.get(s.position_id).p;
      leverageTests.push(account(policy, t.at) === p.marginLeverage);
    }
    if (!s.action?.includes("ETH portfolio conflict")) continue;
    const at = t?.at ?? s.at;
    const active = snap.exposure.filter(
      (x) => x.entry_at <= at && (!x.exit_at || x.exit_at > at),
    );
    const ages = active.map((x) => at - x.entry_at);
    const row = {
      id: s.id,
      at,
      scanner: s.scanner_id,
      tf: s.tf,
      side: s.side,
      policy: policy?.id,
      source: info?.sourceHash,
      blockers: active.map((x) => x.id),
      aged: ages.filter((x) => x >= staleMs).length,
      oldest: ages.length ? Math.max(...ages) : 0,
      youngest: ages.length ? Math.min(...ages) : 0,
      action: s.action,
      policies: [],
    };
    rows.push(row);
    if (!compatible) {
      row.reason = "signal clock, source or native levels";
      continue;
    }
    const named = Number(/open (?:short|long) #(\d+)/.exec(s.action)?.[1]);
    if (
      !active.some((x) => x.id === named) ||
      active.some((x) => !byId.has(x.id))
    ) {
      row.reason = "legacy, missing or reserved exposure";
      continue;
    }
    const items = active
      .map((x) => byId.get(x.id))
      .sort((a, b) => a.p.id - b.p.id);
    const open = items.map((x) => asOf(x, at));
    if (
      open.some(
        (p, i) =>
          items[i].p.entryAt !== active.find((x) => x.id === p.id)?.entry_at ||
          !items[i].cfg.allowReversal ||
          items[i].cfg.reversalMinR > 0 ||
          [...items[i].market.entries()].some(
            ([id, e]) =>
              e.trigger <= at &&
              items[i].p.fills.find((f) => f.orderId === id).at > at,
          ),
      ) ||
      pending.some((x) => x.start <= at && at <= x.end)
    ) {
      row.reason = "pending or restricted book";
      continue;
    }
    if (
      !policy.paper.allowReversal ||
      !open.every((p) =>
        reversalAllowed(p, info.quote?.markPrice, policy.paper),
      )
    ) {
      row.reason = "reversal disabled";
      continue;
    }
    const wallet = latest(snap.equity, at - 1);
    const q = info.quote;
    const budget =
      wallet &&
      Math.min(wallet.equity, policy.paper.initialEquity + wallet.realized);
    if (
      !wallet ||
      at - wallet.at > 120000 ||
      !(budget > 0) ||
      snap.halts.some((h) => h.at <= at && at < h.reset_at) ||
      !(
        q?.bestBid > 0 &&
        q.bestAsk > q.bestBid &&
        q.quoteExchangeAt <= q.quoteAt &&
        q.quoteAt <= at &&
        at - q.quoteExchangeAt <= policy.paper.quoteMaxAgeMs
      )
    ) {
      row.reason = "missing account or quote";
      continue;
    }
    const unsettled = (until) =>
      pending.some((x) => x.start > at && x.start <= until) ||
      snap.exposure.some((x) => x.entry_at > at && x.entry_at <= until);
    const job = {
      row,
      s,
      v,
      policy,
      info,
      wallet: budget,
      items,
      open,
      unsettled,
      leverage: account(policy, at),
      changes: map.get(cell(s)),
      funding: snap.funding,
      until: at + horizon,
    };
    jobs.push(job);
  }
  votes.sort((a, b) => a.at - b.at);
  const selected = [];
  for (const j of jobs) {
    const { row, v, open } = j;
    const peers = votes.filter((x) => x.close === v.close && x.at < v.at);
    const plan = proposeRotation(v, peers, open, false);
    if (!plan) {
      row.reason = row.aged
        ? "mixed ages without confirmation"
        : "no aged exposure";
      continue;
    }
    row.policies = plan.policies;
    if (j.until + 10000 > snap.end) {
      row.reason = "window incomplete";
      continue;
    }
    j.plan = plan;
    selected.push(j);
  }
  return {
    rows,
    selected: selected.sort((a, b) => a.v.at - b.v.at || a.v.id - b.v.id),
    leverageChecks: leverageTests.length,
    leverageDifferences: leverageTests.filter((x) => !x).length,
  };
}

export function sizeAt(job, price, wallet) {
  const { policy, info, s, leverage } = job;
  const cfg = policy.paper,
    m = info.market,
    tick = m.tickSize;
  const bounds = cfg.ethScannerPaper,
    tp = info.scannerTargets;
  if (
    !Number.isFinite(price) ||
    !(price > 0) ||
    !Number.isFinite(info.scannerStop) ||
    !Array.isArray(tp) ||
    nativeGeometryError(s.scanner_id, s.side, price, info.scannerStop, tp)
  )
    return;
  const levels = resolveLevels(
    { side: s.side, price, sl: info.scannerStop, tp },
    cfg,
    tick,
  );
  if (
    "error" in levels ||
    nativeGeometryError(s.scanner_id, s.side, price, levels.sl, levels.tp) ||
    levels.sl !== roundTick(info.scannerStop, tick) ||
    levels.tp.length !== tp.length ||
    (!tp.length && policy.exitMode === "levels") ||
    tp.some((p, i) => roundTick(p, tick) !== levels.tp[i])
  )
    return;
  const sizing =
    leverage === bounds.maxLeverage
      ? { ...policy.sizing, marginPerTrade: bounds.maxMarginUsd }
      : policy.sizing;
  const size = sizeContracts(price, levels.sl, {
    ...m,
    cfg: sizing,
    equity: wallet,
    availableMargin: wallet,
    wantedLeverage: leverage,
    entryExecution: { quoted: true },
    sizeScale: info.sizeScale,
  });
  const margin = (price * m.contractValue * size.qty) / size.marginLeverage;
  if (
    !size.qty ||
    size.marginLeverage < bounds.minLeverage ||
    size.marginLeverage > bounds.maxLeverage ||
    !Number.isFinite(margin) ||
    margin < bounds.minMarginUsd - 1e-8 ||
    margin > bounds.maxMarginUsd + 1e-8
  )
    return;
  return { ...size, ...levels, margin };
}

// Market events are reserved by the original account before any simulated use.
// Every scenario has its own ledger. Do not reuse the book used for settlement.
function walk(e, side, qty, used, stress) {
  const offset = used ?? (side === "long" ? e.bidUsed : e.askUsed);
  if (!Number.isSafeInteger(offset) || offset < 0) return;
  const q = priceExit(e.book, side, qty, e.at, 1000, offset);
  if (q.error || q.qty !== qty) return;
  return {
    used: offset + qty,
    price:
      q.price * (1 + (side === "short" ? 1 : -1) * (stress ? stressMove : 0)),
  };
}
function arrive(events, ready) {
  return events.find(
    (e) =>
      e.kind === "book" &&
      e.at >= ready &&
      e.at <= ready + 3000 &&
      e.book.exchangeAt >= ready &&
      e.book.receivedAt >= e.book.exchangeAt &&
      e.book.receivedAt <= e.at &&
      e.at - e.book.exchangeAt <= 1000,
  );
}
function invalidation(j, after, until) {
  // A bounded rotation ends on the next change of that setup. This includes
  // stop amendments. Never convert the scanner's label price into a fill.
  return j.changes.find(
    (x) =>
      x.at > after &&
      x.at <= until &&
      x.bar_time > j.s.bar_time &&
      x.bar_time + spans[x.tf] <= x.at &&
      x.source === "alert" &&
      ((x.kind === "entry" && x.side !== j.s.side) ||
        (x.kind === "exit" &&
          j.policy.exitMode !== "levels" &&
          (!x.side || x.side === j.s.side) &&
          !/TP[12]\b/i.test(x.label))),
  )?.at;
}

export function replacement(j, events, p, stress) {
  const cfg = j.policy.paper;
  const change = invalidation(j, p.entryAt, j.until);
  let trigger = change ?? j.until,
    reason = change ? "setup change" : "time";
  const funding = j.funding.filter((f) => f.at > p.entryAt);
  let k = 0;
  const fund = (at) => {
    while (k < funding.length && funding[k].at <= at) {
      const f = funding[k++];
      assert(f.status === "applied" && f.mark > 0 && Number.isFinite(f.rate));
      applyFunding(p, f.rate, f.mark, f.at);
    }
  };
  const remaining = [...p.legs];
  for (const e of events) {
    if (e.at <= p.entryAt) continue;
    if (e.at >= trigger) break;
    fund(e.at);
    const t = e.trade;
    if (t && t.timeMs < p.entryAt) continue;
    if (!t && e.book.exchangeAt < p.entryAt) continue;
    const px = t
      ? t.price
      : p.side === "long"
        ? e.book.bids[0]?.price
        : e.book.asks[0]?.price;
    if (!(px > 0)) return { error: "missing mark" };
    if (sign(p) * (px - p.sl) <= 0) {
      trigger = e.at;
      reason = "sl";
      break;
    }
    if (!t || t.aggressor !== (p.side === "long" ? "buy" : "sell")) continue;
    let left = t.qty - e.reserved;
    for (const [index, limit] of p.tp.entries()) {
      if (
        !remaining[index] ||
        left <= 0 ||
        sign(p) * (t.price - limit) <= (stress ? stressMove * limit : 0)
      )
        continue;
      const n = Math.min(left, remaining[index]);
      fillExit(p, limit, n, "tp" + (index + 1), e.at, cfg, false);
      remaining[index] -= n;
      left -= n;
    }
    if (!p.qtyOpen) break;
  }
  if (p.qtyOpen) {
    const e = arrive(events, trigger + cfg.latencyMs + (stress ? stressMs : 0));
    const q = e && walk(e, p.side, p.qtyOpen, undefined, stress);
    if (!q) return { error: "missing replacement exit" };
    if (p.liqPrice != null && sign(p) * (q.price - p.liqPrice) <= 0)
      return { error: "liquidation boundary" };
    fund(e.at);
    fillExit(p, q.price, p.qtyOpen, reason, e.at, cfg, "depth");
  }
  return {
    entryAt: p.entryAt,
    entry: p.entryPrice,
    qty: p.qty,
    leverage: p.marginLeverage,
    margin: (p.qty * p.entryPrice * p.contractValue) / p.marginLeverage,
    stop: p.sl,
    exitAt: p.exitAt,
    exit: p.exitPrice,
    reason: p.exitReason,
    fees: p.fees,
    waived: total(p.fills, (f) => f.feeDiscount ?? 0),
    replacement: net(p),
  };
}

// Compare only the exposure present at the trigger. Subtract the same accrued
// net and executable-side mark from each branch. The scanner branch keeps its
// actual exits, partial fills and funding. Surviving size is marked, not sold.
function benchmark(j, events) {
  const end = events.findLast((e) => e.kind === "book" && e.at <= j.until);
  if (!end || j.until - end.at > 2000) return;
  let used,
    initial = 0,
    hold = 0,
    remainingFees = 0;
  for (const [i, item] of j.items.entries()) {
    const start = j.open[i],
      finish = asOf(item, j.until);
    const mark =
      start.side === "long" ? j.info.quote.bestBid : j.info.quote.bestAsk;
    initial += net(start) + pnlOf(start, mark, start.qtyOpen);
    hold += net(finish);
    if (finish.qtyOpen) {
      const q = walk(end, finish.side, finish.qtyOpen, used, false);
      if (!q) return;
      used = q.used;
      hold += pnlOf(finish, q.price, finish.qtyOpen);
      if (!closingFeeWaived(finish, j.until, "reversal", item.cfg))
        remainingFees += feeFor(
          q.price,
          finish.qtyOpen,
          finish.contractValue,
          item.cfg,
        );
    }
  }
  return { initial, hold: hold - initial, remainingFees };
}

export function simulate(j, events, base, stress) {
  const { s, policy, info, plan } = j;
  const delay = policy.paper.latencyMs + (stress ? stressMs : 0);
  const startPrice =
    s.side === "long" ? info.quote.bestAsk : info.quote.bestBid;
  const provisional = sizeAt(j, startPrice, j.wallet);
  if (!provisional)
    return {
      unchanged: "invalid levels or risk at signal",
      net: base.hold,
      delta: 0,
    };
  const ready = plan.at + delay;
  const book = arrive(events, ready);
  if (!book) return { error: "missing closing depth" };
  const receipts = [];
  let used,
    closed = 0,
    fees = 0;
  for (const item of j.items) {
    if (item.cfg.latencyMs !== policy.paper.latencyMs)
      return { error: "unmatched exit clock" };
    const p = asOf(item, book.at);
    if (
      item.p.fills.some(
        (f) => f.at > plan.at && f.at <= book.at && f.reason !== "funding",
      ) ||
      [...item.market.values()].some(
        (e) => e.trigger > plan.at && e.trigger <= book.at,
      )
    )
      return {
        unchanged: "prior native fill or exit intent",
        net: base.hold,
        delta: 0,
      };
    const q = walk(book, p.side, p.qtyOpen, used, stress);
    if (!q) return { error: "incomplete shared closing depth" };
    if (sign(p) * (q.price - p.sl) <= 0)
      return { unchanged: "native stop priority", net: base.hold, delta: 0 };
    used = q.used;
    const fill = fillExit(
      p,
      q.price,
      p.qtyOpen,
      "reversal",
      book.at,
      item.cfg,
      "depth",
    );
    closed += net(p);
    fees += fill.fee;
    receipts.push({
      id: p.id,
      entryAt: p.entryAt,
      qty: fill.qty,
      ready,
      exchange: book.book.exchangeAt,
      receipt: book.book.receivedAt,
      filled: book.at,
      price: fill.price,
      fee: fill.fee,
    });
  }
  if (j.reduceOnly)
    return {
      settled: book.at,
      closeFees: fees,
      receipts,
      fullNet: closed,
      net: closed - base.initial,
      delta: closed - base.initial - base.hold,
    };
  const settled = settledRotation(plan, receipts, book.at, 0, 0, delay);
  if (!settled) return { error: "incomplete settlement" };
  const flat = closed - base.initial;
  const result = {
    flat,
    closeFees: fees,
    settled,
    receipts,
    net: flat,
    delta: flat - base.hold,
  };
  return openOpposite(j, events, result, settled, provisional, stress);
}
function openOpposite(j, events, result, settled, provisional, stress) {
  const { s, policy, info, plan } = j,
    flat = result.flat;
  const delay = policy.paper.latencyMs + (stress ? stressMs : 0);
  const noFill = (why) => ({ ...result, flatOnly: why });
  if (!provisional) return noFill("invalid levels or risk at signal");
  const entry = arrive(events, settled + delay);
  if (!entry) return { error: "missing entry depth" };
  if (j.unsettled(entry.at)) return noFill("book changed before replacement");
  if (entry.at >= plan.expires || invalidation(j, plan.at, entry.at))
    return noFill("expired or withdrawn");
  const quote = entry.quote;
  if (
    !quote ||
    !(
      quote.bestAsk > quote.bestBid &&
      quote.bestBid > 0 &&
      quote.bookTimeMs >= settled &&
      quote.bookTimeMs <= quote.receivedAt &&
      quote.receivedAt <= entry.at &&
      entry.at - quote.bookTimeMs <= policy.paper.quoteMaxAgeMs
    )
  )
    return noFill("no fresh quote");
  const dir = s.side === "long" ? 1 : -1;
  const q = walk(
    entry,
    dir > 0 ? "short" : "long",
    provisional.qty,
    undefined,
    stress,
  );
  if (!q) return noFill("insufficient fresh size");
  const px =
    dir > 0
      ? Math.max(quote.bestAsk, q.price)
      : Math.min(quote.bestBid, q.price);
  const final = sizeAt(j, px, j.wallet + Math.min(0, flat));
  if (
    !final ||
    final.qty !== provisional.qty ||
    final.marginLeverage !== provisional.marginLeverage
  )
    return noFill("revalidation failed");
  const p = openPosition({
    id: s.id,
    scannerId: s.scanner_id,
    scannerName: s.scanner_id,
    tf: s.tf,
    side: s.side,
    symbol: "ETHUSD",
    signalId: s.id,
    at: entry.at,
    qty: final.qty,
    entryPrice: px,
    contractValue: info.market.contractValue,
    sl: final.sl,
    tp: final.tp,
    riskAmount: final.riskAmount,
    leverage: final.leverage,
    marginLeverage: final.marginLeverage,
    maintenanceMarginPct: info.market.maintenanceMarginPct,
    levelsSource: "script",
    cfg: policy.paper,
    quoted: true,
    bt: false,
  });
  if (Math.abs(p.entryPrice - px) > 1e-8)
    return { error: "unsupported impact model" };
  const trade = replacement(j, events, p, stress);
  if (trade.error) return trade;
  return {
    ...result,
    ...trade,
    entryReady: settled + delay,
    entryExchange: entry.book.exchangeAt,
    entryReceipt: entry.book.receivedAt,
    net: flat + trade.replacement,
    delta: result.delta + trade.replacement,
  };
}

// A reduce-only attempt uses only observations through its own fill. Gaps
// later in the window must not retroactively cancel an observed exit.
function reduce(j, window) {
  const out = {};
  for (const stress of [false, true]) {
    const key = stress ? "stress" : "base";
    const end = arrive(
      window,
      j.plan.at + j.policy.paper.latencyMs + (stress ? stressMs : 0),
    );
    if (!end) return { reason: "missing close receipt" };
    let last = j.plan.at;
    for (const e of window) {
      if (e.at > end.at) break;
      if (e.kind === "gap" || e.at - last > 3000)
        return { reason: "depth gap before close" };
      if (e.kind === "book") last = e.at;
    }
    const result = simulate(
      { ...j, reduceOnly: true },
      window,
      { initial: 0, hold: 0 },
      stress,
    );
    if (result.error || result.unchanged)
      return { reason: result.error ?? result.unchanged };
    out[key] = {
      settled: result.settled,
      closeFees: result.closeFees,
      fullNet: result.fullNet,
      receipts: result.receipts,
    };
  }
  return out;
}
function inspect(j, events) {
  let last = j.plan.at;
  for (const e of events) {
    if (e.kind === "gap" || e.at - last > 3000) return { reason: "depth gap" };
    if (e.kind === "book") last = e.at;
  }
  if (last < j.until) return { reason: "depth ended" };
  const ref = benchmark(j, events);
  if (!ref) return { reason: "no end valuation" };
  const base = simulate(j, events, ref, false);
  const stress = simulate(j, events, ref, true);
  if (base.error || stress.error) return { reason: base.error ?? stress.error };
  return { hold: ref.hold, remainingFees: ref.remainingFees, base, stress };
}

export function separate(rows) {
  let next = 0;
  const chosen = [];
  for (const row of [...rows].sort((a, b) => a.at - b.at || a.id - b.id)) {
    if (row.at < next) continue;
    chosen.push(row);
    next = row.at + horizon + 10000;
  }
  return chosen;
}

export function summary(rows) {
  const unique = separate(rows);
  const matched = unique.filter((x) => x.base && x.stress);
  const entries = matched.filter((x) => x.base.entry);
  const days = new Set(matched.map((x) => Math.floor(x.at / 86400000)));
  const sum = (fn) => total(matched, fn);
  const reasons = [
    "Independent historical windows lack continuous portfolio and execution proof",
  ];
  if (matched.length < RETREAT_REVIEW.minControls) reasons.push("controls");
  if (entries.length < RETREAT_REVIEW.minTriggers) reasons.push("triggers");
  if (
    !unique.length ||
    matched.length / unique.length < RETREAT_REVIEW.minCoverage
  )
    reasons.push("coverage");
  if (days.size < RETREAT_REVIEW.minDays) reasons.push("days");
  if (
    !["base", "stress"].every(
      (k) =>
        sum((x) => x[k].net) > 0 &&
        sum((x) => x[k].delta) > 0 &&
        sum((x) => x[k].replacement ?? 0) > 0,
    )
  )
    reasons.push("net or stress");
  const cut = matched.filter(
    (x) => x.hold > 0 && Math.min(x.base.net, x.stress.net) < x.hold - 1e-8,
  ).length;
  if (cut) reasons.push("winner reduced");
  return {
    qualifying: rows.length,
    windows: unique.length,
    paired: matched.length,
    days: days.size,
    entries: entries.length,
    stressedEntries: matched.filter((x) => x.stress.entry).length,
    kept: matched.filter((x) => x.base.unchanged).length,
    flatOnly: matched.filter((x) => x.base.flatOnly).length,
    stops: entries.filter((x) => x.base.reason === "sl").length,
    wins: entries.filter((x) => x.base.replacement > 0).length,
    winnerCuts: cut,
    hold: sum((x) => x.hold),
    endFeeSensitivity: sum((x) => (x.base.unchanged ? 0 : x.remainingFees)),
    candidate: sum((x) => x.base.net),
    delta: sum((x) => x.base.delta),
    stress: sum((x) => x.stress.net),
    stressDelta: sum((x) => x.stress.delta),
    replacement: sum((x) => x.base.replacement ?? 0),
    stressReplacement: sum((x) => x.stress.replacement ?? 0),
    entryExitFees: sum((x) => x.base.fees ?? 0),
    closeFees: sum((x) => x.base.closeFees ?? 0),
    waived: sum((x) => x.base.waived ?? 0),
    blockers: reasons,
    release: "hold",
  };
}

// Reduce only the original scanner's own position, once. A subsequent
// opposing alert must independently pass admission. Never credit a trade
// just because all of its observed blockers would have left.
export function unwindResults(rows) {
  const attempts = new Map(),
    clear = [];
  for (const r of [...rows].sort((a, b) => a.at - b.at || a.id - b.id)) {
    if (
      r.blockers.length &&
      r.blockers.every((id) => {
        const u = attempts.get(id)?.unwind;
        return u?.base?.settled < r.at && u?.stress?.settled < r.at;
      })
    )
      clear.push(r.id);
    if (r.unwind && !attempts.has(r.unwind.position))
      attempts.set(r.unwind.position, r);
  }
  const records = [...attempts.values()].map((x) => ({
    signal: x.id,
    scanner: x.scanner,
    tf: x.tf,
    side: x.side,
    source: x.source,
    policy: x.policy,
    ...x.unwind,
  }));
  return { records, clear };
}

function compare(rows) {
  const stats = [];
  for (const side of ["short", "long"]) {
    const active = rows.filter((x) => x.side === side);
    for (const policy of ["all-aged", "own-reversal", "two-frames"]) {
      const list = active.filter((x) => x.policies.includes(policy));
      stats.push({ side, policy, ...summary(list) });
    }
  }
  return stats;
}
export async function run(controls, tape, supplement) {
  const read = (bytes) => JSON.parse(gunzipSync(bytes));
  const bytes = readFileSync(controls),
    raw = read(bytes),
    snap = read(readFileSync(supplement));
  const { rows, selected, leverageChecks, leverageDifferences } = prepare(
    raw,
    snap,
  );
  assert(
    leverageChecks > 0 && !leverageDifferences,
    "Leverage reconstruction differs",
  );
  const attempts = new Map();
  const events = [],
    source = createReadStream(tape),
    gz = createGunzip();
  source.on("error", (err) => gz.destroy(err));
  let next = 0,
    started = false,
    last = 0,
    stats;
  for await (const line of createInterface({
    input: source.pipe(gz),
    crlfDelay: Infinity,
  })) {
    const e = JSON.parse(line);
    if (e.kind === "start") {
      assert(
        !started &&
          e.controls === identity(bytes) &&
          e.first === snap.start &&
          e.through === snap.end,
      );
      started = true;
      continue;
    }
    assert(started && !stats && Number.isSafeInteger(e.at) && e.at >= last);
    last = e.at;
    if (e.kind === "end") {
      stats = e.stats;
      continue;
    }
    assert(["trade", "book", "gap"].includes(e.kind));
    if (next >= selected.length || last <= selected[next].v.at) continue;
    events.push(e);
    while (next < selected.length && selected[next].until + 10000 <= last) {
      const job = selected[next++];
      const window = events.filter(
        (t) => t.at > job.v.at && t.at <= job.until + 10000,
      );
      Object.assign(job.row, inspect(job, window));
      const cleared = job.row.blockers.every((id) => {
        const u = attempts.get(id);
        return u?.base?.settled < job.v.at && u?.stress?.settled < job.v.at;
      });
      if (cleared && job.row.base) {
        const startPrice =
          job.s.side === "long"
            ? job.info.quote.bestAsk
            : job.info.quote.bestBid;
        const intent = sizeAt(job, startPrice, job.wallet);
        const check = (stress) =>
          openOpposite(
            job,
            window,
            { flat: 0, delta: 0, net: 0 },
            job.v.at,
            intent,
            stress,
          );
        job.row.fresh = { base: check(false), stress: check(true) };
      }
      if (job.plan.policies.includes("own-reversal")) {
        const own = job.items.find(
          (x) => x.cell.scanner === job.v.scanner && x.cell.tf === job.v.tf,
        );
        if (
          own.cell.policy === job.policy.id &&
          own.cell.source === job.info.sourceHash
        ) {
          if (!attempts.has(own.p.id)) {
            job.row.unwind = {
              position: own.p.id,
              actual: own.cell.actual,
              exitAt: own.cell.exitAt,
              ...reduce({ ...job, items: [own] }, window),
            };
            attempts.set(own.p.id, job.row.unwind);
          }
        }
      }
      let from = 0;
      while (
        from < events.length &&
        events[from].at <= (selected[next]?.v.at ?? Infinity)
      )
        from++;
      events.splice(0, from);
    }
  }
  assert(
    stats && last >= snap.end && next === selected.length,
    "Truncated market history",
  );
  const exact = [...Map.groupBy(rows, key).values()].map((group) => {
    const { scanner, tf, source, policy, side } = group[0];
    return {
      scanner,
      tf,
      source,
      policy,
      side,
      conflicts: group.length,
      stats: compare(group).filter((x) => x.side === side),
    };
  });
  const cut = Math.floor(snap.end / 86400000) * 86400000;
  return {
    promotionEligible: false,
    unwind: unwindResults(rows),
    assignment: raw.assigned,
    start: snap.start,
    end: snap.end,
    cut,
    leverageChecks,
    leverageDifferences,
    stats,
    all: compare(rows),
    later: compare(rows.filter((x) => x.at >= cut)),
    exact,
    rows,
  };
}

if (import.meta.main)
  console.log(JSON.stringify(await run(...process.argv.slice(2))));
