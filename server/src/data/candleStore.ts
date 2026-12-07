import { EventEmitter } from 'node:events';
import { TF_SECONDS } from '../config.ts';
import type { DeltaRest, DeltaProduct } from '../delta/rest.ts';
import type { DeltaFeed, WsCandle, WsTicker } from '../delta/ws.ts';
import { logger } from '../log.ts';

const log = logger.scoped('candles');

export interface Bar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/**
 * How long after a period ends its bar is announced closed when no later trade has announced it. Decision 166: 1.5 s,
 * checked every 250 ms (was 2.5 s checked every second, which announced a 15m close a median 3.3 s late).
 */
const CLOSE_GRACE_MS = 1500;

/**
 * The bar announced at CLOSE_GRACE_MS is the websocket's last state of it, which is often short of the exchange's final
 * bar: measured on the VM (6 Dec 2026), 28% of bars built at runtime differed from Delta's REST candle in open, high,
 * low or close, the high lower than the final high in 245 of 246 cases, and nothing ever repaired them (only missing
 * bars were). REST is asked for each closed bar at these delays after its period ends and a stored bar that differs is
 * replaced, so every later scan and chart reads the exchange's bar. The scan that announced the bar is not re-run.
 * Delta's REST candle was already identical to its settled version 2 s after a 15m close (10 markets, 6 Dec 2026), so
 * the first pass is early; the second catches a market whose candle publishes late.
 */
export const RECONCILE_DELAYS_MS = [5_000, 60_000];
/** One request covers this many of the newest closed bars, so a pass that failed is repaired by the next bar's pass. */
const RECONCILE_BARS = 2;
/** Shorter series are the paper engine's fill path (1m) or unused by scanners; they are never reconciled. */
const RECONCILE_MIN_TF_SECONDS = 900;
const RECONCILE_CONCURRENCY = 4;
/** After a rate-limit answer no reconcile request is made for this long; the queue is dropped, later passes repair it. */
const RECONCILE_BACKOFF_MS = 30_000;
const RECONCILE_LOG_EVERY_MS = 60_000;

/** Delay list from `VNEDGE_CANDLE_RECONCILE_MS`: "off" disables the pass, "20000,90000" overrides the delays. */
export function reconcileDelaysFromEnv(
  raw: string | undefined,
  fallback: number[] = RECONCILE_DELAYS_MS,
): number[] {
  const v = raw?.trim().toLowerCase();
  if (!v) return fallback;
  if (v === 'off' || v === '0' || v === 'false') return [];
  const list = v.split(',').map((x) => Number(x.trim()));
  return list.length && list.every((n) => Number.isFinite(n) && n >= 1000 && n <= 600_000)
    ? list.sort((a, b) => a - b)
    : fallback;
}

export interface ReconcileStatus {
  passes: number;
  barsChecked: number;
  barsRevised: number;
  closeRevised: number;
  /** Largest close-price change a pass made, in basis points. */
  maxCloseBps: number;
  errors: number;
  lastAt: number | null;
}

interface Series {
  symbol: string;
  tf: string;
  bars: Bar[]; // ascending; last bar may be forming
  loaded: boolean;
  loading: Promise<void> | null;
  maxBars: number;
  /** Highest bar time for which `closed` has been emitted (exactly-once guard). */
  lastClosedEmitted: number;
  /** Wall-clock time of the last `closed` emission (staleness checks). */
  lastClosedAt: number;
  loadedAt: number;
  /** Gap start times that REST could not fill (no trades on Delta → no candle); not retried or re-reported. */
  unfillable: Set<number>;
  /** The exchange itself has no newer bar: a tokenised equity outside its session, not a broken feed. */
  dormant: boolean;
  backfilling: Promise<number> | null;
}

/** One integrity finding, also emitted as an `integrity` event. */
export interface IntegrityEvent {
  at: number;
  type: 'gap' | 'gap-filled' | 'gap-unfillable' | 'clock-drift' | 'delisted' | 'tick-size' | 'backfill-error';
  symbol?: string;
  tf?: string;
  /** Missing bar start times (ms) for gap events. */
  missing?: number[];
  filled?: number;
  driftMs?: number;
  detail?: string;
}

export interface IntegrityStatus {
  gapsFound: number;
  gapsFilled: number;
  gapsUnfillable: number;
  barsBackfilled: number;
  backfillErrors: number;
  /** Local clock minus exchange time (ms, positive = we are ahead); null until measured. */
  driftMs: number | null;
  driftCheckedAt: number | null;
  driftWarnings: number;
  delisted: string[];
  tickSizeChanges: number;
  symbolsCheckedAt: number | null;
  lastEvent: IntegrityEvent | null;
  /** Closed bars compared with the exchange's final candle after the close, and how many had to be replaced. */
  reconcile: ReconcileStatus;
}

/**
 * Missing bar start times strictly between consecutive bars of a `tfMs` series. Bars are
 * expected ascending; out-of-order input is sorted first. Duplicates are ignored. A bar whose
 * time is not on the timeframe grid is snapped to the grid for the purpose of the check.
 */
export function findGaps(times: number[], tfMs: number, maxPerGap = 5000): number[] {
  if (!(tfMs > 0) || times.length < 2) return [];
  const sorted = [...new Set(times.map((t) => Math.floor(t / tfMs) * tfMs))].sort((a, b) => a - b);
  const out: number[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1],
      cur = sorted[i];
    const n = Math.round((cur - prev) / tfMs) - 1;
    if (n <= 0) continue;
    for (let k = 1; k <= Math.min(n, maxPerGap); k++) out.push(prev + k * tfMs);
  }
  return out;
}

/** Normalise an exchange timestamp given in s, ms or µs to milliseconds. */
export function toMs(ts: number): number {
  if (!Number.isFinite(ts) || ts <= 0) return NaN;
  if (ts > 1e15) return Math.floor(ts / 1000); // microseconds
  if (ts > 1e11) return Math.floor(ts); // milliseconds
  return Math.floor(ts * 1000); // seconds
}

/**
 * In-memory OHLCV store per (symbol, timeframe). Backfills from REST, merges websocket
 * candle updates, and emits `bar` ({symbol, tf, bar, closed}) plus `closed` ({symbol, tf, bar})
 * exactly once per finished bar.
 *
 * Integrity (Phase 4): gaps between consecutive bars are detected on every bar close and after
 * a reconnect resync, backfilled from REST, and reported as `integrity` events; the local clock
 * is compared with exchange timestamps; tracked symbols are checked against `/v2/products`.
 */
export class CandleStore extends EventEmitter {
  private series = new Map<string, Series>();
  private rest: DeltaRest;
  private feed: DeltaFeed;
  private maxBars: number;
  private status: IntegrityStatus = {
    gapsFound: 0,
    gapsFilled: 0,
    gapsUnfillable: 0,
    barsBackfilled: 0,
    backfillErrors: 0,
    driftMs: null,
    driftCheckedAt: null,
    driftWarnings: 0,
    delisted: [],
    tickSizeChanges: 0,
    symbolsCheckedAt: null,
    lastEvent: null,
    reconcile: {
      passes: 0,
      barsChecked: 0,
      barsRevised: 0,
      closeRevised: 0,
      maxCloseBps: 0,
      errors: 0,
      lastAt: null,
    },
  };
  /** Empty until `startMaintenance` enables it, so a store built without maintenance never schedules a timer. */
  private reconcileDelays: number[] = [];
  private reconcileTimers = new Set<ReturnType<typeof setTimeout>>();
  private reconcileQueue: Array<{ s: Series; barTime: number }> = [];
  private reconcileActive = 0;
  private reconcileEpoch = 0;
  private reconcileRequests = new WeakMap<Series, object>();
  private reconcilePausedUntil = 0;
  private reconcileLog = { at: 0, revised: 0, checked: 0 };
  /** Bar times REST has settled: a late websocket update must not put the websocket's version back. */
  private reconciled = new WeakMap<Series, Set<number>>();
  private products = new Map<string, { tickSize: string; contractValue: string }>();
  private delisted = new Set<string>();
  private maintenance: ReturnType<typeof setInterval> | null = null;
  /** Announces a bar closed by the clock, not by the next trade (decision 74). */
  private closeTicker: ReturnType<typeof setInterval> | null = null;
  private connectionGeneration = 0;
  private recovery = new Map<string, { generation: number; from: number }>();
  private resyncs = new Map<string, Promise<number>>();
  private wsRevision = 0;
  private wsVersions = new WeakMap<Series, Map<number, number>>();
  private sourceUpdates = new WeakMap<Series, Map<number, number>>();
  private announced = new WeakMap<Series, Map<number, Bar>>();
  private lastDriftWarnAt = 0;
  private driftWindowAt: number | null = null;
  driftWarnMs = 2000;

  constructor(rest: DeltaRest, feed: DeltaFeed, maxBars = 1500) {
    super();
    this.rest = rest;
    this.feed = feed;
    this.maxBars = maxBars;
    feed.on('candle', (c: WsCandle) => this.onWsCandle(c));
    feed.on('ticker', (t: WsTicker) => this.noteExchangeTime(t.timeMs, 'ws'));
    feed.on('status', ({ connected }: { connected: boolean }) => {
      if (connected) return;
      this.connectionGeneration++;
      for (const [key, s] of this.series)
        if (s.loaded) {
          // Retain the first interrupted bar even if live updates advance the series
          // before the queued repair starts.
          this.recovery.set(key, {
            generation: this.connectionGeneration,
            from: this.recovery.get(key)?.from ?? s.bars.at(-1)?.time ?? Date.now(),
          });
        }
    });
  }

  static key(symbol: string, tf: string) {
    return `${symbol}:${tf}`;
  }

  setMaxBars(n: number) {
    this.maxBars = n;
  }

  has(symbol: string, tf: string): boolean {
    return this.series.get(CandleStore.key(symbol, tf))?.loaded ?? false;
  }

  /** A fresh recovery scan must not read a disconnected or partly repaired candle window. */
  scanReadiness(symbol: string, tf: string): string | null {
    const s = this.series.get(CandleStore.key(symbol, tf));
    if (!s?.loaded) return 'candle history is loading';
    if (this.feed.connected === false) return 'market feed disconnected';
    if (s.backfilling || this.recovery.has(CandleStore.key(symbol, tf))) return 'candle repair in progress';
    return null;
  }

  /** Ensure a series is tracked and backfilled; subscribes the feed. */
  async track(symbol: string, tf: string, bars = this.maxBars): Promise<Bar[]> {
    const key = CandleStore.key(symbol, tf);
    let s = this.series.get(key);
    if (!s) {
      s = {
        symbol,
        tf,
        bars: [],
        loaded: false,
        loading: null,
        maxBars: bars,
        lastClosedEmitted: 0,
        lastClosedAt: 0,
        loadedAt: 0,
        unfillable: new Set(),
        dormant: false,
        backfilling: null,
      };
      this.series.set(key, s);
      this.feed.subscribe(`candlestick_${tf}`, [symbol]);
    }
    s.maxBars = Math.max(s.maxBars, bars);
    if (!s.loaded) {
      if (!s.loading)
        s.loading = this.backfill(s).finally(() => {
          s!.loading = null;
        });
      await s.loading;
    }
    return s.bars;
  }

  untrack(symbol: string, tf: string) {
    const key = CandleStore.key(symbol, tf);
    this.recovery.delete(key);
    if (this.series.delete(key)) this.feed.unsubscribe(`candlestick_${tf}`, [symbol]);
  }

  tracked(): Array<{
    symbol: string;
    tf: string;
    bars: number;
    loaded: boolean;
    lastBarTime: number | null;
    lastClosedBarTime: number | null;
    lastClosedAt: number | null;
    loadedAt: number | null;
    dormant: boolean;
    recovering: boolean;
  }> {
    return [...this.series.values()].map((s) => ({
      symbol: s.symbol,
      tf: s.tf,
      bars: s.bars.length,
      loaded: s.loaded,
      lastBarTime: s.bars.at(-1)?.time ?? null,
      lastClosedBarTime: s.lastClosedEmitted || null,
      lastClosedAt: s.lastClosedAt || null,
      loadedAt: s.loadedAt || null,
      dormant: s.dormant,
      recovering: this.recovery.has(CandleStore.key(s.symbol, s.tf)),
    }));
  }

  /** Ascending bars (copy). `closedOnly` drops the forming bar. */
  get(
    symbol: string,
    tf: string,
    opts: { limit?: number; from?: number; to?: number; closedOnly?: boolean } = {},
  ): Bar[] {
    const s = this.series.get(CandleStore.key(symbol, tf));
    if (!s) return [];
    let bars = s.bars;
    if (opts.closedOnly) bars = bars.filter((b) => this.isClosed(tf, b.time));
    if (opts.from !== undefined) bars = bars.filter((b) => b.time >= opts.from!);
    if (opts.to !== undefined) bars = bars.filter((b) => b.time <= opts.to!);
    if (opts.limit !== undefined && bars.length > opts.limit) bars = bars.slice(-opts.limit);
    return bars.map((b) => ({ ...b }));
  }

  /** A dashboard mirror cannot emit scanner closes, trade or repair history. */
  hydrateReadModel(
    symbol: string,
    tf: string,
    bars: Bar[],
    meta?: {
      lastClosedBarTime?: number | null;
      lastClosedAt?: number | null;
      loadedAt?: number | null;
      dormant?: boolean;
      recovering?: boolean;
    },
  ): void {
    const key = CandleStore.key(symbol, tf),
      previous = this.series.get(key);
    this.series.set(key, {
      symbol,
      tf,
      bars: bars.map((b) => ({ ...b })),
      loaded: true,
      loading: null,
      maxBars: this.maxBars,
      lastClosedEmitted: meta?.lastClosedBarTime ?? previous?.lastClosedEmitted ?? 0,
      lastClosedAt: meta?.lastClosedAt ?? previous?.lastClosedAt ?? 0,
      loadedAt: meta?.loadedAt ?? previous?.loadedAt ?? Date.now(),
      unfillable: new Set(),
      dormant: meta?.dormant ?? false,
      backfilling: null,
    });
    if (meta?.recovering)
      this.recovery.set(key, {
        generation: this.connectionGeneration,
        from: bars.at(-1)?.time ?? Date.now(),
      });
    else this.recovery.delete(key);
  }
  mirrorReadModelBar(symbol: string, tf: string, bar: Bar): void {
    const s = this.series.get(CandleStore.key(symbol, tf));
    if (s) this.merge(s, { ...bar }, 'rest', true);
  }

  lastPrice(symbol: string): number | undefined {
    for (const s of this.series.values())
      if (s.symbol === symbol && s.tf === '1m' && s.bars.length) return s.bars.at(-1)!.close;
    for (const s of this.series.values())
      if (s.symbol === symbol && s.bars.length) return s.bars.at(-1)!.close;
    return undefined;
  }

  isClosed(tf: string, barTime: number, now = Date.now()): boolean {
    return barTime + TF_SECONDS[tf] * 1000 <= now;
  }

  /** Fetch any bars newer than what we hold (used after reconnects), then scan the series for gaps and fill them. */
  async resync(symbol: string, tf: string): Promise<number> {
    const key = CandleStore.key(symbol, tf),
      s = this.series.get(key);
    if (!s || !s.loaded) return 0;
    const pending = this.resyncs.get(key);
    if (pending) {
      await pending;
      // An older connection's request cannot clear this connection's barrier.
      return this.recovery.has(key) && this.feed.connected !== false ? this.resync(symbol, tf) : 0;
    }
    this.reconcileRequests.delete(s); // Recovery invalidates any older reconciliation response.
    const generation = this.connectionGeneration,
      revision = this.wsRevision;
    const task = this.repairSeries(s, generation, revision);
    this.resyncs.set(key, task);
    try {
      return await task;
    } finally {
      if (this.resyncs.get(key) === task) this.resyncs.delete(key);
    }
  }

  /** Bounded recovery avoids serially delaying hundreds of series or flooding REST. */
  async resyncAll(): Promise<void> {
    const generation = this.connectionGeneration;
    const queue = this.tracked().filter((s) => s.loaded);
    await Promise.all(
      Array.from({ length: Math.min(4, queue.length) }, async () => {
        while (queue.length && this.feed.connected !== false && generation === this.connectionGeneration) {
          const s = queue.shift()!;
          try {
            await this.resync(s.symbol, s.tf);
          } catch (e: any) {
            log.warn(`resync failed ${s.symbol} ${s.tf}: ${e?.message ?? e}`);
          }
        }
      }),
    );
  }

  private async repairSeries(s: Series, generation: number, revision: number): Promise<number> {
    const { symbol, tf } = s,
      key = CandleStore.key(symbol, tf);
    const last = s.bars.at(-1);
    const secs = TF_SECONDS[tf];
    const anchor = this.recovery.get(key)?.from ?? last?.time;
    const startSec =
      anchor !== undefined
        ? Math.floor(anchor / 1000) - secs
        : Math.floor(Date.now() / 1000) - secs * s.maxBars;
    const fresh = await this.rest.candles(symbol, tf, startSec, Math.floor(Date.now() / 1000));
    if (generation !== this.connectionGeneration || this.series.get(key) !== s) return 0;
    let n = 0;
    for (const c of fresh) {
      if ((this.wsVersions.get(s)?.get(c.time * 1000) ?? 0) > revision) continue;
      if (
        this.merge(
          s,
          { time: c.time * 1000, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume },
          'rest',
        )
      )
        n++;
    }
    n += await this.checkGaps(s, 'resync');
    if (generation !== this.connectionGeneration || this.feed.connected === false) return n;
    // Empty/error responses cannot certify that the interrupted candle is whole.
    if (fresh.length) this.recovery.delete(key);
    if (fresh.length || n) this.announceLatestClosed(s, true);
    return n;
  }

  // ---- integrity ----

  integrity(): IntegrityStatus {
    return { ...this.status, delisted: [...this.delisted], reconcile: { ...this.status.reconcile } };
  }

  /** Gaps currently present in a tracked series (pure inspection, no backfill). */
  gapsIn(symbol: string, tf: string): number[] {
    const s = this.series.get(CandleStore.key(symbol, tf));
    return s
      ? findGaps(
          s.bars.map((b) => b.time),
          TF_SECONDS[tf] * 1000,
        )
      : [];
  }

  /**
   * Detect and backfill missing bars in a series. Only one backfill runs per series at a time;
   * gap times REST cannot supply are remembered as unfillable so they are reported once.
   * Returns the number of bars inserted.
   */
  async checkGaps(s: Series, reason: string): Promise<number> {
    if (s.backfilling) return s.backfilling;
    const tfMs = TF_SECONDS[s.tf] * 1000;
    const missing = findGaps(
      s.bars.map((b) => b.time),
      tfMs,
    ).filter((t) => !s.unfillable.has(t));
    if (!missing.length) return 0;
    this.status.gapsFound += missing.length;
    this.report({
      at: Date.now(),
      type: 'gap',
      symbol: s.symbol,
      tf: s.tf,
      missing: missing.slice(0, 50),
      detail: `${missing.length} missing bar(s) detected on ${reason}`,
    });
    s.backfilling = this.backfillGaps(s, missing).finally(() => {
      s.backfilling = null;
    });
    return s.backfilling;
  }

  private async backfillGaps(s: Series, missing: number[]): Promise<number> {
    const startSec = Math.floor(missing[0] / 1000) - TF_SECONDS[s.tf];
    const endSec = Math.floor(missing[missing.length - 1] / 1000) + 2 * TF_SECONDS[s.tf];
    let inserted = 0;
    try {
      const fresh = await this.rest.candles(
        s.symbol,
        s.tf,
        startSec,
        Math.min(endSec, Math.floor(Date.now() / 1000)),
        missing.length + 10,
      );
      const want = new Set(missing);
      const filledTimes: number[] = [];
      for (const c of fresh) {
        const t = c.time * 1000;
        if (!want.has(t)) continue;
        if (
          this.merge(
            s,
            { time: t, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume },
            'rest',
            true,
          )
        ) {
          inserted++;
          filledTimes.push(t);
        }
        want.delete(t);
      }
      for (const t of want) s.unfillable.add(t);
      if (s.unfillable.size > 500) s.unfillable = new Set([...s.unfillable].slice(-500));
      this.status.gapsFilled += inserted;
      this.status.barsBackfilled += inserted;
      this.status.gapsUnfillable += want.size;
      if (inserted)
        this.report({
          at: Date.now(),
          type: 'gap-filled',
          symbol: s.symbol,
          tf: s.tf,
          filled: inserted,
          missing: filledTimes.slice(0, 50),
          detail: `backfilled ${inserted} bar(s) from REST`,
        });
      if (want.size)
        this.report({
          at: Date.now(),
          type: 'gap-unfillable',
          symbol: s.symbol,
          tf: s.tf,
          missing: [...want].slice(0, 50),
          detail: `${want.size} bar(s) not available from REST (no trades on the exchange in that period)`,
        });
      // A filled bar that is now the newest closed bar never had its close announced: announce it once so scanners re-run on it.
      if (inserted) this.announceLatestClosed(s, true);
    } catch (e: any) {
      this.status.backfillErrors++;
      this.report({
        at: Date.now(),
        type: 'backfill-error',
        symbol: s.symbol,
        tf: s.tf,
        detail: String(e?.message ?? e).slice(0, 200),
      });
    }
    return inserted;
  }

  /** Compare the local clock with an exchange timestamp in milliseconds (ws ticker, REST ticker). */
  noteExchangeTime(ms: number, source: 'ws' | 'rest') {
    if (!Number.isFinite(ms) || ms <= 0) return;
    const now = Date.now(),
      drift = now - ms;
    // network latency makes the exchange look "behind"; keep the value nearest zero over a short window
    const prev = this.status.driftMs;
    const newWindow =
      this.driftWindowAt === null || now - this.driftWindowAt >= 60_000 || now < this.driftWindowAt;
    if (newWindow) this.driftWindowAt = now;
    this.status.driftMs = prev === null || newWindow || Math.abs(drift) < Math.abs(prev) ? drift : prev;
    this.status.driftCheckedAt = now;
    if (Math.abs(this.status.driftMs) > this.driftWarnMs && Date.now() - this.lastDriftWarnAt > 300_000) {
      this.lastDriftWarnAt = Date.now();
      this.status.driftWarnings++;
      this.report({
        at: Date.now(),
        type: 'clock-drift',
        driftMs: this.status.driftMs,
        detail: `local clock is ${(this.status.driftMs / 1000).toFixed(2)}s ${this.status.driftMs > 0 ? 'ahead of' : 'behind'} Delta (${source})`,
      });
    }
  }

  /** REST-based drift check (used when no websocket tickers arrive). */
  async checkClockDrift(): Promise<number | null> {
    const sym = [...this.series.values()][0]?.symbol ?? 'BTCUSD';
    try {
      const t0 = Date.now();
      const t = await this.rest.ticker(sym);
      const rtt = Date.now() - t0;
      const ms = toMs(Number(t?.timestamp));
      if (Number.isFinite(ms)) this.noteExchangeTime(ms + rtt / 2, 'rest'); // the server stamped it roughly half a round trip ago
    } catch (e: any) {
      log.debug(`clock check failed: ${e?.message ?? e}`);
    }
    return this.status.driftMs;
  }

  /** Symbol lifecycle: tracked symbols missing from `/v2/products` (delisted) or with a changed tick size. */
  async checkSymbols(): Promise<{ delisted: string[]; changed: string[] }> {
    const changed: string[] = [];
    let products: Map<string, DeltaProduct>;
    try {
      products = await this.rest.products(true);
    } catch (e: any) {
      log.debug(`product check failed: ${e?.message ?? e}`);
      return { delisted: [...this.delisted], changed };
    }
    if (products.size === 0) return { delisted: [...this.delisted], changed };
    const symbols = new Set([...this.series.values()].map((s) => s.symbol));
    for (const sym of symbols) {
      let p = products.get(sym);
      // the list endpoint is paged (200 per page); confirm with the single-product endpoint before calling anything delisted
      if (!p) {
        try {
          const single = await this.rest.product(sym);
          if (single && (single.state ?? 'live') === 'live') p = single;
        } catch {
          /* treat as missing */
        }
      }
      if (!p) {
        if (!this.delisted.has(sym)) {
          this.delisted.add(sym);
          this.report({
            at: Date.now(),
            type: 'delisted',
            symbol: sym,
            detail: `${sym} is no longer listed as a live perpetual on Delta`,
          });
        }
        continue;
      }
      if (this.delisted.delete(sym)) log.info(`${sym} is listed again`);
      const prev = this.products.get(sym);
      if (
        prev &&
        (prev.tickSize !== String(p.tick_size) || prev.contractValue !== String(p.contract_value))
      ) {
        changed.push(sym);
        this.status.tickSizeChanges++;
        this.report({
          at: Date.now(),
          type: 'tick-size',
          symbol: sym,
          detail: `${sym} tick size ${prev.tickSize} → ${p.tick_size}, contract value ${prev.contractValue} → ${p.contract_value} (restart to apply)`,
        });
      }
      this.products.set(sym, { tickSize: String(p.tick_size), contractValue: String(p.contract_value) });
    }
    this.status.symbolsCheckedAt = Date.now();
    return { delisted: [...this.delisted], changed };
  }

  /** Periodic integrity work: gap scan of every series, REST clock check, symbol lifecycle. */
  startMaintenance(opts: { intervalMs?: number; driftWarnMs?: number; reconcileDelaysMs?: number[] } = {}) {
    this.stopMaintenance();
    if (opts.driftWarnMs) this.driftWarnMs = opts.driftWarnMs;
    this.reconcileDelays =
      opts.reconcileDelaysMs ?? reconcileDelaysFromEnv(process.env.VNEDGE_CANDLE_RECONCILE_MS);
    this.closeTicker = setInterval(() => this.announceDueCloses(), 250);
    this.closeTicker.unref();
    let ticks = 0;
    this.maintenance = setInterval(() => {
      ticks++;
      for (const s of this.series.values())
        if (s.loaded)
          void this.checkGaps(s, 'periodic scan').catch(() => {
            /* reported inside */
          });
      // A series whose websocket has gone quiet stops announcing bar closes, and a bar close is the
      // only thing that runs a scanner — so pull it from REST instead of waiting. If the exchange has
      // nothing newer either, the market is dormant rather than broken and nothing is wrong.
      for (const s of this.series.values()) {
        if (!s.loaded || s.backfilling || this.resyncs.has(CandleStore.key(s.symbol, s.tf))) continue;
        const tfMs = TF_SECONDS[s.tf] * 1000;
        const lastClose = (s.bars.at(-1)?.time ?? 0) + tfMs;
        if (!this.recovery.has(CandleStore.key(s.symbol, s.tf)) && Date.now() - lastClose < 2 * tfMs) {
          s.dormant = false;
          continue;
        }
        void this.resync(s.symbol, s.tf)
          .then((n) => {
            s.dormant = n === 0;
          })
          .catch((e) => log.warn(`quiet-series resync failed ${s.symbol} ${s.tf}: ${e?.message ?? e}`));
      }
      if (
        ticks % 2 === 1 &&
        (this.status.driftCheckedAt === null || Date.now() - this.status.driftCheckedAt > 120_000)
      )
        void this.checkClockDrift();
      if (ticks % 10 === 1) void this.checkSymbols();
    }, opts.intervalMs ?? 60_000);
    this.maintenance.unref();
  }

  stopMaintenance() {
    this.reconcileEpoch++;
    if (this.maintenance) {
      clearInterval(this.maintenance);
      this.maintenance = null;
    }
    if (this.closeTicker) {
      clearInterval(this.closeTicker);
      this.closeTicker = null;
    }
    this.reconcileDelays = [];
    for (const t of this.reconcileTimers) clearTimeout(t);
    this.reconcileTimers.clear();
    this.reconcileQueue = [];
  }

  // ---- reconciliation of closed bars with the exchange's final candle ----

  /** Ask REST for the bar at each configured delay after it was announced closed. */
  private scheduleReconcile(s: Series, barTime: number) {
    // the scanners run on 15m and above; 1m bars drive paper fills and close every minute on every market
    if (!(TF_SECONDS[s.tf] >= RECONCILE_MIN_TF_SECONDS)) return;
    for (const delay of this.reconcileDelays) {
      const timer = setTimeout(() => {
        this.reconcileTimers.delete(timer);
        this.reconcileQueue.push({ s, barTime });
        this.pumpReconcile();
      }, delay);
      timer.unref();
      this.reconcileTimers.add(timer);
    }
  }

  private pumpReconcile() {
    if (Date.now() < this.reconcilePausedUntil) {
      this.reconcileQueue = [];
      return;
    }
    while (this.reconcileActive < RECONCILE_CONCURRENCY && this.reconcileQueue.length) {
      const job = this.reconcileQueue.shift()!;
      this.reconcileActive++;
      void this.reconcileBars(job.s, job.barTime)
        .catch((e) => {
          this.status.reconcile.errors++;
          if (e?.status === 429 || /rate/i.test(String(e?.code ?? e?.message ?? '')))
            this.reconcilePausedUntil = Date.now() + RECONCILE_BACKOFF_MS;
          log.debug(`reconcile ${job.s.symbol} ${job.s.tf} failed: ${e?.message ?? e}`);
        })
        .finally(() => {
          this.reconcileActive--;
          this.pumpReconcile();
        });
    }
  }

  /**
   * Compare the newest closed bars of a series, ending at `barTime`, with REST's candles and replace any stored bar
   * that differs. Only bars already announced closed are touched, never the forming bar, and gaps stay `checkGaps`'
   * work. A replaced bar emits `revision` like any late change. Returns the number of bars replaced.
   */
  async reconcileBars(s: Series, barTime: number): Promise<number> {
    const key = CandleStore.key(s.symbol, s.tf);
    const generation = this.connectionGeneration;
    const epoch = this.reconcileEpoch;
    const request = {};
    this.reconcileRequests.set(s, request);
    const usable = () =>
      generation === this.connectionGeneration &&
      epoch === this.reconcileEpoch &&
      this.reconcileRequests.get(s) === request &&
      !this.resyncs.has(key) &&
      s.loaded &&
      !s.backfilling &&
      this.series.get(key) === s &&
      !this.recovery.has(key) &&
      this.feed.connected !== false;
    if (!usable()) return 0;
    const secs = TF_SECONDS[s.tf];
    if (!secs) return 0;
    const fromSec = Math.floor(barTime / 1000) - (RECONCILE_BARS - 1) * secs;
    const fresh = await this.rest.candles(
      s.symbol,
      s.tf,
      fromSec,
      Math.floor(barTime / 1000) + secs,
      20_000,
      { retries: 0 },
    );
    // the connection may have dropped or the series been repaired while REST answered; that path owns the series now
    if (!usable()) return 0;
    const st = this.status.reconcile;
    st.passes++;
    st.lastAt = Date.now();
    let revised = 0,
      compared = 0;
    const settled = this.reconciled.get(s) ?? new Set<number>();
    for (const c of fresh) {
      const time = c.time * 1000;
      if (time > s.lastClosedEmitted) continue;
      const mine = s.bars.findLast((b) => b.time === time);
      if (!mine) continue;
      compared++;
      st.barsChecked++;
      settled.add(time);
      const next: Bar = { time, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume };
      if (
        mine.open === next.open &&
        mine.high === next.high &&
        mine.low === next.low &&
        mine.close === next.close &&
        mine.volume === next.volume
      )
        continue;
      const closeBps = mine.close === next.close ? 0 : (Math.abs(mine.close - next.close) / next.close) * 1e4;
      this.merge(s, next, 'rest');
      revised++;
      st.barsRevised++;
      if (closeBps > 0) {
        st.closeRevised++;
        st.maxCloseBps = Math.max(st.maxCloseBps, Math.round(closeBps * 10) / 10);
      }
    }
    if (settled.size) {
      while (settled.size > s.maxBars + 50) settled.delete(settled.values().next().value!);
      this.reconciled.set(s, settled);
    }
    this.noteReconcile(compared, revised);
    return revised;
  }

  /** One summary line per minute rather than a line per bar: a wave of closes revises dozens of series at once. */
  private noteReconcile(checked: number, revised: number) {
    const l = this.reconcileLog;
    l.checked += checked;
    l.revised += revised;
    const now = Date.now();
    if (now - l.at < RECONCILE_LOG_EVERY_MS) return;
    if (l.revised > 0) {
      const st = this.status.reconcile;
      log.info(
        `reconciled closed bars with the exchange: ${l.revised} of ${l.checked} bar(s) replaced since the last report ` +
          `(${st.barsRevised} of ${st.barsChecked} in total; largest close change ${st.maxCloseBps} bps)`,
      );
    }
    l.at = now;
    l.checked = 0;
    l.revised = 0;
  }

  /**
   * A bar is closed when its period has ended, not when the next trade arrives. The websocket only
   * reports a close through the first candle of the following period, which on a thin market can be
   * twenty minutes or more after the hour (PIEVERSE 1h: up to 53 minutes measured, decision 74), and a
   * scanner that runs that late reads a price that has already moved. Announce every bar whose period
   * ended `CLOSE_GRACE_MS` ago; the grace lets the period's last prints land. Exactly-once is kept by
   * `lastClosedEmitted`, so the websocket path and this one never announce the same bar twice.
   */
  announceDueCloses(now = Date.now()): number {
    let n = 0;
    // decision 184: with the feed down the bar in hand is a fragment; its close is announced by the resync that completes it
    if (this.feed.connected === false) return 0;
    for (const s of this.series.values()) {
      if (!s.loaded || s.backfilling || this.recovery.has(CandleStore.key(s.symbol, s.tf))) continue;
      const last = s.bars.at(-1);
      if (!last || last.time <= s.lastClosedEmitted) continue;
      if (now - (last.time + TF_SECONDS[s.tf] * 1000) < CLOSE_GRACE_MS) continue;
      this.emitClosed(s, last, now);
      n++;
    }
    return n;
  }

  private report(ev: IntegrityEvent) {
    this.status.lastEvent = ev;
    const line = `${ev.type} ${ev.symbol ?? ''} ${ev.tf ?? ''}: ${ev.detail ?? ''}`
      .replace(/\s+/g, ' ')
      .trim();
    if (ev.type === 'gap-filled') log.info(line);
    else if (ev.type === 'gap') log.warn(line);
    else log.warn(line);
    this.emit('integrity', ev);
  }

  /** Emit `closed` for the newest closed bar of a series unless it was already announced. */
  private announceLatestClosed(s: Series, historical = false) {
    if (!s.loaded) return;
    for (let i = s.bars.length - 1; i >= 0; i--) {
      if (this.isClosed(s.tf, s.bars[i].time)) {
        this.emitClosed(s, s.bars[i], Date.now(), historical);
        return;
      }
    }
  }

  private emitClosed(s: Series, bar: Bar, now = Date.now(), recovered = false) {
    if (
      this.feed.connected === false ||
      bar.time <= s.lastClosedEmitted ||
      this.recovery.has(CandleStore.key(s.symbol, s.tf))
    )
      return;
    const snapshots = this.announced.get(s) ?? new Map<number, Bar>();
    snapshots.set(bar.time, { ...bar });
    while (snapshots.size > s.maxBars + 50) snapshots.delete(snapshots.keys().next().value!);
    this.announced.set(s, snapshots);
    s.lastClosedEmitted = bar.time;
    s.lastClosedAt = now;
    // announced more than one timeframe after the period ended → we are catching up, not live
    const historical = recovered || now - (bar.time + TF_SECONDS[s.tf] * 1000) > TF_SECONDS[s.tf] * 1000;
    this.emit('closed', {
      symbol: s.symbol,
      tf: s.tf,
      bar: { ...bar },
      historical,
      receivedAt: now,
      sourceUpdatedUs: this.sourceUpdates.get(s)?.get(bar.time) ?? null,
    });
    // a live close only: a bar announced while catching up is already REST's version or is being repaired from it
    if (!historical) this.scheduleReconcile(s, bar.time);
  }

  private async backfill(s: Series): Promise<void> {
    const secs = TF_SECONDS[s.tf];
    if (!secs) throw new Error(`unsupported timeframe ${s.tf}`);
    const list = await this.rest.recentCandles(s.symbol, s.tf, s.maxBars, secs);
    const bars: Bar[] = list.map((c) => ({
      time: c.time * 1000,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume,
    }));
    // merge with anything the websocket delivered while we were loading
    const existing = s.bars;
    s.bars = [...new Map(bars.map((b) => [b.time, b])).values()].sort((a, b) => a.time - b.time);
    for (const b of existing) this.merge(s, b, 'ws', true);
    s.loaded = true;
    s.loadedAt = Date.now();
    // history already ends in closed bars; never announce those again
    const lastClosedInHistory = [...s.bars].reverse().find((b) => this.isClosed(s.tf, b.time));
    if (lastClosedInHistory) s.lastClosedEmitted = Math.max(s.lastClosedEmitted, lastClosedInHistory.time);
    log.info(
      `backfilled ${s.symbol} ${s.tf}: ${s.bars.length} bars (${new Date(s.bars[0]?.time ?? 0).toISOString().slice(0, 16)} → now)`,
    );
    this.emit('loaded', { symbol: s.symbol, tf: s.tf, bars: s.bars.length });
    const gaps = findGaps(
      s.bars.map((b) => b.time),
      secs * 1000,
    );
    if (gaps.length)
      void this.checkGaps(s, 'initial backfill').catch(() => {
        /* reported inside */
      });
  }

  private onWsCandle(c: WsCandle) {
    const s = this.series.get(CandleStore.key(c.symbol, c.resolution));
    if (!s) return;
    const receivedAt = c.receivedAt ?? Date.now();
    const updates = this.sourceUpdates.get(s) ?? new Map<number, number>();
    const order = c.updatedUs ?? c.updatedMs * 1000;
    const reason =
      !Number.isFinite(receivedAt) ||
      receivedAt <= 0 ||
      !Number.isSafeInteger(c.candleStartMs) ||
      c.candleStartMs <= 0
        ? 'invalid candle start'
        : !Number.isFinite(c.updatedMs) ||
            c.updatedMs <= 0 ||
            !Number.isSafeInteger(order) ||
            Math.floor(order / 1000) !== c.updatedMs
          ? 'unknown candle update time'
          : c.updatedMs < c.candleStartMs - 2000
            ? 'candle update predates period'
            : c.updatedMs > receivedAt + 2000 || c.candleStartMs > receivedAt + 2000
              ? 'future candle time'
              : ![c.open, c.high, c.low, c.close, c.volume].every(Number.isFinite) ||
                  Math.min(c.open, c.high, c.low, c.close) <= 0 ||
                  c.volume < 0 ||
                  c.high < Math.max(c.open, c.close, c.low) ||
                  c.low > Math.min(c.open, c.close)
                ? 'invalid candle prices or volume'
                : order < (updates.get(c.candleStartMs) ?? 0)
                  ? 'out-of-order candle update'
                  : null;
    this.emit('observation', {
      symbol: s.symbol,
      tf: s.tf,
      candle: { ...c },
      receivedAt,
      accepted: !reason,
      reason,
    });
    if (reason) return;
    updates.set(c.candleStartMs, order);
    while (updates.size > s.maxBars + 50) updates.delete(updates.keys().next().value!);
    this.sourceUpdates.set(s, updates);
    const versions = this.wsVersions.get(s) ?? new Map<number, number>();
    versions.set(c.candleStartMs, ++this.wsRevision);
    while (versions.size > s.maxBars + 50) versions.delete(versions.keys().next().value!);
    this.wsVersions.set(s, versions);
    const bar: Bar = {
      time: c.candleStartMs,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume,
    };
    this.merge(s, bar, 'ws');
  }

  /**
   * Insert/replace a bar. Returns true if the series changed. Emits `bar` for the
   * updated bar and `closed` for the previous bar when a newer bar first appears.
   */
  private merge(s: Series, bar: Bar, source: 'ws' | 'rest', quiet = false): boolean {
    // REST has already settled this bar; a late websocket update carries the websocket's partial version of it
    if (source === 'ws' && this.reconciled.get(s)?.has(bar.time)) return false;
    const bars = s.bars;
    const last = bars.at(-1);
    const previous =
      last?.time === bar.time
        ? last
        : bar.time < (last?.time ?? 0)
          ? bars.find((b) => b.time === bar.time)
          : undefined;
    if (source === 'ws' && previous && s.loaded) {
      bar.high = Math.max(bar.high, previous.high);
      bar.low = Math.min(bar.low, previous.low);
    }
    const revision = bar.time <= s.lastClosedEmitted;
    if (
      revision &&
      previous &&
      ['open', 'high', 'low', 'close', 'volume'].some(
        (key) => previous[key as keyof Bar] !== bar[key as keyof Bar],
      )
    )
      this.emit('revision', {
        symbol: s.symbol,
        tf: s.tf,
        source,
        receivedAt: Date.now(),
        previous: { ...previous },
        bar: { ...bar },
        announced: this.announced.get(s)?.get(bar.time) ?? null,
        historical: true,
      });
    if (!last || bar.time > last.time) {
      // new bar started → previous bar is closed; a jump of more than one timeframe means bars are missing in between
      // decision 184: announced only once the local clock agrees the bar is over; otherwise the clock ticker announces it,
      // so a run never reads the series with the announced bar filtered out as still forming
      const announce =
        Boolean(last) && !quiet && s.loaded && source === 'ws' && this.isClosed(s.tf, last!.time);
      const jumped = Boolean(last) && s.loaded && bar.time - last!.time > TF_SECONDS[s.tf] * 1500;
      if (announce) this.emitClosed(s, last!);
      bars.push(bar);
      if (bars.length > s.maxBars + 50) bars.splice(0, bars.length - s.maxBars);
      // a bar pulled from REST describes a period that has already ended (resync / gap fill)
      if (!quiet && s.loaded)
        this.emit('bar', {
          symbol: s.symbol,
          tf: s.tf,
          bar: { ...bar },
          closed: false,
          historical: source === 'rest' || revision,
        });
      if (jumped && !quiet)
        void this.checkGaps(s, 'bar close').catch(() => {
          /* reported inside */
        });
      return true;
    }
    if (bar.time === last.time) {
      bars[bars.length - 1] = bar;
      if (!quiet && s.loaded)
        this.emit('bar', {
          symbol: s.symbol,
          tf: s.tf,
          bar: { ...bar },
          closed: false,
          historical: source === 'rest' || revision,
        });
      return true;
    }
    // older bar: binary insert/replace
    let lo = 0,
      hi = bars.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (bars[mid].time === bar.time) {
        bars[mid] = bar;
        return true;
      }
      if (bars[mid].time < bar.time) lo = mid + 1;
      else hi = mid - 1;
    }
    bars.splice(lo, 0, bar);
    return true;
  }
}
