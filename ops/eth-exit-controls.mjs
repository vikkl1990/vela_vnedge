// Narrow, read-only contract for the ETHUSD exit experiments. Keep the original
// policy and its timing flags even when a control predates coordinated exits.
import assert from "node:assert/strict";
import { rowToPosition } from "../server/src/paper/engine.ts";
import { tradePolicyIdFor } from "../server/src/paper/tradePolicy.ts";
import { sourceHash } from "../server/src/paper/fingerprint.ts";
import { priceExit } from "../server/src/paper/exitExecution.ts";
import {
  economicFills,
  feeFor,
  impactOnly,
  fillExit,
} from "../server/src/paper/logic.ts";
import { isExecutableTrade } from "../server/src/execution/tradeFreshness.ts";

export const sign = (p) => (p.side === "long" ? 1 : -1);
export const net = (p) => p.realizedPnl - p.fees;
export const near = (a, b) =>
  Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 1e-8;
function index(rows, key = "id") {
  const m = new Map(rows.map((r) => [r[key], r]));
  assert.equal(m.size, rows.length, "Duplicate " + key);
  return m;
}
export function fresh(p) {
  // No replay input may inherit a future trail, peak, stop or final outcome.
  const {
    id,
    side,
    symbol,
    entryPrice,
    entryAt,
    openedAt,
    qty,
    contractValue,
    marginLeverage,
    liqPrice,
    tp,
    riskAmount,
  } = p;
  return {
    id,
    side,
    symbol,
    entryPrice,
    entryAt,
    openedAt,
    qty,
    contractValue,
    marginLeverage,
    liqPrice,
    tp,
    riskAmount,
    sl: p.slOriginal,
    status: "open",
    qtyOpen: qty,
    fills: [p.fills[0]],
    realizedPnl: 0,
    fees: p.fills[0].fee,
  };
}
export function applyFunding(p, f, originalOpen) {
  assert(originalOpen > 0 && p.qtyOpen <= originalOpen);
  p.realizedPnl += (f.pnl * p.qtyOpen) / originalOpen;
}
export function verifyEntry(p, cfg, e, q) {
  assert(
    e?.position_id === p.id &&
      e.book === 0 &&
      e.at === p.entryAt &&
      e.source === "depth" &&
      e.role === "taker" &&
      e.order_id === p.fills[0].orderId &&
      e.qty === p.qty &&
      e.price === p.entryPrice,
    "Missing exact entry",
  );
  const d = JSON.parse(e.depth),
    age = cfg.quoteMaxAgeMs;
  assert(
    d.requestedQty === p.qty &&
      d.side === p.side &&
      Number.isSafeInteger(d.consumedQty ?? 0) &&
      (d.consumedQty ?? 0) >= 0,
  );
  const walked = priceExit(
    d,
    p.side === "long" ? "short" : "long",
    p.qty,
    p.entryAt,
    age,
    d.consumedQty ?? 0,
  );
  assert(
    walked.qty === p.qty && near(walked.price, d.vwap),
    "Entry VWAP mismatch",
  );
  assert(
    q?.entry_at === p.entryAt &&
      q.bid > 0 &&
      q.ask >= q.bid &&
      [q.quote_at, q.quote_exchange_at].every(
        (t) => t > 0 && t <= p.entryAt && p.entryAt - t <= age,
      ),
    "Stale quote",
  );
  const ref =
    sign(p) > 0 ? Math.max(q.ask, walked.price) : Math.min(q.bid, walked.price);
  assert(
    near(
      p.entryPrice,
      impactOnly(
        ref,
        sign(p) > 0 ? "buy" : "sell",
        cfg,
        ref * p.qty * p.contractValue,
      ),
    ) && near(feeFor(p.entryPrice, p.qty, p.contractValue, cfg), p.fees),
    "Entry price or fee mismatch",
  );
  return d;
}
export function loadControls(data) {
  const policies = index(data.trade_policies),
    source = index(data.scanner_source_versions, "hash"),
    entry = index(data.entry_fill_evidence, "position_id"),
    quotes = index(data.entry_execution, "position_id"),
    signals = index(data.signals),
    orders = index(data.orders),
    volumes = index(data.paper_target_volume, "print_key"),
    allocations = index(data.paper_target_allocations, "order_id"),
    intents = index(data.paper_exit_intents),
    runtime = index(data.paper_execution_positions, "position_id");
  const quarantined = new Set(
    [
      ...data.evidence_flags.filter((x) => x.status === "quarantined"),
      ...data.execution_accounting.filter((x) => x.state !== "complete"),
    ].map((x) => x.position_id),
  );
  const spent = new Map(),
    reports = new Map(),
    stops = Map.groupBy(data.paper_stop_amendments, (r) => r.position_id);
  for (const a of allocations.values())
    spent.set(a.print_key, (spent.get(a.print_key) ?? 0) + a.qty);
  for (const [key, n] of spent) {
    const v = volumes.get(key);
    assert(
      v && v.used === n && n > 0 && n <= v.available && v.symbol === "ETHUSD",
      "Unreconciled target volume",
    );
  }
  for (const r of data.paper_exit_reports) {
    const i = intents.get(r.intent_id);
    const key = [i.position_id, r.at, i.reason].join("/");
    assert(!reports.has(key), "Ambiguous report");
    reports.set(key, { i, r });
  }
  const result = [];
  for (const row of index(data.positions).values()) {
    const p = rowToPosition(row),
      s = signals.get(row.signal_id),
      stored = policies.get(row.policy_id);
    assert(
      row.bt === 0 &&
        row.evidence_scope === "account" &&
        p.symbol === "ETHUSD" &&
        ["long", "short"].includes(p.side),
    );
    const policy = JSON.parse(stored.snapshot),
      cfg = policy.paper;
    assert(
      stored.id === policy.id &&
        policy.id === tradePolicyIdFor(policy) &&
        policy.scannerId === p.scannerId &&
        policy.tf === p.tf &&
        policy.symbol === p.symbol &&
        policy.sourceHash &&
        stored.source_hash === policy.sourceHash &&
        sourceHash(source.get(policy.sourceHash)?.source) ===
          policy.sourceHash &&
        cfg.ethScannerPaper,
      "Policy mismatch",
    );
    const cell = {
      id: p.id,
      scanner: p.scannerId,
      tf: p.tf,
      source: policy.sourceHash,
      policy: policy.id,
      model: cfg.ethScannerPaper.executionModel ?? "legacy",
      side: p.side,
      entryAt: p.entryAt,
      exitAt: p.exitAt ?? null,
      reason: p.exitReason ?? "open",
      actual: p.status === "closed" ? net(p) : null,
      risk: p.riskAmount,
    };
    const item = {
      cell,
      p,
      cfg,
      stops: (stops.get(p.id) ?? []).sort((a, b) => a.active_at - b.active_at),
      market: new Map(),
    };
    result.push(item);
    try {
      assert(
        !row.policy_adopted_at &&
          !quarantined.has(p.id) &&
          !p.basket &&
          !p.executionPlan,
        "Ineligible exposure",
      );
      assert(
        s?.position_id === p.id &&
          s.scanner_id === p.scannerId &&
          s.tf === p.tf &&
          s.side === p.side &&
          s.symbol === p.symbol &&
          s.kind === "entry" &&
          s.action === "opened" &&
          s.at <= p.entryAt,
        "Signal mismatch",
      );
      const x = fresh(p),
        e = x.fills[0];
      assert(
        e.reason === "entry" &&
          e.at === p.entryAt &&
          e.qty === p.qty &&
          e.price === p.entryPrice &&
          p.riskAmount > 0 &&
          p.slOriginal > 0 &&
          (p.entryPrice - p.slOriginal) * sign(p) > 0 &&
          runtime.get(p.id)?.market_qty === p.qty,
        "Invalid entry exposure",
      );
      const d = verifyEntry(x, cfg, entry.get(p.id), quotes.get(p.id));
      cell.entryClock =
        d.readyAt == null
          ? "unrecorded"
          : Math.min(d.receivedAt, d.exchangeAt) >= d.readyAt
            ? "post-ready"
            : "early";
      cell.exitClock = "no market exit";
      // rowToPosition decoded a private copy. Keep verification, replay cursors
      // and final settlement on one timeline, leaving the journal in receipt order.
      p.fills = economicFills(p.fills, p.entryAt);
      for (const f of p.fills) {
        const order = orders.get(f.orderId);
        assert(
          order?.position_id === p.id &&
            order.bt === 0 &&
            order.at === f.at &&
            order.reason === f.reason &&
            order.qty === f.qty &&
            near(order.price, f.price) &&
            near(order.fee, f.fee),
          "Order mismatch",
        );
        if (f === e) continue;
        if (f.reason === "funding") {
          applyFunding(x, f, x.qtyOpen);
          continue;
        }
        assert(f.qty > 0 && f.qty <= x.qtyOpen);
        if (f.liquidity === "maker") {
          const a = allocations.get(f.orderId),
            v = volumes.get(a?.print_key);
          assert(
            order.price_source === "tape-limit-model" &&
              a?.position_id === p.id &&
              a.qty === f.qty &&
              v.received_at === f.at &&
              v.exchange_at <= f.at &&
              v.exchange_at >= p.entryAt &&
              v.aggressor === (sign(p) > 0 ? "buy" : "sell") &&
              isExecutableTrade(
                { price: v.price, qty: v.available, timeMs: v.exchange_at },
                f.at,
              ) &&
              f.price === p.tp[Number(f.reason.slice(-1)) - 1] &&
              sign(p) * (v.price - f.price) > 0,
            "Invalid resting fill",
          );
        } else {
          const receipt = reports.get([p.id, f.at, f.reason].join("/"));
          assert(
            receipt && order.price_source === "depth",
            "Missing market report",
          );
          const { i, r } = receipt,
            book = JSON.parse(r.depth);
          assert(
            i.status === "filled" &&
              i.book === 0 &&
              i.symbol === p.symbol &&
              i.side === p.side &&
              (cell.model !== "coordinated-depth-v1" ||
                book.readyAt === i.ready_at) &&
              i.trigger_at >= p.entryAt &&
              i.ready_at === i.trigger_at + cfg.latencyMs &&
              book.receivedAt >= i.ready_at &&
              Number.isSafeInteger(book.consumedQty) &&
              book.consumedQty >= 0 &&
              f.qty === r.qty &&
              r.market_qty === r.qty &&
              near(f.price, r.price),
            "Invalid exit timing or size",
          );
          const walked = priceExit(
            book,
            p.side,
            r.market_qty,
            r.at,
            1000,
            book.consumedQty,
          );
          assert(
            walked.qty === f.qty && near(walked.price, f.price),
            "Exit VWAP mismatch",
          );
          if (book.exchangeAt < i.ready_at) cell.exitClock = "early";
          else if (cell.exitClock !== "early") cell.exitClock = "post-ready";
          item.market.set(f.orderId, { book, trigger: i.trigger_at });
        }
        const replay = fillExit(
          x,
          f.price,
          f.qty,
          f.reason,
          f.at,
          cfg,
          f.liquidity === "maker" ? false : "depth",
        );
        assert(
          near(replay.pnl, f.pnl) &&
            near(replay.fee, f.fee) &&
            near(replay.feeGross, f.feeGross) &&
            replay.feeWaived === f.feeWaived,
          "Exit fee or P&L mismatch",
        );
      }
      assert(
        x.status === p.status &&
          x.qtyOpen === p.qtyOpen &&
          near(net(x), net(p)) &&
          (p.status === "open" ||
            (x.exitAt === p.exitAt && x.exitReason === p.exitReason)),
        "Ledger mismatch",
      );
      if (cell.model === "coordinated-depth-v1")
        assert(
          d.requestedAt >= d.readyAt &&
            d.requestedAt <= d.receivedAt &&
            cell.entryClock === "post-ready" &&
            cell.exitClock !== "early",
          "Depth predates arrival",
        );
      cell.verified = true;
    } catch (err) {
      cell.verified = false;
      cell.error =
        err instanceof assert.AssertionError && !err.generatedMessage
          ? err.message
          : "Incomplete fill evidence";
    }
  }
  return result.sort((a, b) => a.p.entryAt - b.p.entryAt || a.p.id - b.p.id);
}
