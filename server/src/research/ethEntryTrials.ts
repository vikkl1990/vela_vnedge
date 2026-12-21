// Paper research only. These rules compete for an earlier fill during the
// already reserved order's wait. Declining an opportunity leaves it intact.
import { topFlow } from './ethExitConfirmation.ts';

export const entryTrials = {
  arrival: 'First executable price',
  improve: 'Improve signal by one tick',
  pullback: 'Recover 10% of initial stop distance on entry',
  reclaim: 'Reclaim after a pullback',
  support: 'Favourable book pressure',
} as const;
export type EntryTrial = keyof typeof entryTrials;
export const trialKeys = Object.keys(entryTrials) as EntryTrial[];
export function isEntryTrial(key: string): key is EntryTrial {
  return Object.hasOwn(entryTrials, key);
}
interface Order {
  scanner: string;
  side: 'long' | 'short';
  reference: number;
  signal: number;
  stop: number;
  tick: number;
  ready: number;
}
interface Sample {
  bid: number;
  ask: number;
  bidSize: number;
  askSize: number;
  at: number;
  exchange: number;
  received: number;
}

export class EntryProbe {
  private order: Order;
  private rule: EntryTrial;
  private prior?: Sample;
  private spent = false;
  constructor(order: Order, rule: EntryTrial) {
    this.order = { ...order };
    this.rule = rule;
    if (
      !isEntryTrial(rule) ||
      !order.scanner ||
      order.scanner.includes('machine-learning-rsi') ||
      !['long', 'short'].includes(order.side) ||
      ![order.reference, order.signal, order.stop, order.tick, order.ready].every(
        (n) => n > 0 && Number.isFinite(n),
      ) ||
      (order.side === 'long' ? 1 : -1) * (order.reference - order.stop) <= 0
    )
      throw Error('Unverified trial order');
  }
  reset() {
    this.prior = undefined;
  }
  // price is absent if capital, quote, depth or the original levels do not
  // support the whole order. An unaffordable book can still show direction.
  sample(x: Sample, price?: number) {
    const { ready, side, signal, tick, stop, reference } = this.order;
    const dir = side === 'long' ? 1 : -1;
    if (this.spent) return false;
    if (
      !Number.isSafeInteger(x.at) ||
      !(x.ask > x.bid && x.bid > 0 && Number.isFinite(x.ask)) ||
      ![x.bidSize, x.askSize].every((q) => Number.isSafeInteger(q) && q > 0) ||
      ![x.exchange, x.received].every(
        (t) => Number.isSafeInteger(t) && t >= ready && t <= x.at && x.at - t <= 1000,
      )
    ) {
      this.reset();
      return false;
    }
    const old = this.prior;
    if (old && (x.at <= old.at || x.exchange <= old.exchange || x.received <= old.received)) return false;
    this.prior = { ...x };
    if (price === undefined || !(price > 0) || !Number.isFinite(price) || dir * (price - stop) <= 0)
      return false;
    const better = dir * (signal - price);
    const pair = old && x.at - old.at <= 2000 && x.exchange - old.exchange <= 2000 ? old : undefined;
    switch (this.rule) {
      case 'arrival':
        this.spent = true;
        break;
      case 'improve':
        this.spent = better + 1e-8 >= tick;
        break;
      case 'pullback':
        this.spent = better + 1e-8 >= Math.max(tick, 0.1 * Math.abs(signal - stop));
        break;
      case 'reclaim':
        if (pair) {
          const oldTouch = dir > 0 ? pair.ask : pair.bid;
          this.spent =
            dir * (reference - oldTouch) >= tick - 1e-8 &&
            dir * (oldTouch - stop) > 0 &&
            dir * (price - oldTouch) >= tick - 1e-8 &&
            dir * (x.bid + x.ask - pair.bid - pair.ask) > 0;
        }
        break;
      case 'support':
        if (pair) {
          const flow = topFlow(pair, x);
          this.spent =
            flow.activity > 0 &&
            (dir * flow.net) / flow.activity >= 0.2 &&
            dir * (x.bid + x.ask - pair.bid - pair.ask) >= 0;
        }
        break;
    }
    return this.spent;
  }
}
