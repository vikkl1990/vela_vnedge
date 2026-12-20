import type { ExitBook, ExitIntent } from '../paper/exitExecution.ts';
export interface ExitPumpEvent {
  kind: 'loop-delay' | 'cache' | 'fetch' | 'eth-depth';
  at: number;
  symbol?: string;
  book?: number;
  readyAt?: number;
  startedAt?: number;
  receivedAt?: number;
  exchangeAt?: number;
  delayMs?: number;
  error?: string;
}
type PumpDeps = {
  pending: () => ExitIntent[];
  fetch: (symbol: string, readyAt: number) => Promise<ExitBook>;
  apply: (symbol: string, book: ExitBook | null, at: number) => void;
  now?: () => number;
  cached?: (symbol: string, readyAt: number, at: number) => ExitBook | null;
  // Optional Paper-only delivery. A feed callback must never settle other desks.
  applyEthPaper?: (book: ExitBook, at: number) => void;
  paperExposure?: () => boolean;
  observe?: (event: ExitPumpEvent) => void;
};

/** Public-read adapter. One request serves both books; no exchange order endpoint is used. */
export class PaperExitPump {
  private stopped = false;
  private busy = new Map<string, number>();
  private last = new Map<string, number>();
  private nextRequestAt = 0;
  private lastTick: number | null = null;
  private cachedApplied = new Map<string, string>();
  private nextEthReady = Infinity;
  private deps: PumpDeps;
  constructor(deps: PumpDeps) {
    this.deps = deps;
  }
  private observe(event: ExitPumpEvent) {
    try {
      this.deps.observe?.(event);
    } catch {
      /* Diagnostics cannot prevent a protective exit. */
    }
  }
  private offer(i: ExitIntent, now: number, packetAt?: number) {
    const b = this.deps.cached?.(i.symbol, i.ready_at, now);
    if (
      !b ||
      b.receivedAt < i.ready_at ||
      (packetAt !== undefined && (b.receivedAt !== packetAt || b.exchangeAt < i.ready_at)) ||
      [b.receivedAt, b.exchangeAt].some((t) => !Number.isFinite(t) || t <= 0 || t > now || now - t > 1000)
    )
      return;
    // Distinct updates within a millisecond may replenish a partial fill.
    const key = JSON.stringify([b.receivedAt, b.exchangeAt, b.bids, b.asks]);
    if (this.cachedApplied.get(i.symbol) === key) return;
    this.cachedApplied.set(i.symbol, key);
    this.observe({
      kind: packetAt === undefined ? 'cache' : 'eth-depth',
      at: now,
      symbol: i.symbol,
      book: i.book,
      readyAt: i.ready_at,
      receivedAt: b.receivedAt,
      exchangeAt: b.exchangeAt,
    });
    if (packetAt !== undefined) this.deps.applyEthPaper!(b, now);
    else this.deps.apply(i.symbol, b, now);
  }
  // Polling arms the fast path. The hint is never authority to fill. Most
  // packets require no ledger read, book copy, network call or timer reset.
  onEthDepth(packetAt: number) {
    if (
      this.stopped ||
      !this.deps.applyEthPaper ||
      !Number.isSafeInteger(packetAt) ||
      packetAt < this.nextEthReady
    )
      return;
    const now = this.deps.now?.() ?? Date.now();
    if (now < this.nextEthReady) return;
    try {
      const current = this.earliestEth(this.deps.pending());
      if (current && current.ready_at <= now) this.offer(current, now, packetAt);
    } catch {
      // Preserve the durable pending intent and the regular timer/REST retry.
    }
  }
  private earliestEth(rows: ExitIntent[]) {
    let first: ExitIntent | undefined;
    for (const i of rows)
      if (i.book === 0 && i.symbol === 'ETHUSD' && (!first || i.ready_at < first.ready_at)) first = i;
    this.nextEthReady = first?.ready_at ?? Infinity;
    return first;
  }
  tick() {
    if (this.stopped) return;
    const now = this.deps.now?.() ?? Date.now();
    if (this.lastTick !== null && now - this.lastTick > 1000)
      this.observe({ kind: 'loop-delay', at: now, delayMs: now - this.lastTick - 100 });
    this.lastTick = now;
    // A verified stream does not consume a REST slot. In particular, a slow public
    // request for research must not hold an already executable account exit.
    const pending = this.deps.pending();
    if (this.deps.applyEthPaper) this.earliestEth(pending);
    const due = pending
      .filter((i) => i.ready_at <= now)
      .sort((a, b) => (a.book === 0 ? 0 : 1) - (b.book === 0 ? 0 : 1) || a.ready_at - b.ready_at);
    const symbols = new Set<string>();
    for (const i of due) {
      if (symbols.has(i.symbol)) continue;
      symbols.add(i.symbol);
      try {
        this.offer(i, now);
      } catch {
        /* Durable engine intent remains available for retry. */
      }
    }
    for (const s of this.cachedApplied.keys()) if (!symbols.has(s)) this.cachedApplied.delete(s);
    if (this.busy.size >= 2 || now < this.nextRequestAt) return;
    const i = this.deps
      .pending()
      .filter(
        (x) => x.ready_at <= now && !this.busy.has(x.symbol) && now - (this.last.get(x.symbol) ?? 0) >= 1000,
      )
      // Keep one slot available while account exposure exists; total concurrency and
      // request rate stay bounded. Without exposure, research may use both slots.
      .filter((x) => x.book === 0 || !this.deps.paperExposure?.() || ![...this.busy.values()].includes(2))
      .sort(
        (a, b) =>
          (a.book === 0 ? 0 : 1) - (b.book === 0 ? 0 : 1) ||
          (this.last.get(a.symbol) ?? 0) - (this.last.get(b.symbol) ?? 0) ||
          a.ready_at - b.ready_at,
      )[0];
    if (!i) return;
    this.busy.set(i.symbol, i.book);
    this.last.set(i.symbol, now);
    this.nextRequestAt = now + 250;
    void this.deps
      .fetch(i.symbol, i.ready_at)
      .then(
        (book) => {
          if (!this.stopped) {
            const at = this.deps.now?.() ?? Date.now();
            this.observe({
              kind: 'fetch',
              at,
              symbol: i.symbol,
              book: i.book,
              readyAt: i.ready_at,
              startedAt: now,
              receivedAt: book.receivedAt,
              exchangeAt: book.exchangeAt,
            });
            this.deps.apply(i.symbol, book, at);
          }
        },
        (error) => {
          if (!this.stopped) {
            const at = this.deps.now?.() ?? Date.now();
            this.observe({
              kind: 'fetch',
              at,
              symbol: i.symbol,
              book: i.book,
              readyAt: i.ready_at,
              startedAt: now,
              error: String(error?.message ?? error).slice(0, 200),
            });
            this.deps.apply(i.symbol, null, at);
          }
        },
      )
      .catch(() => {
        /* Engine logs atomic settlement errors; retry retains the intent. */
      })
      .finally(() => this.busy.delete(i.symbol));
  }
  stop() {
    this.stopped = true;
  }
}
