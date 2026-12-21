import { RETREAT_GUARD_PROFILE as profile } from './retreatGuardProfile.ts';

// Exit experiments only. One instance per position and execution scenario.
// No state shared by sides, frames, positions or scanners.
export const confirmationRules = [
  'price-turn',
  'flow-turn',
  'stop-turn',
  'stop-flow',
  'target-turn',
  'target-flow',
  'protected-turn',
  'protected-flow',
  'earned-turn',
  'earned-flow',
] as const;
export type ConfirmationRule = (typeof confirmationRules)[number];
export const isConfirmation = (key: string): key is ConfirmationRule =>
  confirmationRules.some((rule) => rule === key);

interface Top {
  bid: number;
  ask: number;
  bidSize: number;
  askSize: number;
}
interface Sample extends Top {
  at: number;
  exchangeAt: number;
  receivedAt: number;
  price: number;
  netR: number;
  stopNetR: number;
  stop: number;
}
interface Basis {
  entry: number;
  entryAt: number;
  side: 'long' | 'short';
  initialStop: number;
  firstTarget?: number;
  secondTarget?: number;
  unitsPerRisk: number;
}

// Changes at the best quotes, sampled at observation time. A price change
// replaces the queue at the old touch. This isn't trade aggressor volume.
export function topFlow(prev: Top, next: Top) {
  const bid = (next.bid >= prev.bid ? next.bidSize : 0) - (next.bid <= prev.bid ? prev.bidSize : 0);
  const ask = (next.ask <= prev.ask ? next.askSize : 0) - (next.ask >= prev.ask ? prev.askSize : 0);
  return { net: bid - ask, activity: Math.abs(bid) + Math.abs(ask) };
}

export class ExitConfirmation {
  private readonly basis: Basis;
  private readonly rule: ConfirmationRule;
  private readonly dir: number;
  private last?: Sample;
  private peak = 0;
  private runner = false;
  private reachedFirst = false;
  private done = false;
  private since = 0;
  private count = 0;
  private pressure = 0;
  private activity = 0;
  private anchor = 0;
  constructor(basis: Basis, rule: ConfirmationRule) {
    this.basis = { ...basis };
    this.rule = rule;
    this.dir = basis.side === 'long' ? 1 : -1;
    const { entry, entryAt, initialStop, firstTarget, secondTarget, unitsPerRisk } = basis;
    if (
      !isConfirmation(rule) ||
      !['long', 'short'].includes(basis.side) ||
      ![entry, entryAt, initialStop, unitsPerRisk].every((n) => Number.isFinite(n) && n > 0) ||
      (firstTarget !== undefined &&
        !(Number.isFinite(firstTarget) && firstTarget > 0 && this.dir * (firstTarget - entry) > 0)) ||
      (firstTarget !== undefined &&
        secondTarget !== undefined &&
        this.dir * (secondTarget - firstTarget) <= 0) ||
      this.dir * (entry - initialStop) <= 0 ||
      (secondTarget !== undefined &&
        !(Number.isFinite(secondTarget) && secondTarget > 0 && this.dir * (secondTarget - entry) > 0))
    )
      throw Error('Invalid ETH reversal basis');
  }
  private reset() {
    this.count = this.pressure = this.activity = this.since = 0;
  }
  // A print can protect a continuing move between two sampled books.
  // A print alone can never authorize a fill or arm the profit rule.
  observeTrade(price: number, exchangeAt: number, at: number) {
    const target = this.basis.secondTarget;
    if (
      target !== undefined &&
      Number.isFinite(price) &&
      price > 0 &&
      Number.isSafeInteger(exchangeAt) &&
      Number.isSafeInteger(at) &&
      exchangeAt >= this.basis.entryAt &&
      exchangeAt <= at &&
      at - exchangeAt <= 1000 &&
      this.dir * (price - target) >= 0
    )
      this.runner = true;
  }
  // Only a fully priced residual, with the effective stop at the time of
  // observation, is admissible. Trigger time is never the execution price.
  observe(x: Sample) {
    if (this.done || this.runner) return;
    const { dir: d, basis: b, last: prev } = this;
    if (
      ![x.exchangeAt, x.receivedAt].every(
        (t) => Number.isSafeInteger(t) && t >= b.entryAt && t <= x.at && x.at - t <= 1000,
      ) ||
      !Number.isSafeInteger(x.at) ||
      ![x.price, x.stop, x.bid, x.ask].every((v) => v > 0 && Number.isFinite(v)) ||
      ![x.netR, x.stopNetR].every(Number.isFinite) ||
      ![x.bidSize, x.askSize].every((n) => Number.isSafeInteger(n) && n > 0) ||
      x.bid >= x.ask ||
      d * (x.price - x.stop) <= 0 ||
      d * (x.stop - b.initialStop) < 0
    ) {
      this.reset();
      this.last = undefined;
      return;
    }
    if (prev && (x.exchangeAt <= prev.exchangeAt || x.at <= prev.at)) return;
    this.last = x;
    this.peak = Math.max(this.peak, x.netR);
    // A large move stays with the native ladder unless TP1 itself fails.
    const earned = this.rule === 'earned-turn' || this.rule === 'earned-flow';
    const protect = this.rule === 'protected-turn' || this.rule === 'protected-flow';
    const target =
      earned || this.rule === 'target-turn' || this.rule === 'target-flow' || (protect && this.peak >= 1);
    if (b.firstTarget !== undefined && d * (x.price - b.firstTarget) >= 0) this.reachedFirst = true;
    if (
      (!target && this.peak >= 1) ||
      (b.secondTarget !== undefined && d * (x.price - b.secondTarget) >= 0)
    ) {
      this.runner = true;
      return;
    }
    if (!prev || x.at - prev.at > 3000 || x.exchangeAt - prev.exchangeAt > 3000) {
      this.reset();
      return;
    }
    if (earned && this.peak < 1) {
      this.reset();
      return;
    }
    if (
      target &&
      (!this.reachedFirst || !b.firstTarget || !b.secondTarget || d * (x.price - b.firstTarget) >= 0)
    ) {
      this.reset();
      return;
    }
    const anchored = protect || target || this.rule === 'stop-flow' || this.rule === 'stop-turn';
    // The scanner must already have protected the entry price but left a
    // potential net loss at that stop after charges. No inferred amendments.
    const feeGap = d * (x.stop - b.entry) >= 0 && x.stopNetR < 0;
    const spread = (x.ask - x.bid) * b.unitsPerRisk;
    const mid = (x.bid + x.ask) / 2;
    const draw = this.peak - x.netR;
    if (
      (anchored && !feeGap) ||
      this.peak < Math.max(profile.minPeakR, profile.peakSpreads * spread) ||
      draw <
        Math.max(profile.givebackR, profile.peakGiveback * this.peak, profile.givebackSpreads * spread) ||
      x.netR < Math.max(profile.remainingR, profile.remainingSpreads * spread) ||
      x.netR > prev.netR + spread ||
      x.stop !== prev.stop
    ) {
      this.reset();
      return;
    }
    if (!this.count) {
      this.anchor = (prev.bid + prev.ask) / 2;
      if (x.netR >= prev.netR || d * (mid - this.anchor) >= 0) return;
      this.since = x.at;
    }
    if (d * (mid - this.anchor) >= 0) {
      this.reset();
      return;
    }
    const flow = topFlow(prev, x);
    this.pressure += d * flow.net;
    this.activity += flow.activity;
    this.count++;
    if (this.count < profile.distinctBooks || x.at - this.since < profile.confirmMs) return;
    const imbalance = this.activity ? this.pressure / this.activity : 0;
    if ((this.rule === 'flow-turn' || this.rule.endsWith('-flow')) && imbalance > profile.adverseDepth)
      return;
    this.done = true;
    return {
      at: x.at,
      since: this.since,
      samples: this.count,
      peakR: this.peak,
      netR: x.netR,
      stop: x.stop,
      stopNetR: x.stopNetR,
      imbalance,
    };
  }
}
