import type { ExitBook } from '../paper/exitExecution.ts';
import type { IntrabarFlowSnapshot } from '../orderflow/intrabar.ts';

import type { TradeIndicators, IndicatorFrame } from '../../../shared/ethAgents.ts';
import { exitSignal } from './ethIndicators.ts';

export const PREVIOUS_VERSION = 'eth-pressure-v1';
export const AGENT_VERSION = 'eth-indicators-v2';
export const comparisons = [
  'chief',
  'whale',
  'rug',
  'shill',
  'sniper',
  'entry',
  'exit',
  'combined',
  'indicators',
  'continuation',
  'reversal',
  'history',
] as const;
export const spans: Readonly<Record<string, number>> = Object.freeze({
  '1m': 60000,
  '3m': 180000,
  '5m': 300000,
  '15m': 900000,
  '30m': 1800000,
});
type Side = 'long' | 'short';
export type Vote = {
  id: number;
  scanner: string;
  tf: string;
  side: Side;
  at: number;
  close: number;
};
export type Subject = {
  scanner: string;
  tf: string;
  side: Side;
  policy: string;
  source: string;
};

export function voteFor(
  s: {
    id: number;
    symbol: string;
    kind: string;
    scannerId: string;
    tf: string;
    side: string | null;
    barTime: number;
    source: string;
    at: number;
    price: number | null;
    sl: number | null;
  },
  recorded: number,
): Vote | undefined {
  const length = spans[s.tf],
    close = s.barTime + length;
  if (
    s.kind !== 'entry' ||
    s.symbol !== 'ETHUSD' ||
    s.source !== 'alert' ||
    !s.scannerId ||
    s.scannerId.includes('machine-learning-rsi') ||
    !length ||
    !Number.isSafeInteger(s.id) ||
    s.id <= 0 ||
    !Number.isSafeInteger(s.barTime) ||
    s.barTime <= 0 ||
    s.barTime % length ||
    !Number.isSafeInteger(s.at) ||
    s.at < close ||
    !Number.isSafeInteger(recorded) ||
    recorded < s.at ||
    recorded >= close + length ||
    !s.price ||
    !s.sl ||
    !Number.isFinite(s.price) ||
    !Number.isFinite(s.sl) ||
    s.price <= 0 ||
    s.sl <= 0 ||
    (s.side !== 'long' && s.side !== 'short') ||
    (s.side === 'long' ? s.price <= s.sl : s.price >= s.sl)
  )
    return;
  return { id: s.id, scanner: s.scannerId, tf: s.tf, side: s.side, at: recorded, close };
}

// Count distinct readers on independent frames. An opposing pair from a
// single scanner abstains. A candidate can never vote on its own admission.
export function coalition(
  subject: Pick<Subject, 'scanner' | 'side'>,
  peers: Iterable<Vote>,
  at: number,
  after = 0,
) {
  const voters = new Map<string, Vote | null>();
  for (const v of peers) {
    const ms = spans[v.tf];
    if (
      !ms ||
      v.scanner === subject.scanner ||
      v.at >= at ||
      v.at <= after ||
      v.at < v.close ||
      at - v.at > 90000 ||
      v.close !== Math.floor(at / ms) * ms ||
      v.scanner.includes('machine-learning-rsi')
    )
      continue;
    const prev = voters.get(v.scanner);
    if (prev === null) continue;
    if (prev && prev.side !== v.side) voters.set(v.scanner, null);
    else if (!prev || prev.at < v.at) voters.set(v.scanner, v);
  }
  const unique = [...voters.values()].filter((v): v is Vote => !!v);
  const against = unique.filter((v) => v.side !== subject.side);
  const frames = [...new Set(against.map((v) => v.tf))].sort();
  return {
    against: against.length,
    with: unique.length - against.length,
    frames,
    signals: unique.map((v) => v.id),
    opposed: frames.length >= 2 && against.length * 2 > unique.length,
  };
}

export type MarketFrame = {
  at: number;
  received: number;
  exchange: number;
  seq: number;
  bid: number;
  ask: number;
  bidQty: number;
  askQty: number;
  flow: number | null;
  prints: number;
  lastTrade: number | null;
  bidDrop: number | null;
  askDrop: number | null;
};
export function frameAt(
  at: number,
  b: ExitBook | null,
  flow: IntrabarFlowSnapshot,
  prev?: MarketFrame,
): MarketFrame | undefined {
  if (
    !b ||
    ![at, b.receivedAt, b.exchangeAt, b.seq].every((t) => Number.isSafeInteger(t) && t! > 0) ||
    b.exchangeAt > b.receivedAt ||
    b.receivedAt > at ||
    at - b.exchangeAt > 1000 ||
    (prev &&
      (prev.at >= at || prev.received >= b.receivedAt || prev.exchange > b.exchangeAt || prev.seq >= b.seq!))
  )
    return;
  const side = (levels: ExitBook['bids'], d: number) => {
    const v = levels.slice(0, 10);
    if (
      !v.length ||
      v.some(
        (x, i) =>
          !(Number.isFinite(x.price) && x.price > 0 && Number.isSafeInteger(x.size) && x.size > 0) ||
          (i > 0 && d * (x.price - v[i - 1].price) <= 0),
      )
    )
      return 0;
    return v.reduce((sum, l) => sum + l.size, 0);
  };
  const bidQty = side(b.bids, -1),
    askQty = side(b.asks, 1);
  if (!bidQty || !askQty || b.bids[0].price >= b.asks[0].price) return;
  const w = flow.windows.s15;
  const current =
    flow.at === at &&
    flow.covered &&
    flow.lastTradeAt != null &&
    flow.lastTradeAt <= at &&
    at - flow.lastTradeAt <= 2000 &&
    w.trades >= 3 &&
    w.imbalance != null &&
    Number.isFinite(w.imbalance) &&
    Math.abs(w.imbalance) <= 1;
  const compared = prev && at - prev.at <= 2000 && at - prev.at >= 500;
  return {
    at,
    received: b.receivedAt,
    exchange: b.exchangeAt,
    seq: b.seq!,
    bid: b.bids[0].price,
    ask: b.asks[0].price,
    bidQty,
    askQty,
    flow: current ? w.imbalance : null,
    prints: w.trades,
    lastTrade: current ? flow.lastTradeAt : null,
    bidDrop: compared ? 1 - bidQty / prev.bidQty : null,
    askDrop: compared ? 1 - askQty / prev.askQty : null,
  };
}

// Refresh only the trade window at admission. A new print cannot refresh an old book.
export function flowAtDecision(at: number, book: MarketFrame | undefined, f: IntrabarFlowSnapshot) {
  if (!book || book.at > at || book.exchange > at || at - book.exchange > 1000 || at !== f.at) return;
  const w = f.windows.s15;
  const ok =
    f.covered &&
    f.lastTradeAt != null &&
    f.lastTradeAt <= at &&
    at - f.lastTradeAt <= 2000 &&
    w.trades >= 3 &&
    w.imbalance != null &&
    Number.isFinite(w.imbalance) &&
    Math.abs(w.imbalance) <= 1;
  return {
    ...book,
    flow: ok ? w.imbalance : null,
    prints: w.trades,
    lastTrade: ok ? f.lastTradeAt : null,
    flowAt: at,
  };
}
// Preserve the original scheduled reading when complete. Only repair a
// missing observation with a genuinely newer, independently validated book.
// Reading a book must never advance the exit timer or create a second vote.
export function decisionFrame(
  at: number,
  current: MarketFrame | undefined,
  flow: IntrabarFlowSnapshot,
  read: () => ExitBook | null,
) {
  const retained = flowAtDecision(at, current, flow);
  if (retained && retained.bidDrop != null && retained.askDrop != null) return retained;
  if (!current || flow.at !== at || at - current.at < 500 || at - current.at > 2000) return retained;
  const live = read();
  if (!live || live.receivedAt >= at) return retained;
  return flowAtDecision(at, frameAt(at, live, flow, current), flow) ?? retained;
}
export function pressure(side: Side, m: MarketFrame | undefined, at: number) {
  if (
    !m ||
    m.at > at ||
    at - m.exchange > 1000 ||
    m.flow === null ||
    m.lastTrade == null ||
    at - m.lastTrade > 2000 ||
    m.bidDrop === null ||
    m.askDrop === null
  )
    return null;
  const sign = side === 'long' ? 1 : -1;
  const depth = (m.bidQty - m.askQty) / (m.bidQty + m.askQty);
  const drop = sign > 0 ? m.bidDrop : m.askDrop;
  const whale = sign * m.flow <= -0.2;
  const rug = drop >= 0.5;
  const shill = sign * depth <= -0.2;
  return { whale, rug, shill, depth, drop, adverse: whale && (rug || shill) };
}
export function insideStop(side: Side, stop: number | null | undefined, frame: MarketFrame) {
  return (
    !!stop && Number.isFinite(stop) && stop > 0 && (side === 'long' ? frame.bid > stop : frame.ask < stop)
  );
}
export function evaluate(
  subject: Subject,
  peers: Iterable<Vote>,
  at: number,
  market?: MarketFrame,
  entered = 0,
  inputs?: { indicators?: TradeIndicators | null; minute?: IndicatorFrame; entryPrice?: number },
) {
  const chief = coalition(subject, peers, at, entered);
  const context = pressure(subject.side, market, at);
  const sniper = context?.adverse === true;
  const exitReason =
    entered > 0 &&
    inputs?.entryPrice &&
    market &&
    market.exchange >= entered &&
    context &&
    context.whale &&
    inputs.minute &&
    inputs.minute.receivedAt < at &&
    inputs.minute.closedAt === Math.floor(at / 60000) * 60000
      ? exitSignal(
          subject.side,
          entered,
          inputs.entryPrice,
          inputs.minute,
          subject.side === 'long' ? market.bid : market.ask,
          context.adverse,
          context.whale,
        )
      : undefined;
  const weakHistory = inputs?.indicators?.setup === 'wait' && inputs.indicators.history?.weak === true;
  return {
    weakHistory,
    indicators: inputs?.indicators,
    minute: inputs?.minute,
    exitReason,
    version: AGENT_VERSION,
    at,
    chief,
    context,
    market: context ? market : undefined,
    sniper,
    wait: chief.opposed || sniper || weakHistory,
    exit: inputs
      ? exitReason === 'protect'
      : entered > 0 && chief.opposed && sniper && market!.exchange >= entered,
  };
}
export type Evaluation = ReturnType<typeof evaluate>;

// Require two independent adverse books after entry. No timer-only confirmation.
export function confirmed(previous: Evaluation | undefined, next: Evaluation) {
  return !!(
    previous?.exit &&
    next.exit &&
    previous.exitReason === next.exitReason &&
    previous.market &&
    next.market &&
    next.at - previous.at >= 1000 &&
    next.at - previous.at <= 2000 &&
    next.market.seq > previous.market.seq &&
    next.market.exchange > previous.market.exchange &&
    next.market.received > previous.market.received
  );
}

// Release is a reviewed code change. The API, live calls, research reports and
// configuration cannot grant themselves execution permission.
type Release = Subject & { version: string; leg: 'entry' | 'exit'; evidence: string };
const reviewed: readonly Release[] = [];
export function released(s: Subject, leg: Release['leg']) {
  return reviewed.some(
    (r) =>
      r.version === AGENT_VERSION &&
      r.leg === leg &&
      r.scanner === s.scanner &&
      r.tf === s.tf &&
      r.side === s.side &&
      r.policy === s.policy &&
      r.source === s.source &&
      !!r.evidence,
  );
}
