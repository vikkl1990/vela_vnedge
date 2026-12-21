// Frozen ETH Paper experiments. The entry check receives the intended quantity
// and the original arrival book, never the exit, winner label or eventual path.
import assert from 'node:assert/strict';
import { priceExit } from '../server/src/paper/exitExecution.ts';

export const exitRules = Object.freeze({
  hold1: { arm: 1, keep: 0.45 },
  hold2: { arm: 2, keep: 0.6 },
  failure: { arm: 1, keep: 0.45, ceiling: 0.25 },
});
const direction = (side) => (side === 'long' ? 1 : -1);

export function limits(side, signal, stop, tick) {
  const dir = direction(side);
  const distance = dir * (signal - stop);
  if (
    !['long', 'short'].includes(side) ||
    ![signal, stop, tick].every((x) => Number.isFinite(x) && x > 0) ||
    !(distance > 0)
  )
    return null;
  // Round inward to a valid exchange tick. One tick of tolerance handles
  // scanner levels between ticks and avoids requiring price improvement.
  const boundary = signal + dir * Math.max(tick, distance * 0.1);
  return {
    side,
    signal,
    distance,
    cap: Number((dir * Math.floor((dir * boundary) / tick + 1e-9) * tick).toFixed(10)),
    invalid: signal - dir * distance * 0.25,
  };
}

export function arrival(plan, qty, book, quote, at, ready) {
  if (!plan) return { status: 'missing plan' };
  const { side, cap, invalid } = plan;
  const dir = direction(side);
  const quoteSide = dir > 0 ? quote.ask : quote.bid;
  if (
    !Number.isSafeInteger(ready) ||
    ready <= 0 ||
    !Number.isSafeInteger(at) ||
    at < ready ||
    !book ||
    book.readyAt !== ready ||
    book.side !== side ||
    book.requestedQty !== qty ||
    !(quote.ask >= quote.bid && quote.bid > 0 && Number.isFinite(quote.ask)) ||
    ![quote.quote_at, quote.quote_exchange_at, book.receivedAt, book.exchangeAt].every(
      (t) => Number.isSafeInteger(t) && t >= ready && t <= at && at - t <= 1000,
    )
  )
    return { status: 'unverified clock' };
  const consumed = book.consumedQty ?? 0;
  assert(Number.isSafeInteger(consumed) && consumed >= 0);
  const walk = priceExit(book, dir > 0 ? 'short' : 'long', qty, at, 1000, consumed);
  if (walk.error || walk.qty !== qty) return { status: 'incomplete depth' };
  const levels = dir > 0 ? book.asks : book.bids;
  const within = levels.filter((l) => dir * (l.price - cap) <= 1e-8).reduce((n, l) => n + l.size, 0);
  const chase = dir * (quoteSide - cap) > 1e-8 || within < consumed + qty;
  // A move towards the stop must be confirmed by both the independent quote
  // and executable depth. A cheap fill on just one source does not suffice.
  const faded = dir * (quoteSide - invalid) <= 1e-8 && dir * (walk.price - invalid) <= 1e-8;
  return { status: 'checked', cap, invalid, chase, faded, price: walk.price, quote: quoteSide, at };
}

// Separate from a marketable limit at arrival. This can only withdraw a
// setup before submitting it. It does not create an earlier or better fill.
export function preflight(plan, d) {
  if (
    !plan ||
    !(Number.isSafeInteger(d.at) && d.at > 0) ||
    !(d.ask > d.bid && d.bid > 0 && Number.isFinite(d.ask)) ||
    ![d.exchange_at, d.quote_at].every((t) => Number.isSafeInteger(t) && t <= d.at && d.at - t <= 1000)
  )
    return { status: 'unverified quote' };
  const dir = direction(plan.side);
  const quote = dir > 0 ? d.ask : d.bid;
  return {
    status: 'checked',
    quote,
    chase: dir * (quote - plan.cap) > 1e-8,
    faded: dir * (quote - plan.invalid) <= 1e-8,
  };
}
// A setup reversal must worsen between distinct quote clocks.
// The last quote is the one observed on revalidation before the native fill.
// This rule changes no fill price or quantity, and never treats a quote as depth.
export function persistentFade(plan, d, q, ready, at) {
  const first = preflight(plan, d);
  const last = preflight(plan, { ...q, at, exchange_at: q.quote_exchange_at });
  if (
    first.status !== 'checked' ||
    last.status !== 'checked' ||
    d.at > ready ||
    !Number.isSafeInteger(ready) ||
    !Number.isSafeInteger(at) ||
    q.quote_at < ready ||
    q.quote_exchange_at < ready ||
    q.quote_at <= d.quote_at ||
    q.quote_exchange_at <= d.exchange_at
  )
    return { status: 'missing fresh quote pair' };
  const worse = direction(plan.side) * (last.quote - first.quote) < -1e-8;
  return {
    status: 'checked',
    faded: first.faded && last.faded && worse,
    initial: first.quote,
    final: last.quote,
  };
}
export function bindArrivals(data, queue) {
  const depths = new Map(data.entry_fill_evidence.map((e) => [e.position_id, e]));
  const quotes = new Map(data.entry_execution.map((e) => [e.position_id, e]));
  for (const {
    item: { cell, p },
    pending,
  } of queue) {
    const e = depths.get(p.id),
      q = quotes.get(p.id);
    assert(e.order_id === p.fills[0].orderId && e.qty === p.qty && e.at === p.entryAt && q.entry_at === e.at);
    const plan = limits(p.side, pending.signal, pending.stop, pending.tick);
    cell.preflight = preflight(plan, pending);
    cell.pair = persistentFade(plan, pending, q, pending.ready, e.at);
    cell.arrival = arrival(plan, p.qty, JSON.parse(e.depth), q, e.at, pending.ready);
    cell.signalId = pending.signal_id;
    cell.decisionAt = pending.at;
    cell.readyAt = pending.ready;
    cell.qty = p.qty;
  }
}

// A strong move earns room to run. Neither the first profitable tick nor an
// arming threshold is an exit. Require two falling executable observations
// over at least two seconds and confirmation from the midpoint.
export function giveback(state, rule, sample) {
  const spec = exitRules[rule];
  assert(spec);
  const { side, price, netR, exchange, at, bid, ask, stop } = sample;
  const dir = direction(side);
  if (
    !['long', 'short'].includes(side) ||
    !Number.isFinite(netR) ||
    ![bid, ask, price, stop].every((n) => Number.isFinite(n) && n > 0) ||
    !(ask > bid) ||
    dir * (price - stop) <= 0 ||
    !Number.isSafeInteger(exchange) ||
    !Number.isSafeInteger(at) ||
    !(exchange > 0 && exchange <= at && at - exchange <= 1000)
  ) {
    state.previous = null;
    return;
  }
  const previous = state.previous;
  if (previous && (exchange <= previous.exchange || at <= previous.at)) return;
  const mid = (bid + ask) / 2;
  if (
    !previous ||
    previous.stop !== stop ||
    previous.side !== side ||
    exchange - previous.exchange > 3000 ||
    at - previous.at > 3000
  ) {
    state.peak = netR;
    state.peakAt = exchange;
    state.down = 0;
    state.start = null;
  } else {
    if (netR >= state.peak) {
      state.peak = netR;
      state.peakAt = exchange;
      state.down = 0;
      state.start = null;
    } else if (netR < previous.netR && dir * (price - previous.price) < 0 && dir * (mid - previous.mid) < 0) {
      if (!state.down) state.start = previous.at;
      state.down++;
    } else {
      state.down = 0;
      state.start = null;
    }
  }
  state.previous = { exchange, at, price, netR, mid, stop, side };
  const floor = Math.min(state.peak * spec.keep, spec.ceiling ?? Infinity);
  const failed = spec.ceiling == null || (previous && previous.netR <= floor);
  if (
    state.peak >= spec.arm &&
    netR > 0 &&
    netR <= floor &&
    failed &&
    state.down >= 2 &&
    at - state.start >= 2000
  )
    return { at, exchange, peakAt: state.peakAt, peak: state.peak, netR, price, stop, down: state.down };
}
