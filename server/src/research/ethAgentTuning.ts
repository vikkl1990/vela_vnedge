// Candidate decision logic for paired ETH Paper research. No release or order authority.
import { ETH_FRAME_MS } from '../../../shared/ethFrames.ts';
import type { PaperConfig } from '../config.ts';
import { priceExit, type ExitBook } from '../paper/exitExecution.ts';
import { fillExit, type Position } from '../paper/logic.ts';
import type { Evaluation, Subject } from './ethAgentPolicy.ts';
import { windows } from './ethIndicators.ts';

export const entryRules = ['scanner', 'opposed', 'thin', 'countertrend', 'extended'] as const;
export const exitRules = ['scanner', 'net', 'buffered', 'confirmed'] as const;
export type Tuning = {
  entry: (typeof entryRules)[number];
  exit: (typeof exitRules)[number];
};
export const native: Readonly<Tuning> = Object.freeze({ entry: 'scanner', exit: 'scanner' });

export function scope(s: Subject) {
  return JSON.stringify([s.scanner, s.tf, s.side, s.source, s.policy]);
}

// A weak pooled sample cannot veto a signal. Require a fitted rule for this exact
// reader, direction, frame, source and policy. Preserve confirmed recoveries.
export function entryPattern(s: Subject, a: Evaluation, rule: Tuning['entry']) {
  const v = a.indicators;
  if (
    !v ||
    v.setup !== 'wait' ||
    s.scanner.includes('machine-learning-rsi') ||
    !s.policy ||
    !s.source ||
    v.signal.tf !== s.tf ||
    v.context.tf !== windows.get(s.tf)
  )
    return false;
  for (const f of [v.signal, v.context]) {
    const ms = ETH_FRAME_MS[f.tf] ?? parseInt(f.tf, 10) * 60000;
    if (f.closedAt !== Math.floor(a.at / ms) * ms || !(f.receivedAt >= f.closedAt && f.receivedAt < a.at))
      return false;
  }
  const d = s.side === 'long' ? 1 : -1;
  const { signal, context } = v;
  const fading = d * (signal.rsi - signal.previousRsi) < 0;
  const against = d * (signal.close - signal.vwap) < 0;
  switch (rule) {
    case 'opposed':
      return (a.chief.opposed || a.context?.adverse === true) && (against || fading);
    case 'thin':
      return signal.relativeVolume < 0.8 && (against || fading);
    case 'countertrend':
      return d * (context.ema8 - context.ema21) < 0 && d * (context.close - context.vwap) < 0 && against;
    case 'extended':
      return d * (signal.rsi - 50) >= 20 && fading;
    default:
      return false;
  }
}

// Called on both independent depth observations, before confirmation. Price the
// whole remaining position against visible size. Only accrued funding and actual
// entry fees belong in the supplied open position. The later fill is repriced.
export function exitAfterCosts(
  p: Position,
  cfg: PaperConfig,
  a: Evaluation,
  book: ExitBook,
  consumed: number,
  rule: Tuning['exit'],
) {
  const m = a.market;
  if (
    !a.exit ||
    a.exitReason !== 'protect' ||
    !m ||
    !a.context?.whale ||
    !['net', 'buffered', 'confirmed'].includes(rule) ||
    (rule === 'confirmed' && !a.context.adverse) ||
    p.symbol !== 'ETHUSD' ||
    p.status !== 'open' ||
    p.qtyOpen !== p.qty ||
    p.entryAt >= a.at ||
    p.fills[0]?.reason !== 'entry' ||
    p.fills[0].qty !== p.qty ||
    p.fills[0].at !== p.entryAt ||
    p.fills[0].fee !== p.fees ||
    p.fills.slice(1).some((f) => f.reason !== 'funding' || f.at > a.at) ||
    !Number.isSafeInteger(consumed) ||
    consumed < 0 ||
    m.at !== a.at ||
    m.seq !== book.seq ||
    m.received !== book.receivedAt ||
    m.exchange !== book.exchangeAt ||
    m.exchange < p.entryAt ||
    m.bid !== book.bids[0]?.price ||
    m.ask !== book.asks[0]?.price
  )
    return false;
  const q = priceExit(book, p.side, p.qty, a.at, 1000, consumed);
  if (q.error || q.qty !== p.qty || q.price == null) return false;
  const buffered = rule !== 'net';
  const price = q.price * (1 + (p.side === 'long' ? -1 : 1) * (buffered ? 0.0005 : 0));
  const ready = a.at + cfg.latencyMs + (buffered ? 3000 : 0);
  if (!Number.isSafeInteger(ready) || ready < a.at) return false;
  const simulated = { ...p, fills: [...p.fills] };
  fillExit(simulated, price, p.qty, 'agent_pressure', ready, cfg, 'depth');
  const net = simulated.realizedPnl - simulated.fees;
  return Number.isFinite(net) && net > 0;
}
