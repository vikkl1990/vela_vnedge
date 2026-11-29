import { validArchiveBar, type ArchivedBar } from './store.ts';
/** Only complete 5m bars enter long retention. Minute fragments never masquerade as full candles. */
export class FiveMinuteArchive {
  readonly stats = { invalid: 0, incompleteEvicted: 0 };
  private buckets = new Map<string, Map<number, ArchivedBar>>();
  push(x: ArchivedBar, now = Date.now()): ArchivedBar[] {
    if (!validArchiveBar(x, now)) {
      this.stats.invalid++;
      return [];
    }
    if (x.tf === '5m') return [x];
    if (x.tf !== '1m') return [];
    const start = Math.floor(x.bar.time / 300000) * 300000,
      key = `${x.symbol}|${start}`;
    for (const [k, v] of this.buckets)
      if (v.values().next().value!.bar.time < now - 900000) {
        if (v.size < 5) this.stats.incompleteEvicted++;
        this.buckets.delete(k);
      }
    if (!this.buckets.has(key) && this.buckets.size >= 512) {
      const oldest = this.buckets.keys().next().value!;
      if (this.buckets.get(oldest)!.size < 5) this.stats.incompleteEvicted++;
      this.buckets.delete(oldest);
    }
    const bucket = this.buckets.get(key) ?? new Map<number, ArchivedBar>();
    const old = bucket.get(x.bar.time);
    if (old && old.observedAt > x.observedAt) return [];
    bucket.set(x.bar.time, x);
    this.buckets.set(key, bucket);
    if (bucket.size !== 5 || start + 300000 > now) return [];
    const rows = [...bucket.values()].sort((a, b) => a.bar.time - b.bar.time);
    if (rows.some((r, i) => r.bar.time !== start + i * 60000)) return [];
    return [
      {
        symbol: x.symbol,
        tf: '5m',
        observedAt: Math.max(...rows.map((r) => r.observedAt)),
        source: 'runtime-closed',
        bar: {
          time: start,
          open: rows[0].bar.open,
          high: Math.max(...rows.map((r) => r.bar.high)),
          low: Math.min(...rows.map((r) => r.bar.low)),
          close: rows[4].bar.close,
          volume: rows.reduce((n, r) => n + r.bar.volume, 0),
        },
      },
    ];
  }
}
