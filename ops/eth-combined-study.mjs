// Matched-control study. Replay the same accepted signals and account capacity.
// Do not reopen a side early or credit hypothetical replacement orders.
import assert from 'node:assert/strict';
import { readFileSync, createReadStream } from 'node:fs';
import { createGunzip, gunzipSync } from 'node:zlib';
import { createInterface } from 'node:readline';
import {
  ExitConfirmation,
  confirmationRules,
  isConfirmation,
} from '../server/src/research/ethExitConfirmation.ts';
import { EntryProbe, isEntryTrial, trialKeys } from '../server/src/research/ethEntryTrials.ts';
import { economicFills, fillExit } from '../server/src/paper/logic.ts';
import { priceExit } from '../server/src/paper/exitExecution.ts';
import { depthBookKey } from '../server/src/paper/depthLiquidity.ts';
import { loadControls, sign, near, fresh, applyFunding } from './eth-exit-controls.mjs';
import { attachPlans, fiveRules, planFor, protect as protectPeak } from './eth-five.mjs';
import { exitRules, bindArrivals, giveback } from './eth-runner.mjs';
import { projected, settle } from './eth-exit-study.mjs';
import { identity } from './eth-momentum-tape.mjs';
import { createRun, eligible, onPrint, settleOriginal, stressMs } from './eth-momentum.mjs';
import {
  contextAt,
  coverage,
  early,
  install,
  management,
  retreat,
  strategies,
  frameMs,
} from './eth-combined.mjs';

function prepare(item, data, candles) {
  const { p, cell, cfg } = item;
  assert(
    cell.verified &&
      cell.model === 'coordinated-depth-v1' &&
      cfg.ethScannerPaper.independentSides &&
      p.status === 'closed' &&
      p.exitReason !== 'manual',
    'Require independent, reconciled ETH Paper controls',
  );
  const signal = data.signals.find((s) => s.position_id === p.id && s.action === 'opened');
  const decisions = data.decisions.filter((d) => d.signal_id === signal?.id);
  assert(signal && decisions.length === 1);
  const d = decisions[0],
    depth = JSON.parse(data.entry_fill_evidence.find((r) => r.position_id === p.id).depth);
  assert(
    d.policy === cell.policy &&
      signal.side === p.side &&
      signal.scanner_id === cell.scanner &&
      signal.tf === p.tf &&
      signal.at <= d.at &&
      d.at <= depth.readyAt &&
      signal.bar_time + frameMs(p.tf) <= d.at,
  );
  const pending = { ...d, signal: signal.price, targets: JSON.parse(d.targets), ready: depth.readyAt };
  cell.context = contextAt(candles, p.tf, p.side, d.at);
  cell.closeAt = signal.bar_time + frameMs(p.tf);
  cell.ready = depth.readyAt;
  return control(item, pending);
}

function control(item, pending) {
  const { p, cell, cfg, market } = item;
  assert(
    cell.verified &&
      cell.model === 'coordinated-depth-v1' &&
      p.status === 'closed' &&
      p.exitReason !== 'manual',
  );
  const until = Math.min(
    ...[...market.values()].map((m) => m.trigger),
    ...p.fills.filter((f) => f.reason !== 'entry' && f.reason !== 'funding').map((f) => f.at),
  );
  assert(until >= p.entryAt && near(settleOriginal({ x: fresh(p), events: [] }, item), cell.actual));
  cell.fees = p.fees;
  cell.results = {};
  cell.partialEligible = eligible(p) && !cfg.breakEvenAfterTp1;
  return { item, pending, until, amend: 0, cursor: 1, stop: p.slOriginal, last: p.entryAt };
}

export function start(s, strategy, stressed) {
  const { p, cell } = s.item;
  const five = fiveRules.includes(strategy) ? planFor(cell, strategy) : null;
  const trial = five?.probe ?? strategy;
  const probe = isEntryTrial(trial)
    ? new EntryProbe(
        {
          ...s.pending,
          ready: s.pending.ready + (stressed ? stressMs : 0),
          scanner: cell.scanner,
          side: p.side,
        },
        trial,
      )
    : undefined;
  const unified = ['fixed', 'runner', 'combined'].includes(strategy);
  const partial =
    !!five?.legs || ((unified || ['partial', 'managed'].includes(strategy)) && cell.partialEligible);
  const confirmation = isConfirmation(strategy)
    ? new ExitConfirmation(
        {
          entry: p.entryPrice,
          entryAt: p.entryAt,
          side: p.side,
          initialStop: p.slOriginal,
          firstTarget: p.tp[0],
          secondTarget: p.tp[1],
          unitsPerRisk: (p.qty * p.contractValue) / p.riskAmount,
        },
        strategy,
      )
    : undefined;
  const fullRunner = Object.hasOwn(exitRules, strategy);
  const protect =
    fullRunner || !!five?.arm || !!confirmation || unified || ['retreat', 'managed'].includes(strategy);
  const run = partial ? createRun(p, 'all', stressed) : { x: fresh(p), events: [], stressed };
  const plan =
    five ??
    (confirmation ? undefined : management(p.qty, strategy === 'fixed' ? 'neutral' : cell.context.direction));
  if (partial) {
    run.remaining = plan.legs.slice(0, 2);
    run.runner = plan.legs[2];
    assert(run.runner > 0 && plan.legs.reduce((a, b) => a + b, 0) === p.qty);
  }
  return Object.assign(run, {
    strategy,
    confirmation,
    five,
    fullRunner,
    partial,
    protect,
    probe,
    fast: !!probe || strategy === 'entry' || unified,
    plan,
    clock: stressed ? 'stress' : 'base',
    state: {},
  });
}

function advance(s, at) {
  const {
    item: { p, stops },
    runs,
  } = s;
  // The cursor walks fills in the order they took effect, not the order funding was appended.
  const fills = (s.fills ??= economicFills(p.fills, p.entryAt));
  while (fills[s.cursor]?.at <= at) {
    const f = fills[s.cursor++];
    assert(f.reason === 'funding');
    if (s.native) applyFunding(s.native, f, p.qty);
    for (const r of runs) if (!r.exit) applyFunding(r.x, f, p.qty);
  }
  while (stops[s.amend]?.active_at <= at) s.stop = stops[s.amend++].stop;
}

// One budget per hypothesis on both sides of a book. A buy consumes the
// same ask levels as a simultaneous short exit. Original receipts spend first.
function bookIds(e, r, side) {
  const observation = side + '/' + (e.depthKey ??= depthBookKey(e.book));
  return [observation, [r.strategy, r.clock, observation].join('/')];
}
function available(e, r, side, usage) {
  const [key, bucket] = bookIds(e, r, side);
  const reserved = side === 'long' ? e.bidUsed : e.askUsed;
  assert(Number.isSafeInteger(reserved) && reserved >= 0);
  if (!usage.has(key)) usage.set(key, reserved);
  return { bucket, used: usage.get(bucket) ?? reserved };
}

function beforeEntry(s, r, e, usage) {
  if (!r.fast || r.error) return;
  const { p } = s.item,
    dir = sign(p);
  if (r.early) {
    // The recorded exit clock is held fixed. Do not assume an intervening
    // protective stop or target would have stayed untouched.
    const crossed = (mark) => dir * (mark - p.slOriginal) <= 0 || dir * (mark - p.tp[0]) >= 0;
    if (e.kind === 'gap' || e.at - r.earlyLast > 3000) r.error = 'Early depth gap';
    else if (e.kind === 'trade' && e.trade.timeMs >= r.early.at && crossed(e.trade.price))
      r.error = 'Level before native entry';
    else if (e.kind === 'book' && e.book.exchangeAt >= r.early.at) {
      const q = priceExit(e.book, p.side, p.qty, e.at, 1000, dir > 0 ? e.bidUsed : e.askUsed);
      if (q.qty === p.qty && !q.error) {
        r.earlyLast = e.at;
        if (crossed(q.price)) r.error = 'Level before native entry';
      }
    }
    return;
  }
  if (e.kind === 'gap' && r.probe) r.probe.reset();
  if (e.kind !== 'book') return;
  const { bucket, used } = available(e, r, dir > 0 ? 'short' : 'long', usage);
  const fill = early(s.item, s.pending, e, used, r.stressed);
  if (r.probe) {
    const b = e.book;
    const bid = b.bids.reduce((a, v) => (v.price > a.price ? v : a)),
      ask = b.asks.reduce((a, v) => (v.price < a.price ? v : a));
    const take = r.probe.sample(
      {
        at: e.at,
        received: b.receivedAt,
        exchange: b.exchangeAt,
        bid: bid.price,
        ask: ask.price,
        bidSize: bid.size,
        askSize: ask.size,
      },
      fill?.px,
    );
    if (!take) return;
  }
  if (!fill) return;
  usage.set(bucket, used + p.qty);
  install(r, fill);
  r.earlyLast = e.at;
  if (Math.floor(fill.at / 28800000) !== Math.floor(p.entryAt / 28800000))
    r.error = 'Funding before native entry';
}

export function observe(s, r, e, usage, prints) {
  if (r.exit || r.error || r.runnerTake || (r.gap && r.strategy !== 'entry')) return;
  const { x, strategy, clock } = r,
    { item } = s,
    { p, cfg } = item;
  if (e.at < p.entryAt) return beforeEntry(s, r, e, usage);
  x.sl = s.stop;
  if (r.guard) {
    if ((r.five || r.fullRunner) && r.guard.position.sl !== s.stop) {
      r.error = 'Stop amended while protecting runner';
      return;
    }
    if (e.kind === 'book') {
      available(e, r, p.side, usage);
      settle(r.guard, { item, x }, e.book, e.at, usage, r.stressed);
      const receipt = r.guard[clock];
      r.error = r.guard.error;
      // Check the actual book before synthetic stress slippage. An already
      // crossed native stop cannot be replaced by an experimental exit.
      if (r.fullRunner && receipt) {
        const actual = priceExit(e.book, p.side, p.qty, e.at, 1000, receipt.used);
        if (actual.qty !== p.qty || actual.error || sign(p) * (actual.price - s.stop) <= 0) {
          r.error = 'Native stop conflict at runner fill';
          return;
        }
      }
      if (r.five && receipt && sign(p) * (receipt.price - s.stop) <= 0) {
        r.error = 'Native stop conflict at protective fill';
        return;
      }
      if (receipt && receipt.qty < x.qtyOpen) {
        // Exploratory alternative. Bank a clip and leave the remaining
        // contracts with their original scanner protection. Never add size.
        const fill = fillExit(x, receipt.price, receipt.qty, 'be', receipt.at, cfg, 'depth');
        assert(fill.qty === receipt.qty && near(fill.fee, receipt.fee));
        r.runnerTake = receipt;
        r.guard = null;
      } else r.exit = receipt;
    }
    return;
  }
  if (e.kind === 'trade' && r.confirmation) {
    if (e.trade.qty > 0 && e.trade.timeKnown !== false)
      r.confirmation.observeTrade(e.trade.price, e.trade.timeMs, e.at);
    return;
  }
  if (e.kind === 'trade' && r.partial) {
    const id = strategy + '/' + clock;
    const left = prints.get(id) ?? e.trade.qty - e.reserved;
    assert(Number.isSafeInteger(left) && left >= 0 && left <= e.trade.qty);
    const n = onPrint(r, item, e.trade, e.at, left, s.stop);
    prints.set(id, left - n);
    return;
  }
  if (e.kind !== 'book' || !r.protect || e.book.exchangeAt < p.entryAt) return;
  const { used } = available(e, r, p.side, usage);
  const q = priceExit(e.book, p.side, x.qtyOpen, e.at, 1000, used);
  if (q.error || q.qty !== x.qtyOpen || sign(p) * (q.price - s.stop) <= 0) {
    if (r.fullRunner) r.state.previous = null;
    return;
  }
  const ready = e.at + cfg.latencyMs + (r.stressed ? stressMs : 0);
  const mark = projected(x, q.price, ready, cfg) / x.riskAmount;
  if (r.fullRunner) {
    r.triggerEvidence = giveback(r.state, strategy, {
      side: p.side,
      at: e.at,
      exchange: e.book.exchangeAt,
      netR: mark,
      price: q.price,
      stop: s.stop,
      bid: Math.max(...e.book.bids.map((l) => l.price)),
      ask: Math.min(...e.book.asks.map((l) => l.price)),
    });
    if (!r.triggerEvidence) return;
  }
  if (r.confirmation) {
    // priceExit already validated the quotes. Do not depend on level ordering.
    const bid = e.book.bids.reduce((a, b) => (a.price > b.price ? a : b));
    const ask = e.book.asks.reduce((a, b) => (a.price < b.price ? a : b));
    r.triggerEvidence = r.confirmation.observe({
      bid: bid.price,
      ask: ask.price,
      bidSize: bid.size,
      askSize: ask.size,
      at: e.at,
      receivedAt: e.book.receivedAt,
      exchangeAt: e.book.exchangeAt,
      price: q.price,
      netR: mark,
      stop: s.stop,
      stopNetR: projected(x, s.stop, ready, cfg) / x.riskAmount,
    });
    if (!r.triggerEvidence) return;
  }
  const triggered = r.five
    ? protectPeak(r.state, r.five, { exchange: e.book.exchangeAt, netR: mark, qty: x.qtyOpen, stop: s.stop })
    : r.fullRunner || r.confirmation || retreat(r.state, r.plan, e.book.exchangeAt, mark);
  if (triggered) {
    const position = structuredClone(x);
    if (r.five) {
      r.triggerEvidence = {
        at: e.at,
        exchange: e.book.exchangeAt,
        peak: r.state.peak,
        netR: mark,
        stop: s.stop,
        qty: x.qtyOpen,
      };
      // After a partial, only the original runner remains guaranteed to the scanner.
      position.qtyOpen = Math.min(position.qtyOpen - 1, Math.ceil(position.qtyOpen / 2));
    } else if (strategy === 'runner' && position.qtyOpen > 1)
      position.qtyOpen = Math.ceil(position.qtyOpen / 2);
    r.guard = { key: strategy, trigger: e.at, position };
  }
}

function finish(s) {
  const {
    item: { cell, p },
    until,
  } = s;
  for (const r of s.runs) {
    const results = (cell.results[r.strategy] ??= {});
    const error =
      r.error ??
      (r.guard && !r.exit ? 'Native action before confirmed retreat' : null) ??
      (r.early && p.entryAt - r.earlyLast > 3000 ? 'Missing depth into native entry' : null) ??
      (r.strategy !== 'entry' && ((!r.exit && until - s.last > 3000) || r.gap) ? 'Interrupted depth' : null);
    if (error) {
      results[r.clock] = { error };
      continue;
    }
    const clips = r.events.length;
    const changed = !!(r.early || r.exit || clips || r.runnerTake);
    const value = r.exit?.net ?? settleOriginal(r, s.item, s.cursor);
    assert(Number.isFinite(value));
    if (!changed) assert(near(value, cell.actual), 'Unchanged path differs from ledger');
    results[r.clock] = {
      value,
      ...(r.five ? { plan: r.five, exits: r.events.slice(clips) } : {}),
      changed,
      clips,
      early: r.early,
      retreat: r.exit,
      triggerEvidence: r.triggerEvidence,
      runnerTake: r.runnerTake,
      fees: r.x.fees + (r.exit?.fee ?? 0),
      terminal: r.exit?.at ?? r.x.exitAt,
      stopped: !r.exit && r.x.exitReason === 'sl',
      takes: r.events.slice(0, clips),
    };
  }
}

// Descriptive readings on the native path. Never passed to an entry probe.
function samplePath(s, e) {
  const { p, cell, cfg } = s.item;
  if (e.kind !== 'book' || e.book.exchangeAt < p.entryAt) return;
  const q = priceExit(e.book, p.side, p.qty, e.at, 1000, p.side === 'long' ? e.bidUsed : e.askUsed);
  if (q.qty !== p.qty || q.error) return;
  const path = cell.path;
  const net = projected(s.native, q.price, e.at + cfg.latencyMs, cfg);
  path.books++;
  if (path.bestNet == null || net > path.bestNet) {
    path.bestNet = net;
    path.bestAt = e.at;
  }
  if (path.worstNet == null || net < path.worstNet) path.worstNet = net;
  if (p.tp[0] && sign(p) * (q.price - p.tp[0]) >= 0) path.beyondFirst = true;
}
export async function replay(bytes, candles, stream, mode = 'combined') {
  assert(['combined', 'confirmation', 'archive', 'entries', 'five', 'runners', 'firstFrame'].includes(mode));
  const archive = mode === 'archive';
  const runners = mode === 'runners' || mode === 'firstFrame';
  const rules = runners
    ? Object.keys(exitRules)
    : mode === 'five'
      ? fiveRules
      : mode === 'entries'
        ? [...trialKeys, 'earned-turn', 'earned-flow']
        : archive
          ? confirmationRules
          : mode === 'confirmation'
            ? ['combined', 'retreat', ...confirmationRules]
            : strategies;
  const data = JSON.parse(gunzipSync(bytes)),
    controls = loadControls(data);
  assert(controls.length && controls.length === data.positions.length);
  // Older one-way policies are a separate falsification set, never a
  // source of evidence for independent slots or an input to calibration.
  const items = archive ? controls.filter((i) => i.p.status === 'closed') : controls;
  const queue = items
    .map((i) => (archive ? control(i, { ready: i.p.entryAt }) : prepare(i, data, candles)))
    .sort((a, b) => a.pending.ready - b.pending.ready || a.item.p.id - b.item.p.id);
  if (mode === 'five') attachPlans(data, queue);
  if (runners) bindArrivals(data, queue);
  // Separate experiment with a fixed horizon known at entry. Any exit request
  // still awaiting depth at expiry remains unverified. The original audited
  // fills settle the rest of the trade, without estimating a price at expiry.
  if (mode === 'firstFrame')
    for (const s of queue) {
      const { p, cell } = s.item;
      cell.watchUntil = p.entryAt + frameMs(p.tf);
      s.until = Math.min(s.until, cell.watchUntil);
    }
  const first = data.start ?? controls[0].p.entryAt,
    through = Math.max(...controls.map((i) => i.p.exitAt ?? 0));
  const active = new Set(),
    usage = new Map();
  let last = 0,
    index = 0,
    header,
    stats;
  const observed = { books: 0, ticks: 0 };
  for await (const line of stream) {
    const e = JSON.parse(line);
    if (!header) {
      assert(
        e.kind === 'start' && e.controls === identity(bytes) && first === e.first && through === e.through,
      );
      header = e;
      continue;
    }
    assert(!stats && Number.isSafeInteger(e.at) && e.at >= last);
    last = e.at;
    if (e.kind === 'end') {
      stats = e.stats;
      continue;
    }
    assert(['trade', 'book', 'gap'].includes(e.kind));
    if (e.kind === 'trade') observed.ticks++;
    if (e.kind === 'book') observed.books++;
    while (queue[index]?.pending.ready <= e.at) {
      const s = queue[index++];
      if (mode === 'entries' || mode === 'five') {
        s.item.cell.path = { books: 0, bestNet: null, worstNet: null, beyondFirst: false };
        s.native = fresh(s.item.p);
      }
      s.runs = rules.flatMap((k) => [start(s, k, false), start(s, k, true)]);
      active.add(s);
    }
    const prints = new Map();
    for (const s of active) {
      const { p } = s.item;
      if (e.at >= s.until) {
        finish(s);
        active.delete(s);
        continue;
      }
      if (e.at >= p.entryAt) {
        if (e.kind === 'gap' || e.at - s.last > 3000) for (const r of s.runs) if (!r.exit) r.gap = true;
        if (
          e.kind === 'book' &&
          e.book.exchangeAt >= p.entryAt &&
          priceExit(e.book, p.side, p.qty, e.at, 1000).qty === p.qty
        )
          s.last = e.at;
        advance(s, e.at);
        if (s.native) samplePath(s, e);
      }
      for (const r of s.runs) observe(s, r, e, usage, prints);
    }
  }
  assert(
    stats &&
      last >= through &&
      observed.books === stats.books &&
      observed.ticks === stats.ticks &&
      index === items.length,
    'Incomplete or mismatched replay tape',
  );
  for (const s of active) finish(s);
  if (archive)
    return {
      mode,
      start: first,
      cutoff: data.cutoff,
      stats,
      promotionEligible: false,
      assigned: data.assigned,
      unfinished:
        data.unfinished ?? controls.filter((i) => i.p.status !== 'closed').map((i) => ({ id: i.p.id })),
      cells: items.map((i) => i.cell),
    };
  const schedule = coverage(data);
  assert(schedule.reduce((a, b) => a + b.signals, 0) === data.signals.length, 'Scanner assignment changed');
  return {
    ...(mode === 'five' || runners ? { mode, controls: identity(bytes) } : {}),
    start: data.start,
    cutoff: data.cutoff,
    stats,
    promotionEligible: false,
    unfinished: data.unfinished,
    schedule,
    cells: items.map((i) => i.cell),
  };
}
if (import.meta.main) {
  const dir = process.argv[2],
    mode = process.argv[3] ?? 'combined';
  const bytes = readFileSync(dir + '/controls.gz');
  const candles =
    mode === 'archive'
      ? []
      : gunzipSync(readFileSync(dir + '/candles.gz'))
          .toString()
          .trim()
          .split('\n')
          .map((x) => JSON.parse(x));
  const input = createReadStream(dir + '/events.gz'),
    gunzip = createGunzip();
  input.on('error', (e) => gunzip.destroy(e));
  const stream = createInterface({ input: input.pipe(gunzip), crlfDelay: Infinity });
  console.log(JSON.stringify(await replay(bytes, candles, stream, mode)));
}
