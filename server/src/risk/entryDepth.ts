import { depthFill, type EntryDepthSnapshot, type EntryAdmissionDepth } from '../paper/entryExecution.ts';
import { walkBook } from './marketGate.ts';
import { admissionCostPct } from '../paper/costs.ts';
/** Cost eligibility of an actual integer contract quantity on timestamped depth. */
export function freshDepthGate(inp: {
  now: number;
  deadlineAt?: number;
  receivedAt: number;
  exchangeAt: number;
  maxAgeMs: number;
  qty: number;
  contractValue: number;
  maker?: boolean;
  excludeCommission?: boolean;
  book: { bids: Array<[number, number]>; asks: Array<[number, number]> } | null;
  maxCostPct: number;
  fees: { feeRatePct: number; makerFeeRatePct?: number; feeTaxPct: number };
}) {
  const fail = (reason: string) => ({
    allowed: false,
    reason,
    notional: null as number | null,
    costPct: null as number | null,
  });
  if (inp.deadlineAt !== undefined && inp.now >= inp.deadlineAt) return fail('signal expired while waiting');
  if (!Number.isFinite(inp.now) || !Number.isFinite(inp.maxAgeMs) || inp.maxAgeMs <= 0)
    return fail('invalid freshness policy');
  for (const at of [inp.receivedAt, inp.exchangeAt]) {
    if (!Number.isFinite(at) || at <= 0) return fail('missing depth timestamp');
    if (at > inp.now + 2000) return fail('future depth timestamp');
    if (inp.now - at > inp.maxAgeMs) return fail('stale depth');
  }
  if (
    !Number.isInteger(inp.qty) ||
    inp.qty <= 0 ||
    !Number.isFinite(inp.contractValue) ||
    inp.contractValue <= 0
  )
    return fail('invalid contract quantity');
  if (!Number.isFinite(inp.maxCostPct) || inp.maxCostPct <= 0) return fail('invalid cost ceiling');
  if (
    !Number.isFinite(inp.fees.feeRatePct) ||
    inp.fees.feeRatePct < 0 ||
    !Number.isFinite(inp.fees.feeTaxPct) ||
    inp.fees.feeTaxPct < 0
  )
    return fail('invalid fees');
  const b = inp.book;
  if (!b || !b.bids.length || !b.asks.length) return fail('missing depth');
  if ([...b.bids, ...b.asks].some(([p, q]) => !Number.isFinite(p) || p <= 0 || !Number.isFinite(q) || q <= 0))
    return fail('malformed depth');
  const bid = Math.max(...b.bids.map((l) => l[0])),
    ask = Math.min(...b.asks.map((l) => l[0]));
  if (bid > ask) return fail('crossed depth');
  const notional = (inp.qty * inp.contractValue * (bid + ask)) / 2;
  const w = walkBook(b, notional);
  if (!w || !w.deep) return { ...fail('insufficient depth'), notional };
  const costPct = inp.excludeCommission
    ? w.crossPct * (inp.maker ? 0.5 : 1)
    : admissionCostPct(inp.fees, w.crossPct, { maker: inp.maker });
  return {
    allowed: costPct <= inp.maxCostPct,
    reason: costPct <= inp.maxCostPct ? 'passes cost gate' : 'cost exceeds ceiling',
    notional,
    costPct,
    crossingPct: w.crossPct,
  };
}

import type { AppConfig, PaperConfig } from '../config.ts';
import { toMs } from '../delta/ws.ts';
export interface EntryDepthRequest {
  symbol: string;
  qty: number;
  contractValue: number;
  maker?: boolean;
  at: number;
  book?: number;
  virtualQty?: number;
  fees?: Pick<PaperConfig, 'feeRatePct' | 'makerFeeRatePct' | 'feeTaxPct' | 'ethScannerPaper'>;
}
type RawBook = {
  buy: Array<{ price: string | number; size: string | number }>;
  sell: Array<{ price: string | number; size: string | number }>;
  timestamp?: unknown;
  last_updated_at?: unknown;
};
export interface DepthQuote {
  symbol: string;
  bid: number;
  ask: number;
  bidSize: number;
  askSize: number;
  receivedAt: number;
  exchangeAt: number;
}
interface DepthDependencies {
  cfg: () => AppConfig;
  book: (symbol: string) => Promise<RawBook>;
  now?: () => number;
  save?: (state: unknown) => void;
  quote?: (quote: DepthQuote) => void;
}
/** Bounded public reads, coalesced per symbol; checks always use the final sized quantity. */
export class EntryDepthGate {
  private cache = new Map<
    string,
    { requestedAt: number; receivedAt: number; exchangeAt: number; book: RawBook }
  >();
  private lastRetry = new Map<string, number>();
  private coordinated(symbol: string) {
    const cfg = this.deps.cfg();
    return (
      symbol === 'ETHUSD' &&
      cfg.runtimeProfile === 'eth-scalping' &&
      cfg.execution.mode === 'paper' &&
      !!cfg.ethScannerPaper
    );
  }
  private pending = new Map<string, Promise<void>>();
  private queue: Array<{ symbol: string; urgent: boolean; run: () => void }> = [];
  private active = 0;
  private background = 0;
  readonly counts = { requests: 0, errors: 0, checks: 0, blocked: 0 };
  private last: Array<Record<string, unknown>> = [];
  constructor(deps: DepthDependencies) {
    this.deps = deps;
  }
  private deps: DepthDependencies;
  private now() {
    return this.deps.now?.() ?? Date.now();
  }
  enabled(symbol?: string) {
    const m = this.deps.cfg().risk.marketGate;
    return !!(
      m?.enabled &&
      m.freshDepth &&
      (m.maxBookCostPct ?? 0) > 0 &&
      (!symbol || !m.exempt?.includes(symbol))
    );
  }
  get stats() {
    return {
      enabled: this.enabled(),
      ...this.counts,
      inFlight: this.active,
      queued: this.queue.length,
      last: this.last,
    };
  }
  async prepare(symbol: string, urgent = false, notBefore = 0): Promise<void> {
    if (!this.enabled(symbol)) return;
    const old = this.cache.get(symbol),
      now = this.now();
    const strict = this.coordinated(symbol) && notBefore > 0 && now >= notBefore;
    if (
      old &&
      (!strict || old.exchangeAt >= notBefore) &&
      old.receivedAt >= Math.min(notBefore, now) &&
      now - old.receivedAt < Math.min(2000, this.deps.cfg().paper.quoteMaxAgeMs) &&
      now - old.exchangeAt < Math.min(2000, this.deps.cfg().paper.quoteMaxAgeMs) &&
      old.exchangeAt <= now + 2000
    )
      return;
    const existing = this.pending.get(symbol);
    if (existing) {
      if (urgent) {
        const job = this.queue.find((j) => j.symbol === symbol);
        if (job) job.urgent = true;
      }
      return existing;
    }
    // Many tape ticks can wake the same waiting orders. Bound refreshes of
    // an old exchange snapshot without advancing any individual deadline.
    if (strict) {
      const previous = this.lastRetry.get(symbol) ?? -Infinity;
      if (previous >= notBefore && now - previous < 250) return;
      this.lastRetry.set(symbol, now);
    }
    if (this.queue.length >= (urgent ? 120 : 100)) {
      this.cache.delete(symbol);
      this.counts.errors++;
      return;
    }
    const task = new Promise<void>((resolve) => {
      const job = {
        symbol,
        urgent,
        run: () => {
          this.active++;
          if (!job.urgent) this.background++;
          this.counts.requests++;
          const requestedAt = this.now();
          void Promise.resolve()
            .then(() => this.deps.book(symbol))
            .then((book) => {
              if (!book || !Array.isArray(book.buy) || !Array.isArray(book.sell))
                throw Error('malformed depth response');
              const receivedAt = this.now(),
                exchangeAt = toMs(book.timestamp ?? book.last_updated_at, 0);
              this.cache.set(symbol, { book, requestedAt, receivedAt, exchangeAt });
              // An executable REST book already contains an executable top quote. Preserve
              // both clocks rather than waiting for an unrelated ticker/L1 update to arrive.
              const maxAge = this.deps.cfg().paper.quoteMaxAgeMs;
              if (
                maxAge > 0 &&
                exchangeAt > 0 &&
                exchangeAt <= receivedAt + 2000 &&
                receivedAt - exchangeAt <= maxAge &&
                book.buy.length &&
                book.sell.length &&
                [...book.buy, ...book.sell].every(
                  (l) =>
                    Number.isFinite(Number(l.price)) &&
                    Number(l.price) > 0 &&
                    Number.isFinite(Number(l.size)) &&
                    Number(l.size) > 0,
                )
              ) {
                const bid = Math.max(...book.buy.map((l) => Number(l.price))),
                  ask = Math.min(...book.sell.map((l) => Number(l.price)));
                if (bid <= ask) {
                  const bidSize = book.buy
                    .filter((l) => Number(l.price) === bid)
                    .reduce((n, l) => n + Number(l.size), 0);
                  const askSize = book.sell
                    .filter((l) => Number(l.price) === ask)
                    .reduce((n, l) => n + Number(l.size), 0);
                  try {
                    this.deps.quote?.({ symbol, bid, ask, bidSize, askSize, receivedAt, exchangeAt });
                  } catch {
                    /* quote publication cannot invalidate the cached book */
                  }
                }
              }
            })
            .catch(() => {
              this.cache.delete(symbol);
              this.counts.errors++;
            })
            .finally(() => {
              this.active--;
              if (!job.urgent) this.background--;
              this.pending.delete(symbol);
              resolve();
              this.drain();
            });
        },
      };
      this.queue.push(job);
    });
    this.pending.set(symbol, task);
    this.drain();
    return task;
  }
  private drain() {
    while (this.active < 4 && this.queue.length) {
      let i = this.queue.findIndex((j) => j.urgent);
      if (i < 0) {
        if (this.background >= 2) break;
        i = 0;
      }
      this.queue.splice(i, 1)[0].run();
    }
  }
  executionPrice(
    symbol: string,
    side: 'long' | 'short',
    qty: number,
    notBefore = 0,
    consumed = 0,
  ): { price?: number; reject?: string; depth?: EntryDepthSnapshot } {
    const snapshot = this.cache.get(symbol),
      now = this.now(),
      maxAge = this.deps.cfg().paper.quoteMaxAgeMs;
    if (
      !snapshot ||
      !(maxAge > 0) ||
      [snapshot.receivedAt, snapshot.exchangeAt].some(
        (t) => !Number.isFinite(t) || t <= 0 || t > now || now - t > maxAge,
      )
    )
      return { reject: 'fresh execution depth unavailable' };
    if (snapshot.receivedAt < notBefore || (this.coordinated(symbol) && snapshot.exchangeAt < notBefore))
      return { reject: 'depth predates entry arrival' };
    const b = snapshot.book;
    if (
      !b.buy.length ||
      !b.sell.length ||
      [...b.buy, ...b.sell].some(
        (l) =>
          !Number.isFinite(Number(l.price)) ||
          Number(l.price) <= 0 ||
          !Number.isFinite(Number(l.size)) ||
          Number(l.size) <= 0,
      )
    )
      return { reject: 'malformed execution depth' };
    if (Math.max(...b.buy.map((l) => Number(l.price))) > Math.min(...b.sell.map((l) => Number(l.price))))
      return { reject: 'crossed execution depth' };
    const f = depthFill(side === 'long' ? b.sell : b.buy, qty, side, consumed);
    if (f.coverage < 1 || f.vwap === null)
      return {
        reject: consumed > 0 ? 'observed entry depth already consumed' : 'insufficient execution depth',
      };
    const levels = (ls: RawBook['buy']) => ls.map((l) => ({ price: Number(l.price), size: Number(l.size) }));
    return {
      price: f.vwap,
      depth: {
        source: 'l2-rest',
        ...(this.coordinated(symbol) && notBefore > 0
          ? { requestedAt: snapshot.requestedAt, readyAt: notBefore }
          : {}),
        receivedAt: snapshot.receivedAt,
        exchangeAt: snapshot.exchangeAt,
        evaluatedAt: now,
        side,
        requestedQty: qty,
        vwap: f.vwap,
        ...(consumed ? { consumedQty: consumed } : {}),
        bids: levels(b.buy),
        asks: levels(b.sell),
      },
    };
  }
  check(req: EntryDepthRequest): {
    reject?: string;
    crossingPct?: number;
    admissionDepth?: EntryAdmissionDepth;
  } {
    if (!this.enabled(req.symbol)) return {};
    const c = this.deps.cfg(),
      snapshot = this.cache.get(req.symbol),
      at = this.now();
    const side = (ls: RawBook['buy']) =>
      ls.map((l) => [Number(l.price), Number(l.size) * req.contractValue] as [number, number]);
    const result = freshDepthGate({
      now: at,
      receivedAt: snapshot?.receivedAt ?? 0,
      exchangeAt: snapshot?.exchangeAt ?? 0,
      maxAgeMs: c.paper.quoteMaxAgeMs,
      qty: req.qty,
      contractValue: req.contractValue,
      maker: req.maker,
      excludeCommission: req.book === 0 && !!req.fees?.ethScannerPaper,
      book: snapshot ? { bids: side(snapshot.book.buy ?? []), asks: side(snapshot.book.sell ?? []) } : null,
      maxCostPct: c.risk.marketGate!.maxBookCostPct!,
      fees: { ...(req.fees ?? c.paper), feeTaxPct: (req.fees ?? c.paper).feeTaxPct ?? 0 },
    });
    this.counts.checks++;
    if (!result.allowed) this.counts.blocked++;
    this.last = [
      {
        at,
        symbol: req.symbol,
        qty: req.qty,
        book: req.book ?? null,
        virtualQty: req.virtualQty ?? null,
        maker: !!req.maker,
        ...result,
      },
      ...this.last,
    ].slice(0, 30);
    try {
      this.deps.save?.(this.stats);
    } catch {
      /* advisory telemetry cannot affect entry eligibility */
    }
    const levels = (ls: RawBook['buy']) => ls.map((l) => ({ price: Number(l.price), size: Number(l.size) }));
    return result.allowed && 'crossingPct' in result
      ? {
          crossingPct: result.crossingPct,
          ...(snapshot
            ? {
                admissionDepth: {
                  source: 'l2-rest' as const,
                  receivedAt: snapshot.receivedAt,
                  exchangeAt: snapshot.exchangeAt,
                  evaluatedAt: at,
                  checkedQty: req.qty,
                  contractValue: req.contractValue,
                  ...(req.virtualQty !== undefined ? { virtualQty: req.virtualQty } : {}),
                  bids: levels(snapshot.book.buy),
                  asks: levels(snapshot.book.sell),
                },
              }
            : {}),
        }
      : {
          reject: `risk market: fresh depth ${result.reason}${result.costPct !== null ? ` (${result.costPct.toFixed(3)}% for $${result.notional!.toFixed(0)})` : ''}`,
          ...('crossingPct' in result ? { crossingPct: result.crossingPct } : {}),
        };
  }
}

import type { PaperEngine } from '../paper/engine.ts';
/** Shadow dollars are synthetic. Test depth at a deployable account-equivalent quantity, never its research purse. */
export function wireEntryDepth(account: PaperEngine, shadow: PaperEngine, gate: EntryDepthGate) {
  account.prepareEntryDepth = (symbol) =>
    gate.prepare(
      symbol,
      true,
      Math.max(
        0,
        ...account
          .pendingEntries()
          .filter((p) => p.symbol === symbol && !p.limit)
          .map((p) => Math.max(p.dueAt, p.replacementClosedAt ?? 0)),
      ),
    );
  shadow.prepareEntryDepth = (symbol) =>
    gate.prepare(
      symbol,
      false,
      Math.max(
        0,
        ...shadow
          .pendingEntries()
          .filter((p) => p.symbol === symbol && !p.limit)
          .map((p) => p.dueAt),
      ),
    );
  account.entryDepthGate = (req) => gate.check({ ...req, book: 0 });
  account.marketDepthPrice = (symbol, side, qty, notBefore, consumed) =>
    gate.enabled(symbol) ? gate.executionPrice(symbol, side, qty, notBefore, consumed) : undefined;
  shadow.entryMarketQuantity = (req) => account.previewDepthQuantity(req);
  shadow.entryDepthGate = (req) =>
    gate.check({
      ...req,
      qty: req.executionPlan ? req.qty : account.previewDepthQuantity(req),
      virtualQty: req.qty,
      book: 2,
    });
  shadow.marketDepthPrice = (symbol, side, qty, notBefore) =>
    gate.enabled(symbol) ? gate.executionPrice(symbol, side, qty, notBefore) : undefined;
}
