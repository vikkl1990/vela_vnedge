// Offline ETH Paper research. An exit can be proposed using the position
// and its executable book alone. No signal feed, admission or order path.
const minute = 60_000;
const hour = 60 * minute;
export const staleRules = ['1h', '4h', '12h', '12-bars', 'stalled-loss', 'giveback'] as const;
export type StaleRule = (typeof staleRules)[number];
export interface StaleMark {
  at: number;
  exchange: number;
  received: number;
  net: number; // full-size liquidation estimate after paid and prospective fees
}

export class StaleMonitor {
  private readonly frameLimit: number;
  private previous?: StaleMark;
  private peak = -Infinity;
  private highAt = 0;
  private pending = new Set<StaleRule>();
  private fired = new Set<StaleRule>();

  constructor(entryAt: number, tf: string, initialRisk: number) {
    if (
      !Number.isSafeInteger(entryAt) ||
      entryAt <= 0 ||
      !['1m', '3m', '5m', '15m', '30m'].includes(tf) ||
      !Number.isFinite(initialRisk) ||
      initialRisk <= 0
    )
      throw new Error('Invalid ETH position');
    this.entry = entryAt;
    this.risk = initialRisk;
    this.frameLimit = Math.max(hour, 12 * parseInt(tf, 10) * minute);
  }
  private readonly entry: number;
  private readonly risk: number;

  interrupt() {
    this.previous = undefined;
    this.peak = -Infinity;
    this.pending.clear();
  }

  observe(m: StaleMark): StaleRule[] {
    const { at, exchange, received, net } = m;
    const prev = this.previous;
    if (
      ![at, exchange, received].every(Number.isSafeInteger) ||
      !Number.isFinite(net) ||
      exchange <= this.entry ||
      received <= this.entry ||
      Math.max(exchange, received) > at ||
      at - Math.min(exchange, received) > 1000 ||
      (prev && (at <= prev.at || exchange < prev.exchange || received < prev.received))
    ) {
      this.interrupt();
      return [];
    }
    if (prev && at - prev.at > 3000) this.interrupt();
    if (this.previous && (exchange === this.previous.exchange || received === this.previous.received))
      return [];
    this.previous = { ...m };
    if (net > this.peak) {
      this.peak = net;
      this.highAt = at;
    }
    const age = at - this.entry;
    if (age < hour) return [];
    const quiet = at - this.highAt >= 30 * minute;
    const current = new Set<StaleRule>(['1h']);
    if (age >= 4 * hour) current.add('4h');
    if (age >= 12 * hour) current.add('12h');
    if (age >= this.frameLimit) current.add('12-bars');
    if (quiet && net < 0) current.add('stalled-loss');
    if (quiet && this.peak >= 0.25 * this.risk && net > 0 && net <= 0.5 * this.peak) current.add('giveback');
    // Confirm each independent scenario once on a second fresh book.
    const cues: StaleRule[] = [];
    for (const rule of current) {
      if (this.pending.has(rule) && !this.fired.has(rule)) {
        this.fired.add(rule);
        cues.push(rule);
      }
    }
    this.pending = current;
    return cues;
  }
}
