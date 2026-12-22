// Isolated round-trip cost observations for walk-forward forecasts. These are
// prices of liquidity, never scanner orders, risk approvals, or account returns.
import { atOrAfter, continuous, quoteReady } from './eth-margin-study.mjs';
import { priceExit } from '../server/src/paper/exitExecution.ts';
import { feeFor, closingFeeWaived } from '../server/src/paper/logic.ts';
import { minimumTicket } from '../server/src/research/ethMarginReserve.ts';
import { stressMs, stressMove } from './eth-momentum.mjs';

function arrival(events, ready) {
  const a = atOrAfter(events, ready);
  return events
    .slice(a, atOrAfter(events, ready + 3001))
    .find(
      (e) =>
        e.kind === 'book' &&
        ready <= e.book.exchangeAt &&
        e.book.exchangeAt <= e.book.receivedAt &&
        e.book.receivedAt <= e.at &&
        e.at - e.book.exchangeAt <= 1000 &&
        quoteReady(e.quote, e.at, ready),
    );
}
export function costProbe(ctx, s, stress) {
  const from = atOrAfter(ctx.events, s.at);
  const start = ctx.events[from];
  const cfg = ctx.byTime(s.at);
  if (!cfg || start?.at !== s.at || start.kind !== 'book' || !quoteReady(start.quote, s.at, s.at - 1000))
    return { reason: 'decision quote' };
  const ticket = minimumTicket(start.quote.bestAsk, 0.01, 5, cfg);
  const lag = cfg.latencyMs + (stress ? stressMs : 0);
  const move = stress ? stressMove : 0;
  const ready = s.at + lag,
    exitReady = s.at + 20000 + lag;
  const a = arrival(ctx.events, ready),
    b = arrival(ctx.events, exitReady);
  if (
    !ticket ||
    !a ||
    !b ||
    a.at >= s.at + 20000 ||
    !continuous(ctx.events.slice(from, atOrAfter(ctx.events, b.at + 1)), s.at, b.at)
  )
    return { reason: 'depth gap' };
  if (ctx.snap.funding.some((f) => a.at <= f.at && f.at <= b.at)) return { reason: 'funding boundary' };
  const buy = priceExit(a.book, 'short', ticket.qty, a.at, 1000, a.askUsed),
    sell = priceExit(b.book, 'long', ticket.qty, b.at, 1000, b.bidUsed);
  if (buy.error || sell.error || buy.qty !== ticket.qty || sell.qty !== ticket.qty)
    return { reason: 'depth size' };
  const entry = Math.max(buy.price, a.quote.bestAsk) * (1 + move),
    exit = Math.min(sell.price, b.quote.bestBid) * (1 - move);
  if (minimumTicket(entry, 0.01, 5, cfg)?.qty !== ticket.qty) return { reason: 'lot change' };
  const waived = closingFeeWaived({ entryAt: a.at, symbol: 'ETHUSD' }, b.at, 'time', cfg);
  const fee = feeFor(entry, ticket.qty, 0.01, cfg) + (waived ? 0 : feeFor(exit, ticket.qty, 0.01, cfg));
  return {
    reason: 'priced',
    ready,
    entryAt: a.at,
    exitReady,
    exitAt: b.at,
    qty: ticket.qty,
    entry,
    exit,
    fee,
    waived,
    net: (exit - entry) * ticket.qty * 0.01 - fee,
  };
}
export function priceForecasts(ctx) {
  const sample = ctx.scores.filter((s) => s.at % 40000 === 0 && s.at + 30000 < ctx.through);
  const jobs = ctx.jobs;
  const book = { ...ctx, byTime: (at) => jobs[atOrAfter(jobs, at) - 1]?.policy.paper };
  const rows = [];
  for (const stress of [false, true]) {
    for (const s of sample) {
      rows.push({
        at: s.at,
        fold: s.fold,
        regime: s.regime,
        stress,
        selected: s.accepted && s.probability > 0.5,
        positiveEV: s.ev > 0,
        ready: null,
        entryAt: null,
        exitReady: null,
        exitAt: null,
        qty: null,
        entry: null,
        exit: null,
        fee: null,
        waived: null,
        net: null,
        ...costProbe(book, s, stress),
      });
    }
  }
  return rows;
}
