// Offline gross-margin study. Unchanged positions retain their original
// receipts. The only new paths are previously unfunded opposite signals.
import assert from 'node:assert/strict';
import { createReadStream, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createGunzip, gunzipSync } from 'node:zlib';
import { createInterface } from 'node:readline';
import { minimumTicket, reserveDecision } from '../server/src/research/ethMarginReserve.ts';
import { feeFor, openPosition, pnlOf, recordLeverage } from '../server/src/paper/logic.ts';
import { tradePolicyIdFor } from '../server/src/paper/tradePolicy.ts';
import { sourceHash } from '../server/src/paper/fingerprint.ts';
import { priceExit } from '../server/src/paper/exitExecution.ts';
import { nativeGeometryError } from '../server/src/scanners/plotLifecycle.ts';
import { identity } from './eth-momentum-tape.mjs';
import { frameMs } from './eth-combined.mjs';
import { loadControls, net, near } from './eth-exit-controls.mjs';
import { stressMove, stressMs } from './eth-momentum.mjs';
import { sizeAt, replacement } from './eth-reversal-study.mjs';
import { capitalRejection } from './eth-five-capital.mjs';
import { csv } from './eth-combined-report.mjs';

const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
const slot = (x) => [x.scanner_id, x.tf, x.side].join('/');
const opposite = (side) => (side === 'short' ? 'long' : 'short');
const cell = (x) => x.scanner_id + '/' + x.tf;
const usd = (p, q) => (p.entry_price * q * p.contract_value) / p.lev;
const modes = ['current', 'shortOnly', 'firstLong', 'empty', 'majority', 'two', 'shortCrowd'];
const minTime = 1500;
const endGuard = 15 * 60000;
export function atOrAfter(events, at) {
  let lo = 0,
    hi = events.length;
  while (lo < hi) {
    const i = (lo + hi) >>> 1;
    if (events[i].at < at) lo = i + 1;
    else hi = i;
  }
  return lo;
}
export function continuous(events, start, end) {
  let last = start;
  for (const e of events) {
    if (e.at < start) continue;
    if (e.at > end) break;
    if (e.kind === 'gap' || e.at - last > 3000) return false;
    if (e.kind === 'book') last = e.at;
  }
  return end - last <= 3000;
}
export function cashAt(ledger, base, at, mark, omit = new Set(), extra = []) {
  let wallet = base,
    unrealized = 0,
    margin = 0;
  const held = [],
    sides = { long: 0, short: 0 };
  for (const p of [...ledger.positions, ...extra]) {
    if (p.entry_at >= at || omit.has(p.signal_id)) continue;
    let qty = 0;
    for (const f of p.receipts) {
      if (f.at >= at) break;
      // FundingJournal stamps the boundary but cannot settle before boundary + 10s.
      if (f.at >= ledger.start && (f.reason !== 'funding' || f.at + 10000 <= at)) wallet += f.pnl - f.fee;
      if (f.reason !== 'funding') qty += f.reason === 'entry' ? f.qty : -f.qty;
    }
    assert(qty >= 0 && qty <= p.qty);
    if (!qty) continue;
    const m = usd(p, qty);
    margin += m;
    sides[p.side] += m;
    unrealized += (p.side === 'long' ? 1 : -1) * (mark - p.entry_price) * p.contract_value * qty;
    held.push(p);
  }
  return {
    wallet,
    margin,
    unrealized,
    equity: wallet + unrealized,
    available: Math.max(0, wallet + Math.min(0, unrealized) - margin),
    ...sides,
    held,
  };
}

function jobsFor(data, snap, ledger, controls) {
  assert(
    ledger.start === data.start &&
      snap.start === data.start &&
      ledger.end === data.cutoff &&
      snap.end === data.cutoff,
  );
  const original = new Map(ledger.positions.map((p) => [p.signal_id, p]));
  assert.deepEqual(
    ledger.positions.map((p) => p.id).sort((a, b) => a - b),
    snap.exposure
      .filter((p) => p.entry_at < data.cutoff)
      .map((p) => p.id)
      .sort((a, b) => a - b),
  );
  for (const p of ledger.positions) {
    assert(p.lev === 5 && p.contract_value === 0.01 && p.receipts[0].at === p.entry_at);
    assert(p.receipts.every((f, i) => f.at < data.cutoff && (!i || f.at >= p.receipts[i - 1].at)));
  }
  const policy = new Map(
    snap.policies.map((x) => {
      const v = JSON.parse(x.snapshot);
      assert(x.id === tradePolicyIdFor(v) && v.id === x.id);
      return [x.id, v];
    }),
  );
  const sources = new Map(
    snap.sources.map((s) => {
      assert.equal(sourceHash(s.source), s.hash);
      return [s.hash, s.source];
    }),
  );
  const seen = new Map(snap.traces.filter((x) => x.stage === 'received').map((x) => [x.id, x]));
  const changes = Map.groupBy(snap.signals, cell);
  const ends = new Map(
    snap.traces.filter((x) => ['filled', 'cancelled'].includes(x.stage)).map((t) => [t.id, t.at]),
  );
  const pending = snap.traces
    .filter((x) => x.stage === 'pending')
    .map((t) => ({ id: t.id, at: t.at, end: ends.get(t.id) ?? Infinity }));
  const signals = new Map(snap.signals.filter((s) => s.kind === 'entry').map((s) => [s.id, s]));
  const jobs = data.signals
    .map((raw) => {
      const s = signals.get(raw.id),
        t = seen.get(raw.id),
        info = t.packet,
        p = policy.get(info.policyId);
      assert(
        s.action === raw.action &&
          p.scannerId === s.scanner_id &&
          p.tf === s.tf &&
          p.symbol === 'ETHUSD' &&
          p.sourceHash === info.sourceHash &&
          sources.has(p.sourceHash),
      );
      assert(
        s.at <= t.at &&
          info.side === s.side &&
          info.signalAt >= s.at &&
          info.signalAt <= t.at &&
          info.scannerStop === s.sl &&
          JSON.stringify(info.scannerTargets) === s.tp &&
          info.sizeScale === 1 &&
          !info.executionPlan &&
          p.paper.ethScannerPaper?.independentSides &&
          p.paper.ethScannerPaper.executionModel === 'coordinated-depth-v1' &&
          p.paper.latencyMs === minTime &&
          !s.scanner_id.includes('machine-learning-rsi') &&
          info.market.contractValue === 0.01,
      );
      const signalPrice = s.side === 'long' ? info.quote.bestAsk : info.quote.bestBid;
      const history = controls
        .filter((c) => c.cell.policy === p.id && c.p.exitAt < t.at)
        .sort((a, b) => b.p.exitAt - a.p.exitAt);
      const leverage = recordLeverage(
        history.map((c) => c.cell.actual / c.cell.risk),
        p.sizing.marginLeverage,
      ).leverage;
      const native = original.get(s.id);
      if (s.action === 'opened') assert(native && native.lev === leverage);
      const ticket = minimumTicket(signalPrice, info.market.contractValue, leverage, p.paper);
      return {
        s,
        info,
        policy: p,
        at: t.at,
        native,
        ticket,
        leverage,
        signalPrice,
        changes: changes.get(cell(s)),
        funding: snap.funding,
        until: t.at + endGuard,
      };
    })
    .sort((a, b) => a.at - b.at || a.s.id - b.s.id);
  assert.equal(jobs.filter((j) => j.native).length, data.positions.length + data.unfinished.length);
  return { jobs, pending, byId: new Map(jobs.map((j) => [j.s.id, j])) };
}
export function pendingAt(ctx, at, omit, b) {
  for (const x of ctx.pending) {
    if (x.at >= at || x.end < at || omit.has(x.id)) continue;
    const j = ctx.byId.get(x.id);
    if (!j?.ticket) return false;
    if (b.held.some((v) => v.signal_id === x.id)) continue;
    b.available = Math.max(0, b.available - j.ticket.cash);
    b[j.s.side] += j.ticket.margin;
    b.margin += j.ticket.margin;
    b.held.push({ ...j.s, signal_id: x.id });
  }
  return true;
}

export function quoteReady(q, at, ready) {
  return Boolean(
    q &&
    q.bestAsk > q.bestBid &&
    q.bestBid > 0 &&
    [q.receivedAt, q.timeMs, q.bookTimeMs].every(
      (t) => Number.isSafeInteger(t) && t >= ready && t <= at && at - t <= 1000,
    ) &&
    q.timeMs <= q.receivedAt &&
    q.bookTimeMs <= q.receivedAt,
  );
}

export function simulateOrder(j, b, ctx, stress, omit, extra, settledAt = j.at) {
  const { s, policy, info, at, ticket } = j;
  const { events, snap, ledger, base } = ctx,
    delay = policy.paper.latencyMs + (stress ? stressMs : 0);
  const q = info.quote;
  if (!(
    q.bestAsk > q.bestBid &&
    q.bestBid > 0 &&
    q.quoteExchangeAt <= q.quoteAt &&
    q.quoteAt <= at &&
    at - q.quoteExchangeAt <= 1000 &&
    s.bar_time + frameMs(s.tf) <= at &&
    s.source === 'alert' &&
    j.leverage === 5
  ))
    return { error: 'unverified signal' };
  const provisional = sizeAt(j, j.signalPrice, Math.min(b.wallet, b.equity));
  if (!provisional || provisional.qty !== ticket.qty || provisional.marginLeverage !== 5)
    return { error: 'native sizing' };
  assert(Number.isSafeInteger(settledAt) && settledAt >= at);
  const ready = settledAt + delay;
  const a = atOrAfter(events, at),
    z = atOrAfter(events, ready + 3001);
  const entry = events
    .slice(a, z)
    .find(
      (e) =>
        e.kind === 'book' &&
        e.book.exchangeAt >= ready &&
        e.book.receivedAt >= ready &&
        e.book.exchangeAt <= e.book.receivedAt &&
        quoteReady(e.quote, e.at, ready),
    );
  if (!entry || !continuous(events.slice(a, z), at, entry.at)) return { error: 'no fresh arrival' };
  if (
    entry.at >= s.bar_time + frameMs(s.tf) + (policy.paper.maxSignalAgeSec || 60) * 1000 ||
    j.changes.some((v) => v.at > at && v.at <= entry.at && v.bar_time > s.bar_time)
  )
    return { error: 'setup changed' };
  // Concurrent native decisions are not known at approval. Do not
  // claim a new fill across overlapping, unresolved reservation windows.
  if (
    ctx.pending.some((x) => x.at > at && x.at <= entry.at) ||
    ledger.positions.some((p) => p.entry_at > at && p.entry_at <= entry.at)
  )
    return { error: 'concurrent native commitment' };
  const recheck = cashAt(ledger, base, entry.at, entry.quote.bestBid, omit, extra);
  if (!pendingAt(ctx, entry.at, omit, recheck) || recheck.held.some((p) => slot(p) === slot(s)))
    return { error: 'occupied at arrival' };
  const buy = s.side === 'long';
  const used = buy ? entry.askUsed : entry.bidUsed;
  const walked = priceExit(entry.book, opposite(s.side), provisional.qty, entry.at, 1000, used);
  if (walked.error || walked.qty !== ticket.qty) return { error: 'arrival size' };
  const price =
    (buy ? Math.max(walked.price, entry.quote.bestAsk) : Math.min(walked.price, entry.quote.bestBid)) *
    (1 + (buy ? 1 : -1) * (stress ? stressMove : 0));
  const size = sizeAt(j, price, Math.min(recheck.wallet, recheck.equity));
  if (
    !size ||
    size.qty !== ticket.qty ||
    size.marginLeverage !== 5 ||
    size.margin + feeFor(price, size.qty, 0.01, policy.paper) > recheck.available + 1e-8 ||
    nativeGeometryError(s.scanner_id, s.side, price, size.sl, size.tp)
  )
    return { error: 'arrival revalidation' };
  const p = openPosition({
    id: s.id,
    scannerId: s.scanner_id,
    scannerName: s.scanner_id,
    tf: s.tf,
    symbol: s.symbol,
    side: s.side,
    signalId: s.id,
    at: entry.at,
    qty: size.qty,
    entryPrice: price,
    contractValue: 0.01,
    sl: size.sl,
    tp: size.tp,
    riskAmount: size.riskAmount,
    leverage: size.leverage,
    marginLeverage: size.marginLeverage,
    maintenanceMarginPct: info.market.maintenanceMarginPct,
    levelsSource: 'script',
    cfg: policy.paper,
    quoted: true,
    bt: false,
  });
  assert(near(p.entryPrice, price));
  const tail = events.slice(atOrAfter(events, entry.at + 1), atOrAfter(events, j.until + delay + 3001));
  const stop = tail.findIndex((e) => e.kind === 'gap');
  const result = replacement(j, stop < 0 ? tail : tail.slice(0, stop), p, stress);
  if (result.error || !p.exitAt || p.exitAt >= snap.end || !continuous(tail, entry.at, p.exitAt))
    return {
      error: 'exit evidence',
      freeze: true,
      detail: {
        entryAt: entry.at,
        intendedExit: j.until,
        exitAt: p.exitAt ?? null,
        cause: result.error ?? (!p.exitAt || p.exitAt >= snap.end ? 'cutoff' : 'depth interruption'),
        gapAt: stop < 0 ? null : tail[stop].at,
      },
    };
  assert(
    near(
      sum(p.fills, (f) => f.pnl - f.fee),
      net(p),
    ) && p.qtyOpen === 0,
  );
  return {
    id: -s.id,
    signal_id: s.id,
    scanner_id: s.scanner_id,
    tf: s.tf,
    side: s.side,
    lev: 5,
    entry_at: p.entryAt,
    entry_price: p.entryPrice,
    qty: size.qty,
    contract_value: 0.01,
    receipts: p.fills,
    entryReady: ready,
    entryExchange: entry.book.exchangeAt,
    entryObserved: entry.book.receivedAt,
    entryUsed: used,
  };
}

export function state(ctx, mode, stress, horizon) {
  const { ledger, base, jobs } = ctx;
  const omit = new Set(),
    extra = [],
    audit = [];
  const reserve = mode === 'firstLong' ? 'shortOnly' : mode;
  let pending = null,
    unresolved = 0;
  for (const raw of jobs) {
    const j = horizon === 'frame' ? { ...raw, until: raw.at + frameMs(raw.s.tf) } : raw;
    const { s, info, at, policy, ticket, native } = j;
    const mark = info.quote.markPrice ?? j.signalPrice;
    assert(mark > 0);
    const b = cashAt(ledger, base, at, mark, omit, extra);
    if (pending && pending.at < at) pending = null;
    if (pending) {
      b.available = Math.max(0, b.available - pending.cash);
      b[pending.side] += pending.cash;
      b.margin += pending.cash;
    }
    const accounted = pendingAt(ctx, at, omit, b);
    const twin = minimumTicket(
      s.side === 'long' ? info.quote.bestBid : info.quote.bestAsk,
      0.01,
      5,
      policy.paper,
    );
    const row = {
      mode,
      stress,
      horizon,
      id: s.id,
      scanner: s.scanner_id,
      tf: s.tf,
      side: s.side,
      at,
      policy: policy.id,
      source: policy.sourceHash,
      action: s.action,
      reason: 'unchanged',
      available: b.available,
      long: b.long,
      short: b.short,
      quote: j.signalPrice,
      leverage: j.leverage,
      minimumQty: ticket?.qty,
      minimumMargin: ticket?.margin,
      minimumFee: ticket?.fee,
      required: ticket?.cash,
      cashGap: ticket ? Math.max(0, ticket.cash - b.available) : null,
      retained: 0,
    };
    audit.push(row);
    // An evidenced purchase without a verifiable exit cannot recycle its
    // collateral into later trades. Never credit a guessed close.
    if (unresolved) {
      row.reason = 'unresolved path';
      row.available = row.long = row.short = row.cashGap = null;
      continue;
    }
    if (!accounted || !ticket || !twin) {
      unresolved++;
      row.reason = 'missing reservation context';
      continue;
    }
    const vote = reserveDecision(reserve, b, s.side, ticket.cash, twin.cash);
    row.retained = vote.retained;
    if (native) {
      if (mode === 'current') continue;
      if (b.held.some((p) => p.id < 0 && slot(p) === slot(s)) || pending?.slot === slot(s)) {
        omit.add(s.id);
        row.reason = 'additional order occupies slot';
      } else if (vote.reason === 'reserve') {
        omit.add(s.id);
        row.reason = 'held for opposite side';
      } else if (vote.reason === 'unfunded' && extra.length) {
        const ref = cashAt(ledger, base, at, mark);
        pendingAt(ctx, at, new Set(), ref);
        if (ref.available > b.available + 1e-8) {
          omit.add(s.id);
          row.reason = 'displaced by new commitment';
        }
      }
      continue;
    }
    if (!capitalRejection(s.action)) continue;
    row.reason = 'capital rejection';
    if (mode === 'current' || !omit.size || vote.reason !== 'fits' || b[s.side] >= b[opposite(s.side)])
      continue;
    if (['shortOnly', 'shortCrowd'].includes(reserve) && s.side !== 'long') continue;
    if (mode === 'firstLong' && b.long > 0) continue;
    if (b.held.some((p) => slot(p) === slot(s))) continue;
    // Only one simulated increment at once. It cannot share another
    // hypothetical fill's depth, resting print or pending reservation.
    if (pending || extra.some((r) => r.receipts.at(-1).at >= at)) continue;
    const actual = cashAt(ledger, base, at, mark);
    if (!pendingAt(ctx, at, new Set(), actual) || actual.available >= ticket.cash - 1e-8) continue;
    if (j.until + policy.paper.latencyMs + stressMs + 3000 > ctx.through) {
      row.reason = 'right censored';
      continue;
    }
    const risk = policy.risk;
    if (
      ctx.snap.halts.some((h) => h.at <= at && (!h.reset_at || at < h.reset_at)) ||
      (risk.perScannerMaxPositions &&
        b.held.filter((x) => x.scanner_id === s.scanner_id).length >= risk.perScannerMaxPositions) ||
      (risk.maxPositionsTotal && b.held.length >= risk.maxPositionsTotal) ||
      (risk.maxPositionsPerSymbol && b.held.length >= risk.maxPositionsPerSymbol) ||
      (b.margin + ticket.margin) * 5 > b.equity * policy.sizing.maxLeverage ||
      b.equity <= base * (1 - risk.maxDailyLossPct / 100)
    ) {
      row.reason = 'risk';
      continue;
    }
    const candidate = simulateOrder(j, b, ctx, stress, omit, extra);
    if (candidate.error) {
      row.reason = candidate.error;
      if (candidate.freeze) unresolved++;
      continue;
    }
    pending = { at: candidate.entry_at, cash: ticket.cash, side: s.side, slot: slot(s) };
    extra.push(candidate);
    row.reason = 'simulated opposite';
  }
  const positions = [
    ...ledger.positions.filter((p) => p.entry_at >= ledger.start && !omit.has(p.signal_id)),
    ...extra,
  ];
  const result = cashAt(ledger, base, ledger.end, ctx.mark, omit, extra);
  const actual = cashAt(ledger, base, ledger.end, ctx.mark);
  const held = positions.filter((p) => !closed(p));
  const deficits = positions.filter((p) => {
    const state = cashAt(ledger, base, p.entry_at + 1, p.entry_price, omit, extra);
    return state.wallet + Math.min(0, state.unrealized) < state.margin - 1e-8;
  }).length;
  const conflicts = extra.filter((p) =>
    [...ledger.positions.filter((q) => !omit.has(q.signal_id)), ...extra].some(
      (q) =>
        q.id !== p.id &&
        slot(q) === slot(p) &&
        p.receipts.at(-1).at >= q.entry_at &&
        (!closed(q) || q.receipts.at(-1).at >= p.entry_at),
    ),
  ).length;
  return {
    mode,
    stress,
    audit,
    positions,
    extra,
    omit,
    unresolved,
    horizon,
    deficits,
    conflicts,
    wallet: result.wallet,
    equity: result.equity,
    equityDelta: result.equity - actual.equity,
    available: result.available,
    held: held.length,
  };
}
function after(p) {
  return sum(p.receipts, (f) => f.pnl - f.fee);
}
function closed(p) {
  return sum(p.receipts, (f) => (f.reason === 'entry' ? f.qty : f.reason === 'funding' ? 0 : -f.qty)) === 0;
}
export function summarize(group, actual, scanner, tf, side) {
  const included = (p) =>
    (scanner === 'All' || p.scanner_id === scanner) &&
    (tf === 'All' || tf === p.tf) &&
    (side === 'All' || side === p.side);
  const all = group.positions.filter(included),
    done = all.filter(closed),
    newDone = done.filter((p) => p.id < 0);
  const lost = actual.positions.filter((p) => included(p) && group.omit.has(p.signal_id));
  const wins = done.filter((p) => after(p) > 0).length;
  const rows = group.audit.filter((a) => included({ scanner_id: a.scanner, tf: a.tf, side: a.side }));
  const complete = !(group.unresolved || group.deficits || group.conflicts);
  return {
    mode: group.mode,
    stress: group.stress,
    horizon: group.horizon,
    complete,
    scanner,
    tf,
    side,
    signals: rows.length,
    recordedCapacityRejects: rows.filter((x) => capitalRejection(x.action)).length,
    recordedLongRejects: rows.filter((x) => x.side === 'long' && capitalRejection(x.action)).length,
    fills: all.length,
    closed: done.length,
    open: all.length - done.length,
    wins,
    WR: complete && done.length ? (100 * wins) / done.length : null,
    net: complete && done.length ? sum(done, after) : null,
    fees: done.length ? sum(done, (p) => sum(p.receipts, (f) => f.fee)) : null,
    SL: done.filter((p) => p.receipts.at(-1).reason === 'sl').length,
    newlyFunded: newDone.length,
    newWins: newDone.filter((p) => after(p) > 0).length,
    newNet: sum(newDone, after),
    displaced: lost.length,
    displacedOpen: lost.filter((p) => !closed(p)).length,
    displacedWins: lost.filter((p) => closed(p) && after(p) > 0).length,
    displacedNet: sum(lost.filter(closed), after),
    unverifiedExits: rows.filter((x) => x.reason === 'exit evidence').length,
  };
}

export async function loadMarginWindow(dir, study) {
  const file = (n) => readFileSync(join(dir, n)),
    read = (b) => JSON.parse(gunzipSync(b));
  const snap = read(file('supplement.gz')),
    ledger = read(file('ledger.gz'));
  const bytes = readFileSync(join(study, 'controls.gz')),
    data = read(bytes);
  const controls = loadControls(data);
  assert(controls.length === data.positions.length && controls.every((v) => v.cell.verified));
  assert(ledger.receipts.length > 0 && data.assigned.length > 0);
  const opening = snap.equity.findLast((e) => e.at <= ledger.start);
  const base = controls[0].cfg.initialEquity + opening.realized;
  assert(ledger.start - opening.at < 120000);
  const signals = jobsFor(data, snap, ledger, controls);
  const events = [];
  const src = createReadStream(join(study, 'events.gz')),
    unzip = createGunzip();
  src.on('error', (e) => unzip.destroy(e));
  let header,
    tail,
    last = 0;
  for await (const line of createInterface({ input: src.pipe(unzip), crlfDelay: Infinity })) {
    const e = JSON.parse(line);
    if (!header) {
      assert(e.kind === 'start' && e.controls === identity(bytes));
      header = e;
      continue;
    }
    assert(!tail && e.at >= last);
    last = e.at;
    if (e.kind === 'end') {
      tail = e;
      continue;
    }
    events.push(e);
  }
  assert(
    tail &&
      tail.stats.ticks === events.filter((e) => e.kind === 'trade').length &&
      tail.stats.books === events.filter((e) => e.kind === 'book').length,
  );
  const mark = events.findLast((e) => e.kind === 'book').book.bids[0].price;
  const ctx = { ...signals, base, events, through: header.through, mark, data, snap, ledger };
  const closing = cashAt(ledger, base, ledger.end, mark);
  assert(near(closing.wallet, controls[0].cfg.initialEquity + snap.equity.at(-1).realized));
  let reconciled = 0;
  for (const r of ledger.receipts) {
    const a = JSON.parse(r.cash),
      b = cashAt(ledger, base, r.at, mark);
    if (near(a.wallet, b.wallet) && near(a.openMargin, b.margin)) reconciled++;
  }
  for (const { cell } of controls) {
    const p = ledger.positions.find((p) => p.id === cell.id);
    assert(closed(p) && near(after(p), cell.actual));
  }
  return { ...ctx, reconciled };
}
export async function study(dir, tape, out) {
  const ctx = await loadMarginWindow(dir, tape);
  assert.equal(ctx.reconciled, ctx.ledger.receipts.length);
  const groups = [
    state(ctx, 'current', false, 'observed'),
    ...modes
      .slice(1)
      .flatMap((mode) =>
        ['15m', 'frame'].flatMap((horizon) => [
          state(ctx, mode, false, horizon),
          state(ctx, mode, true, horizon),
        ]),
      ),
  ];
  const actual = groups[0];
  const summary = [],
    totals = [],
    receipts = [];
  for (const g of groups) {
    for (const [scanner, tf] of [
      ['All', 'All'],
      ...['1m', '3m', '5m', '15m', '30m'].map((tf) => ['All', tf]),
      ...ctx.data.assigned,
    ]) {
      for (const side of ['All', 'long', 'short']) summary.push(summarize(g, actual, scanner, tf, side));
    }
    totals.push({
      ...summarize(g, actual, 'All', 'All', 'All'),
      collateralDeficits: g.deficits,
      slotConflicts: g.conflicts,
      endingWallet: g.unresolved ? null : g.wallet,
      endingEquity: g.unresolved ? null : g.equity,
      equityDelta: g.unresolved ? null : g.equityDelta,
      available: g.unresolved ? null : g.available,
      reviewReady: false,
    });
    for (const p of g.extra)
      for (const f of p.receipts)
        receipts.push({
          mode: g.mode,
          stress: g.stress,
          horizon: g.horizon,
          signalId: p.signal_id,
          scanner: p.scanner_id,
          tf: p.tf,
          side: p.side,
          at: f.at,
          price: f.price,
          qty: f.qty,
          reason: f.reason,
          fee: f.fee,
          pnl: f.pnl,
          waived: f.feeWaived,
          feeDiscount: f.feeDiscount ?? 0,
          ready: p.entryReady,
          entryExchange: p.entryExchange,
          entryReceived: p.entryObserved,
        });
  }
  const scanRows = summary
    .filter((r) => r.mode === 'current' && r.side === 'All')
    .map((r) => {
      const other = summary.filter(
        (x) => x.scanner === r.scanner && x.tf === r.tf && x.side === r.side && x.mode === 'shortOnly',
      );
      const first = summary.filter(
        (x) =>
          x.scanner === r.scanner &&
          x.tf === r.tf &&
          x.side === r.side &&
          x.mode === 'firstLong' &&
          x.horizon === '15m',
      );
      const targeted = first.find((x) => !x.stress),
        targetedStress = first.find((x) => x.stress);
      const normal = other.find((x) => !x.stress && x.horizon === '15m');
      const stress = other.find((x) => x.stress && x.horizon === '15m');
      const frame = other.find((x) => !x.stress && x.horizon === 'frame');
      const frameStress = other.find((x) => x.stress && x.horizon === 'frame');
      const rejects = actual.audit.filter(
        (x) =>
          capitalRejection(x.action) &&
          (r.scanner === 'All' || r.scanner === x.scanner) &&
          (r.tf === 'All' || r.tf === x.tf),
      );
      return {
        scanner: r.scanner,
        tf: r.tf,
        signals: r.signals,
        rejectedCapital: rejects.length,
        longCapitalRejects: r.recordedLongRejects,
        longsBlockedAllShort: rejects.filter((x) => x.side === 'long' && x.long === 0 && x.short > 0).length,
        longsBlockedMixed: rejects.filter((x) => x.side === 'long' && x.long > 0 && x.short > 0).length,
        belowMinimumCash: rejects.filter((x) => x.cashGap > 1e-8).length,
        recordedClosed: r.closed,
        recordedOpen: r.open,
        recordedWins: r.wins,
        recordedWR: r.WR,
        recordedFees: r.fees,
        recordedNet: r.net,
        reserveComplete: normal.complete,
        reserveClosed: normal.closed,
        reserveWins: normal.wins,
        reserveWR: normal.WR,
        reserveNet: normal.net,
        extraLongs: normal.newlyFunded,
        extraLongWins: normal.newWins,
        extraLongNet: normal.newNet,
        displaced: normal.displaced,
        displacedOpen: normal.displacedOpen,
        displacedWinners: normal.displacedWins,
        stressComplete: stress.complete,
        stressClosed: stress.closed,
        stressWR: stress.WR,
        stressNet: stress.net,
        frameComplete: frame.complete,
        frameWR: frame.WR,
        frameNet: frame.net,
        frameStressComplete: frameStress.complete,
        frameStressWR: frameStress.WR,
        frameStressNet: frameStress.net,
        firstLongComplete: targeted.complete,
        firstLongClosed: targeted.closed,
        firstLongWR: targeted.WR,
        firstLongNet: targeted.net,
        firstLongExtras: targeted.newlyFunded,
        firstLongExtraWins: targeted.newWins,
        firstLongExtraNet: targeted.newNet,
        firstLongStressWR: targetedStress.WR,
        firstLongStressNet: targetedStress.net,
      };
    });
  assert.equal(scanRows.length, 6 + ctx.data.assigned.length);
  const status = {
    start: ctx.ledger.start,
    end: ctx.ledger.end,
    tapeThrough: ctx.through,
    openingWallet: ctx.base,
    controlsSHA256: identity(readFileSync(join(tape, 'controls.gz'))),
    ledgerSHA256: identity(readFileSync(join(dir, 'ledger.gz'))),
    supplementSHA256: identity(readFileSync(join(dir, 'supplement.gz'))),
    carrying: ctx.ledger.positions.filter((p) => p.entry_at < ctx.ledger.start).length,
    mark: ctx.mark,
    accountSnapshots: ctx.ledger.receipts.length,
    reconciled: ctx.reconciled,
    assignments: ctx.data.assigned.length,
    signals: actual.audit.length,
    reviewReady: false,
    action: 'keep-current',
  };
  mkdirSync(out, { recursive: true, mode: 0o700 });
  csv(join(out, 'scanner-timeframes.csv'), scanRows);
  csv(join(out, 'results.csv'), summary);
  csv(join(out, 'totals.csv'), totals);
  csv(
    join(out, 'decisions.csv'),
    groups.flatMap((g) => g.audit),
  );
  csv(join(out, 'hypothetical.csv'), receipts);
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(status, null, 2) + '\n', { mode: 0o600 });
  return status;
}
if (import.meta.main) console.log(await study(...process.argv.slice(2)));
