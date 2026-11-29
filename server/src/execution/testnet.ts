import type { AdmissionProof } from './readiness.ts';
/**
 * Exchange executor: mirrors the paper account to Delta Exchange India (demo host unless production
 * is double-opted-in, see client.ts). Decision 46 made the exchange the authority on what filled:
 *
 *  - Every order is written to the ledger (`exchange_orders`) before it is sent, and its state after:
 *    intent → submitted → acknowledged → filled | cancelled | rejected | unknown.
 *  - An entry is sent as a market order and CONFIRMED: the paper position is restated to the size,
 *    price and fee the exchange reports, or voided if the exchange filled nothing. Only then is the
 *    bracket placed — protection is built from confirmed exposure, never from the paper's guess.
 *  - The bracket is a reduce-only stop-market (mark-price trigger) for the open size plus one
 *    reduce-only take-profit limit per leg. When the paper stop moves, the resting stop is EDITED in
 *    place; if the exchange refuses the edit, a new stop is placed before the old one is cancelled.
 *    Protection remains policy- and acknowledgement-dependent; a failed placement is surfaced.
 *  - A level exit the paper book detects (stop, break-even, target) is settled against the resting
 *    order: if the exchange filled it, the paper fill is restated to the exchange price; if it did
 *    not within `confirmSec`, that order is cancelled and the exit goes out at market.
 *  - A sweep every `sweepSec` catches fills the exchange made on its own (a stop triggered on mark
 *    price the candles did not show) and books them in the paper account at the exchange price.
 *  - On start, the ledger is settled against the exchange, brackets are rebuilt from it and verified
 *    against the exchange's open orders, a missing stop is re-placed, and stray orders carrying this
 *    bot's client-id prefix are cancelled. A paper position that has no ledger history is reported
 *    and left alone — this process never opens exposure it did not itself ask for.
 *  - `closeAll()` flattens the exchange account with reduce-only market orders (requires `confirm: true`).
 */
import type { AppConfig } from '../config.ts';
import { DeltaRequestError, type DeltaProduct } from '../delta/rest.ts';
import { randomUUID } from 'node:crypto';
import { logger } from '../log.ts';
import type { PaperEngine } from '../paper/engine.ts';
import { stopReason, type Position } from '../paper/logic.ts';
import {
  DryRunTransport,
  RestTransport,
  resolveHost,
  wirePayload,
  OrderValidationError,
  type ExchangeOrder,
  type ExchangeTransport,
  type OrderPayload,
} from './client.ts';
import { OrderLedger, type LedgerRow } from './ledger.ts';
import { ExecutionOutbox } from './outbox.ts';
import { ExecutionAccounting } from './accounting.ts';

const log = logger.scoped('execution');

/** Exit reasons handled by exchange-side bracket orders when brackets are enabled. */
const LEVEL_EXITS = new Set(['sl', 'be', 'trail', 'tp1', 'tp2', 'tp3', 'liquidation']);
const CID_PREFIX = 'vnedge-';

interface Leg {
  ledgerId: number;
  exchangeId: string;
  price: number;
  size: number;
  leg: number;
}
interface Bracket {
  positionId: number;
  symbol: string;
  product_id: number;
  stop: Leg | null;
  tps: Leg[];
}
export interface Drift {
  symbol: string;
  kind: 'size' | 'price' | 'orders' | 'orphan-position' | 'orphan-orders' | 'unmirrored';
  paper: number | string;
  exchange: number | string;
  detail: string;
}
export interface ReconcileReport {
  at: number;
  ok: boolean;
  drift: Drift[];
  positions: number;
  orders: number;
  error?: string;
}
export interface RecoveryReport {
  at: number;
  settled: number;
  restored: number;
  replacedStops: number;
  adoptedFills: number;
  cancelledStray: number;
  unmirrored: number[];
  notes: string[];
}

export interface ExecutorOptions {
  now?: () => number;
  reconcileSec?: number;
  sweepSec?: number;
  confirmSec?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

type Confirmation = {
  status: 'filled' | 'unfilled' | 'unknown';
  filledSize: number;
  avgPrice: number | null;
  fee: number | null;
  order?: ExchangeOrder | null;
};

export class ExchangeExecutor {
  admission?: (position: Position) => AdmissionProof | string;
  private entryProof(id: number) {
    if (this.transport.host !== 'production' || this.transport.dryRun) return null;
    const p = this.paper.position(id);
    if (!p) return 'production entry missing';
    const proof = this.admission?.(p) ?? 'production readiness check unavailable';
    if (typeof proof === 'string') return proof;
    if (proof.evaluatedAt > this.now() || proof.validUntil <= this.now() || !proof.identity)
      return 'production readiness approval expired';
    return proof;
  }
  readonly transport: ExchangeTransport;
  readonly ledger: OrderLedger;
  readonly outbox: ExecutionOutbox;
  readonly accounting: ExecutionAccounting;
  private paper: PaperEngine;
  private cfgRef: () => AppConfig;
  private products = new Map<string, DeltaProduct>();
  private brackets = new Map<number, Bracket>();
  private lastSeen = new Map<number, { sl: number | null; qtyOpen: number }>();
  /** Entries the exchange has not confirmed yet: no bracket until it does (the sweep keeps asking). */
  private unconfirmed = new Map<number, number>(); // positionId → ledger id
  /** Decision 165: the order leverage this process last set or saw per product; cleared on a failed call. */
  private leverage = new Map<number, number>();
  /** Positions whose fills are being booked FROM the exchange: their 'order' events must not be mirrored back. */
  private adopting = new Set<number>();
  private adoptingLedger: number | undefined;
  private timer: ReturnType<typeof setInterval> | null = null;
  private sweeper: ReturnType<typeof setInterval> | null = null;
  private now: () => number;
  private sleep: (ms: number) => Promise<void>;
  private opts: ExecutorOptions;
  lastReconcile: ReconcileReport | null = null;
  lastRecovery: RecoveryReport | null = null;
  private queue: Promise<void> = Promise.resolve();
  private started = false;
  private recoveryPending = false;
  private orderListener?: (o: any) => void;
  private positionListener?: (e: { type: string; position: Position }) => void;

  constructor(
    paper: PaperEngine,
    cfgRef: () => AppConfig,
    transport: ExchangeTransport,
    opts: ExecutorOptions = {},
  ) {
    this.paper = paper;
    this.cfgRef = cfgRef;
    this.transport = transport;
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    const scope = transport.dryRun ? `${transport.host}:dry-run` : transport.host;
    this.ledger = new OrderLedger(paper.store, this.now, scope);
    this.outbox = new ExecutionOutbox(paper.store, scope, this.now);
    this.accounting = new ExecutionAccounting(paper.store, scope, this.now);
    if (paper.book !== 0) throw new Error('exchange execution requires the account book');
    // Install before start(): fills can arrive while products and recovery are loading.
    paper.fillMode = 'mirrored';
    paper.executionIntent = (id, o) => {
      if (o.reason === 'funding') return;
      if (o.reason === 'entry' && !this.adopting.has(o.positionId)) {
        const proof = this.entryProof(o.positionId);
        if (typeof proof === 'string') throw Error(proof);
      }
      if (!this.adopting.has(o.positionId)) {
        this.outbox.record(id, o);
        this.accounting.register(id);
      } else if (this.adoptingLedger !== undefined) {
        this.ledger.link(this.adoptingLedger, id);
        this.accounting.register(id);
      }
    };
    this.mode = cfgRef().execution.mode;
    this.bracketEnabled = cfgRef().execution.bracket !== false;
  }

  /** Contracts the exchange still holds for positions the book considers closed. */
  strandedExposure(): Array<{
    positionId: number;
    symbol: string;
    qty: number;
    since: number;
    attempts: number;
  }> {
    return [...this.stranded].map(([id, s]) => ({
      positionId: id,
      symbol: s.symbol,
      qty: this.exposure.get(id) ?? 0,
      since: s.since,
      attempts: s.attempts,
    }));
  }
  /** Confirmed exposure, protection, or work that could still create exposure. */
  hasExposure(): boolean {
    return (
      this.outbox.pending().length > 0 ||
      this.ledger.unsettled().length > 0 ||
      this.brackets.size > 0 ||
      this.stranded.size > 0 ||
      [...this.exposure.values()].some((q) => q > 0)
    );
  }
  private refreshExposure(id: number) {
    const q = Math.max(0, this.ledger.filledExposure().find((r) => r.positionId === id)?.qty ?? 0);
    if (q > 0) this.exposure.set(id, q);
    else this.exposure.delete(id);
    return q;
  }
  private syncAccounting() {
    this.accounting.sync(this.paper, this.ledger);
  }
  private sourceOf(clientOrderId?: string): number | undefined {
    return clientOrderId
      ? this.paper.store.get<{ id: number }>(
          'SELECT source_order_id id FROM execution_commands WHERE client_order_id=? AND scope=?',
          clientOrderId,
          this.outbox.scope,
        )?.id
      : undefined;
  }

  /** Frozen at construction: the transport cannot change at runtime, so neither may what the executor says it is (review finding 2). */
  readonly mode: AppConfig['execution']['mode'];
  private readonly bracketEnabled: boolean;
  /** Contracts the exchange is confirmed to hold per position: entries filled minus exits filled. The paper book's opinion is not exposure. */
  private exposure = new Map<number, number>();
  /** Positions the paper book has closed while the exchange still holds contracts: protection stays, the sweep keeps closing the rest. */
  private stranded = new Map<
    number,
    { symbol: string; product_id: number; exitSide: 'buy' | 'sell'; since: number; attempts: number }
  >();
  private get confirmMs(): number {
    return (this.opts.confirmSec ?? this.cfgRef().execution.confirmSec ?? 15) * 1000;
  }
  private get pollMs(): number {
    return this.opts.pollMs ?? 500;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.loadProducts();
    if (this.transport.hasAuth) {
      try {
        const w = await this.transport.wallet();
        log.info(
          `${this.transport.host} connected (${this.transport.dryRun ? 'dry-run writes' : 'live writes'}): ${Array.isArray(w) ? w.length : 0} wallet entries`,
        );
      } catch (e: any) {
        log.error(`exchange init failed: ${e?.message ?? e}`);
      }
    } else
      log.warn(
        `execution ${this.mode} on ${this.transport.host}: no API keys → ${this.transport.dryRun ? 'payloads are logged only' : 'nothing can be sent'}`,
      );
    await this.enqueue(async () => {
      await this.recover();
      await this.drainOutbox();
    });
    this.orderListener = (o: any) => {
      if (!this.adopting.has(o.positionId)) void this.enqueue(() => this.drainOutbox());
    };
    this.positionListener = (e: { type: string; position: Position }) => {
      this.enqueue(() => this.onPosition(e));
    };
    this.paper.on('order', this.orderListener);
    this.paper.on('position', this.positionListener);
    await this.enqueue(() => this.drainOutbox());
    const sec = this.opts.reconcileSec ?? this.cfgRef().execution.reconcileSec;
    if (sec > 0)
      this.timer = setInterval(() => {
        this.reconcile().catch((e) => log.warn(`reconcile failed: ${e?.message ?? e}`));
      }, sec * 1000);
    const sweep = this.opts.sweepSec ?? this.cfgRef().execution.sweepSec ?? 10;
    if (sweep > 0)
      this.sweeper = setInterval(() => {
        this.enqueue(() => this.sweep());
      }, sweep * 1000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.sweeper) clearInterval(this.sweeper);
    this.timer = null;
    this.sweeper = null;
    if (this.orderListener) this.paper.off('order', this.orderListener);
    if (this.positionListener) this.paper.off('position', this.positionListener);
    this.orderListener = undefined;
    this.positionListener = undefined;
    this.started = false;
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(fn).catch((e) => log.error(`execution step failed: ${e?.message ?? e}`));
    return this.queue;
  }
  /** Wait until the order queue is idle, including work queued while waiting (tests). */
  async flush(): Promise<void> {
    let last: Promise<void>;
    do {
      last = this.queue;
      await last;
    } while (last !== this.queue);
  }
  /** Run the sweep now and wait for it (tests, operators). */
  sweepNow(): Promise<void> {
    return this.enqueue(() => this.sweep());
  }

  private async loadProducts() {
    try {
      this.products = await this.transport.products();
    } catch (e: any) {
      log.error(`products failed: ${e?.message ?? e}`);
    }
  }
  private productId(symbol: string): number | null {
    const p = this.products.get(symbol);
    return p ? Number(p.id) : null;
  }
  private symbolOf(pid: number): string {
    return [...this.products.values()].find((p) => Number(p.id) === pid)?.symbol ?? String(pid);
  }

  /** Book fills from the exchange into the paper account without mirroring them back out. */
  private adopt<T>(positionId: number, fn: () => T): T {
    this.adopting.add(positionId);
    try {
      return fn();
    } finally {
      this.adopting.delete(positionId);
    }
  }

  // ---- sending and confirming ----

  /** Write the intent, send, record the outcome. A network failure leaves the row `unknown`: the exchange may have it. */
  private async send(
    o: OrderPayload,
    positionId: number,
    symbol: string,
    leg: number | null = null,
    reason: string | null = null,
    sourceOrderId?: number,
  ): Promise<{ row: LedgerRow; ok: boolean; error?: string }> {
    o = { ...o, client_order_id: o.client_order_id ?? cid(positionId, o.purpose ?? 'exit') };
    const row = this.ledger.intent(o, positionId, symbol, leg, reason, sourceOrderId);
    try {
      wirePayload(o);
      const res = await this.transport.placeOrder(o);
      if (res?.id === undefined || res.id === null || String(res.id).length === 0 || res.id === '?')
        throw new Error('order acknowledgement missing id; outcome unknown');
      const resting = Boolean(o.stop_order_type) || o.order_type === 'limit_order';
      if (resting) this.ledger.acknowledged(row.id, res.id);
      else this.ledger.submitted(row.id, res.id);
      log.info(
        `${this.transport.host} ${o.side} ${o.size} ${symbol} (${o.purpose}${leg ? ` leg ${leg}` : ''}) → order ${res.id} ${res.state ?? ''}`,
      );
      return { row: this.ledger.get(row.id)!, ok: true };
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      // Unknown errors are ambiguous. Only local validation or a structured business rejection is definitive.
      const rejected =
        e instanceof OrderValidationError ||
        (e instanceof DeltaRequestError
          ? e.definitive
          : /^Delta POST \/v2\/orders → (400|401|403|422) \{.*"code":/.test(msg));
      if (rejected) {
        this.ledger.rejected(row.id, msg);
        log.error(`${o.purpose} for #${positionId} ${symbol} rejected: ${msg}`);
      } else {
        this.ledger.unknown(row.id, msg);
        log.error(
          `${o.purpose} for #${positionId} ${symbol}: outcome uncertain (${msg}); reconcile by client id before any retry`,
        );
      }
      return { row: this.ledger.get(row.id)!, ok: false, error: msg };
    }
  }

  /** Poll one order until it is done or `confirmSec` has passed. */
  private async confirm(row: LedgerRow): Promise<Confirmation> {
    const deadline = this.now() + this.confirmMs;
    let last: ExchangeOrder | null = null;
    for (;;) {
      try {
        last = row.exchangeId
          ? await this.transport.order(row.exchangeId)
          : await this.transport.orderByClientId(row.clientOrderId);
        if (last) {
          if (
            last.product_id !== row.productId ||
            last.side !== row.side ||
            (last.client_order_id && last.client_order_id !== row.clientOrderId) ||
            (row.exchangeId && String(last.id) !== row.exchangeId)
          )
            throw new Error('exchange order identity mismatch');
          if (
            !Number.isSafeInteger(last.size) ||
            !Number.isSafeInteger(last.unfilled_size) ||
            last.unfilled_size! < 0 ||
            last.unfilled_size! > last.size
          )
            throw new Error('exchange order has invalid or missing cumulative quantities');
          if (!row.exchangeId) {
            this.ledger.submitted(row.id, last.id);
            row = this.ledger.get(row.id)!;
          }
          const filled = Math.max(0, last.size - (last.unfilled_size ?? 0));
          this.ledger.observed(row.id, {
            filledSize: filled,
            avgPrice: last.average_fill_price ?? null,
            fee: last.paid_commission ?? null,
          });
          this.refreshExposure(row.positionId);
          const done =
            last.state === 'closed' ||
            last.state === 'cancelled' ||
            (last.unfilled_size !== undefined && last.unfilled_size <= 0);
          if (done) {
            const snapshot = this.ledger.get(row.id)!;
            const c: Confirmation = {
              status: filled > 0 ? 'filled' : 'unfilled',
              filledSize: filled,
              avgPrice: snapshot.avgPrice,
              fee: snapshot.fee,
              order: last,
            };
            if (c.status === 'filled')
              this.ledger.filled(row.id, { filledSize: filled, avgPrice: c.avgPrice, fee: c.fee });
            else this.ledger.cancelled(row.id, last.state ?? 'unfilled');
            return c;
          }
        }
      } catch (e: any) {
        last = null;
        log.warn(`confirm order ${row.exchangeId ?? row.clientOrderId} failed: ${e?.message ?? e}`);
      }
      if (this.now() >= deadline) break;
      await this.sleep(this.pollMs);
    }
    const filled = last ? Math.max(0, last.size - (last.unfilled_size ?? 0)) : 0;
    // A still-open partial order can fill more. Keep it unsettled rather than freezing its exposure.
    // the exchange has the order and is still working it: that is known, only the fill is not
    if (last) {
      if (row.state !== 'acknowledged') this.ledger.acknowledged(row.id, last.id);
      return {
        status: 'unknown',
        filledSize: filled,
        avgPrice: last.average_fill_price ?? null,
        fee: last.paid_commission ?? null,
        order: last,
      };
    }
    this.ledger.unknown(row.id, 'unconfirmed: the exchange did not answer');
    return { status: 'unknown', filledSize: 0, avgPrice: null, fee: null, order: null };
  }

  // ---- paper → exchange ----

  /** The queue only wakes the durable handoff. A missed event cannot lose a command. */
  private async drainOutbox(): Promise<void> {
    if (!this.transport.hasAuth && !this.transport.dryRun) return;
    const waiting = new Set<number>();
    for (const cmd of this.outbox.pending()) {
      if (waiting.has(cmd.positionId)) continue;
      try {
        const existing = this.ledger.byClientId(cmd.clientOrderId);
        if (existing) {
          // An intent itself is ambiguous after a crash. The ledger reconciles it;
          // even a null client-id lookup is never permission for another POST.
          await this.recover();
          const settled = this.ledger.get(existing.id)!;
          this.outbox.set(cmd.id, settled.state === 'rejected' ? 'blocked' : 'delivered', settled.error);
          continue;
        }
        const pos = this.paper.position(cmd.positionId);
        if (!pos) {
          this.outbox.set(cmd.id, 'cancelled', 'source position removed or archived');
          continue;
        }
        if (
          cmd.reason === 'entry' &&
          (pos.status !== 'open' ||
            this.now() - cmd.createdAt > (this.cfgRef().execution.entryCommandMaxAgeSec ?? 60) * 1000)
        ) {
          this.outbox.set(
            cmd.id,
            'cancelled',
            pos.status !== 'open' ? 'position closed before dispatch' : 'unsent entry expired',
          );
          if (pos.status === 'open')
            this.adopt(pos.id, () => this.paper.voidPosition(pos.id, 'exchange-command-expired'));
          continue;
        }
        if (!this.productId(cmd.symbol)) {
          this.outbox.set(cmd.id, 'pending', 'product unavailable; retry after catalog refresh');
          waiting.add(cmd.positionId);
          continue;
        }
        let qty = cmd.qty;
        if (cmd.reason !== 'entry') {
          const unsettled = this.ledger
            .unsettled()
            .some(
              (r) =>
                r.positionId === cmd.positionId &&
                (r.purpose === 'entry' || r.purpose === 'exit' || r.state !== 'acknowledged'),
            );
          if (unsettled) {
            this.outbox.set(cmd.id, 'pending', 'earlier exchange outcome unresolved');
            waiting.add(cmd.positionId);
            continue;
          }
          // Recovery may already have adopted a resting stop/TP. Never close it twice.
          const gap = Math.max(
            0,
            (this.exposure.get(cmd.positionId) ?? 0) - (pos.status === 'open' ? pos.qtyOpen : 0),
          );
          qty = Math.min(qty, gap);
          if (!(qty > 0)) {
            this.outbox.set(cmd.id, 'delivered', 'no remaining confirmed exposure to reduce');
            continue;
          }
        }
        this.outbox.set(cmd.id, 'dispatching');
        await this.onFill({ ...cmd, qty }, cmd.clientOrderId);
        const row = this.ledger.byClientId(cmd.clientOrderId);
        if (row) this.outbox.set(cmd.id, row.state === 'rejected' ? 'blocked' : 'delivered', row.error);
        else if (cmd.reason === 'entry')
          this.outbox.set(cmd.id, 'cancelled', 'entry not sent; see recovery and leverage diagnostics');
        else {
          const p = this.paper.position(cmd.positionId);
          const gap = Math.max(
            0,
            (this.exposure.get(cmd.positionId) ?? 0) - (p?.status === 'open' ? p.qtyOpen : 0),
          );
          this.outbox.set(
            cmd.id,
            gap <= 0 ? 'delivered' : 'pending',
            gap <= 0 ? 'settled by resting protection' : 'protection outcome unresolved',
          );
          if (gap > 0) waiting.add(cmd.positionId);
        }
      } catch (e: any) {
        this.outbox.set(cmd.id, 'pending', String(e?.message ?? e));
        waiting.add(cmd.positionId);
        log.error(`command #${cmd.id} retained for recovery: ${e?.message ?? e}`);
      }
    }
  }

  private async onFill(
    o: { symbol: string; side: string; qty: number; reason: string; positionId: number },
    clientOrderId?: string,
  ) {
    if (o.reason === 'funding' || !(o.qty > 0)) return;
    const product_id = this.productId(o.symbol);
    if (!product_id) {
      log.warn(`no ${this.transport.host} product for ${o.symbol}; fill not mirrored`);
      return;
    }
    if (o.reason === 'entry') return this.enter(o, product_id, clientOrderId);
    if (this.bracketEnabled && LEVEL_EXITS.has(o.reason) && this.brackets.has(o.positionId))
      return this.settleLevel(o, product_id, clientOrderId);
    await this.marketExit(o, product_id, clientOrderId);
  }

  private async enter(
    o: { symbol: string; side: string; qty: number; positionId: number },
    product_id: number,
    clientOrderId?: string,
  ) {
    const before = this.entryProof(o.positionId);
    if (typeof before === 'string') {
      this.adopt(o.positionId, () => this.paper.voidPosition(o.positionId, before));
      return;
    }
    // decision 165: the exchange trades at the leverage the paper position was sized and its liquidation checked at
    const lev = await this.ensureLeverage(o.positionId, o.symbol, product_id);
    if (lev !== null) {
      this.adopt(o.positionId, () => this.paper.voidPosition(o.positionId, `exchange-leverage: ${lev}`));
      return;
    }
    // Leverage is a network await: price events may close the paper trade while it is in flight.
    const source = this.paper.position(o.positionId);
    const command = clientOrderId
      ? this.outbox.pending().find((c) => c.clientOrderId === clientOrderId)
      : undefined;
    if (source?.status !== 'open') return;
    if (
      command &&
      this.now() - command.createdAt > (this.cfgRef().execution.entryCommandMaxAgeSec ?? 60) * 1000
    ) {
      this.adopt(o.positionId, () => this.paper.voidPosition(o.positionId, 'exchange-command-expired'));
      return;
    }
    const proof = this.entryProof(o.positionId);
    if (typeof proof === 'string') {
      this.adopt(o.positionId, () => this.paper.voidPosition(o.positionId, proof));
      return;
    }
    if (proof)
      this.paper.store.run(
        'INSERT INTO decision_trace(at,book,position_id,scanner_id,symbol,tf,stage,snapshot) VALUES(?,?,?,?,?,?,?,?)',
        this.now(),
        0,
        source.id,
        source.scannerId,
        source.symbol,
        source.tf,
        'production-admission',
        JSON.stringify({ ...proof, policyId: source.policy?.id }),
      );
    const payload: OrderPayload = {
      product_id,
      size: Math.max(1, Math.round(o.qty)),
      side: o.side as 'buy' | 'sell',
      order_type: 'market_order',
      reduce_only: false,
      client_order_id: clientOrderId ?? cid(o.positionId, 'entry'),
      purpose: 'entry',
    };
    const sent = await this.send(payload, o.positionId, o.symbol);
    if (!sent.ok && sent.row.state === 'rejected') {
      this.adopt(o.positionId, () =>
        this.paper.voidPosition(o.positionId, `exchange-rejected: ${sent.error}`),
      );
      return;
    }
    const c = await this.confirm(sent.row);
    await this.settleEntry(o.positionId, sent.row.id, c);
  }

  /**
   * Set the product's order leverage to the paper position's, rounded down (less leverage only adds margin and moves the
   * liquidation further from the stop). Skipped when the exchange already holds that leverage for the product. Returns
   * null when the entry may go, or why it may not: a refused call, or an exchange that holds more leverage than asked.
   */
  private async ensureLeverage(
    positionId: number,
    symbol: string,
    product_id: number,
  ): Promise<string | null> {
    const pos = this.paper.position(positionId);
    const want = Math.max(1, Math.floor(pos?.marginLeverage || pos?.leverage || 1));
    if (this.leverage.get(product_id) === want) return null;
    try {
      const got = (await this.transport.setLeverage(product_id, want)).leverage;
      const held = Number.isFinite(got) && got > 0 ? got : want;
      this.leverage.set(product_id, held);
      if (held > want) {
        log.error(
          `leverage ${symbol}: asked ${want}x, the exchange holds ${held}x; entry #${positionId} refused`,
        );
        return `asked ${want}x, exchange holds ${held}x`;
      }
      log.info(`leverage ${symbol} set to ${held}x for #${positionId}`);
      return null;
    } catch (e: any) {
      this.leverage.delete(product_id);
      log.error(`leverage ${symbol} ${want}x refused (${e?.message ?? e}); entry #${positionId} not sent`);
      return String(e?.message ?? e).slice(0, 160);
    }
  }

  /** Apply what the exchange says about an entry: restate, void, or wait. */
  private async settleEntry(positionId: number, ledgerId: number, c: Confirmation) {
    if (c.status === 'unknown') {
      this.syncAccounting();
      this.unconfirmed.set(positionId, ledgerId);
      log.error(
        `entry #${positionId} UNCONFIRMED after ${this.confirmMs / 1000}s: no bracket until the exchange answers; the sweep keeps asking`,
      );
      return;
    }
    this.unconfirmed.delete(positionId);
    if (c.status === 'unfilled') {
      this.adopt(positionId, () => this.paper.voidPosition(positionId, 'exchange-unfilled'));
      return;
    }
    this.refreshExposure(positionId);
    const pos = this.adopt(positionId, () =>
      this.paper.adoptEntryFill(positionId, {
        price: c.avgPrice,
        qty: c.filledSize,
        fee: c.fee,
        at: this.now(),
      }),
    );
    this.syncAccounting();
    if (pos && pos.status === 'open' && this.bracketEnabled) {
      this.lastSeen.set(pos.id, { sl: pos.sl, qtyOpen: pos.qtyOpen });
      await this.placeBracket(pos);
    }
  }

  /** A discretionary exit (reversal, script, manual, risk) or one with no resting order to lean on: reduce-only market, then restate. */
  private async marketExit(
    o: { symbol: string; side: string; qty: number; reason: string; positionId: number },
    product_id: number,
    clientOrderId?: string,
    sourceOrderId?: number,
  ) {
    const payload: OrderPayload = {
      product_id,
      size: Math.max(1, Math.round(o.qty)),
      side: o.side as 'buy' | 'sell',
      order_type: 'market_order',
      reduce_only: true,
      client_order_id: clientOrderId ?? cid(o.positionId, o.reason),
      purpose: 'exit',
    };
    const sent = await this.send(payload, o.positionId, o.symbol, null, o.reason, sourceOrderId);
    if (!sent.ok && sent.row.state === 'rejected') {
      log.error(
        `exit #${o.positionId} ${o.symbol} (${o.reason}) rejected by the exchange; the paper book is closed but the exchange may still hold it — reconcile will report the drift`,
      );
      return;
    }
    const c = await this.confirm(sent.row);
    this.syncAccounting();
    if (c.status === 'filled') {
      this.refreshExposure(o.positionId);
      if (c.filledSize < payload.size)
        log.error(
          `exit #${o.positionId} ${o.symbol} (${o.reason}): exchange filled ${c.filledSize} of ${payload.size}; ${payload.size - c.filledSize} still held — protection stays until it is closed`,
        );
    } else
      log.error(
        `exit #${o.positionId} ${o.symbol} (${o.reason}) ${c.status}: the exchange still holds the position — protection stays until it is closed`,
      );
  }

  /** The paper book saw a level hit. Did the exchange? If so its price stands; if not within confirmSec, take it at market. */
  private async settleLevel(
    o: { symbol: string; side: string; qty: number; reason: string; positionId: number },
    product_id: number,
    clientOrderId?: string,
  ) {
    const b = this.brackets.get(o.positionId)!;
    const legNo = Number(o.reason.match(/^tp(\d)$/)?.[1] ?? 0);
    const leg =
      o.reason === 'sl' || o.reason === 'be' || o.reason === 'trail' || o.reason === 'liquidation'
        ? b.stop
        : (b.tps.find((t) => t.leg === legNo) ?? null);
    if (!leg) {
      log.warn(`${o.symbol} ${o.reason}: no acknowledged exchange order covers it; sending a market exit`);
      return this.marketExit(o, product_id, clientOrderId);
    }
    const row = this.ledger.get(leg.ledgerId)!;
    const source = this.sourceOf(clientOrderId);
    if (source) this.ledger.link(row.id, source);
    let c = await this.confirm(row);
    if (c.status === 'unknown') {
      try {
        await this.transport.cancelOrder(leg.exchangeId, product_id);
      } catch (e: any) {
        this.ledger.unknown(row.id, `cancel outcome uncertain: ${e?.message ?? e}`);
        return;
      }
      c = await this.confirmOnce(this.ledger.get(row.id)!);
      if (c.status === 'unknown') {
        this.ledger.unknown(row.id, 'cancel not yet confirmed; no replacement exit sent');
        return;
      }
    }
    if (c.status === 'filled') {
      this.refreshExposure(o.positionId);
      this.syncAccounting();
      this.dropLeg(b, leg);
      if (c.filledSize < Math.round(o.qty)) {
        log.warn(
          `${o.symbol} ${o.reason}: exchange filled ${c.filledSize} of ${Math.round(o.qty)}; closing the rest at market`,
        );
        await this.marketExit(
          { ...o, qty: Math.round(o.qty) - c.filledSize, reason: `${o.reason}-rest` },
          product_id,
          clientOrderId,
        );
      }
      return;
    }
    // Terminal cancellation confirms no fill. Never infer that from an empty lookup.
    this.dropLeg(b, leg);
    await this.marketExit(o, product_id, clientOrderId);
  }

  private dropLeg(b: Bracket, leg: Leg) {
    if (b.stop === leg) b.stop = null;
    else b.tps = b.tps.filter((t) => t !== leg);
  }

  private async onPosition(e: { type: string; position: Position; reason?: string }) {
    const p = e.position;
    if (e.type === 'closed' || e.type === 'voided') {
      this.lastSeen.delete(p.id);
      this.unconfirmed.delete(p.id);
      const left = this.exposure.get(p.id) ?? 0;
      if (left > 0 && e.type === 'closed') {
        await this.strand(p, left);
        return;
      }
      await this.cancelBracket(
        p.id,
        e.type === 'voided' ? `position voided (${e.reason ?? ''})` : 'position closed',
      );
      return;
    }
    if (!this.bracketEnabled) return;
    if (e.type === 'opened') return; // the bracket follows the CONFIRMED entry, not the paper one
    const b = this.brackets.get(p.id);
    if (!b) return;
    const seen = this.lastSeen.get(p.id);
    if (
      seen &&
      seen.sl === p.sl &&
      seen.qtyOpen === p.qtyOpen &&
      (p.sl === null || b.stop?.size === Math.round(this.exposure.get(p.id) ?? p.qtyOpen))
    )
      return;
    this.lastSeen.set(p.id, { sl: p.sl, qtyOpen: p.qtyOpen });
    b.tps = b.tps.filter((t) => !p.tpHit[t.leg - 1]);
    await this.moveStop(p, b);
  }

  /**
   * The paper book has closed a position the exchange still holds (a rejected or partial exit).
   * The protection is NOT cancelled: the stop is resized to what is left, the position is recorded
   * as stranded, an alert is raised, and every sweep sends a reduce-only market order for the rest
   * until the exchange confirms zero (review finding 1).
   */
  private async strand(p: Position, left: number) {
    const product_id = this.productId(p.symbol);
    if (!product_id) return;
    const exitSide = p.side === 'long' ? 'sell' : 'buy';
    if (!this.stranded.has(p.id))
      this.stranded.set(p.id, { symbol: p.symbol, product_id, exitSide, since: this.now(), attempts: 0 });
    const b = this.brackets.get(p.id);
    if (b?.stop && b.stop.size !== left && !this.ledger.get(b.stop.ledgerId)?.filledSize) {
      await this.editStop(b, b.stop.price, left);
    }
    log.error(
      `STRANDED #${p.id} ${p.symbol}: the book is closed but the exchange still holds ${left}; ${b?.stop ? `stop ${b.stop.price} stays` : 'NO STOP on the exchange'}; closing the rest at market on the next sweep`,
    );
    await this.closeStranded(p.id);
  }

  private async closeStranded(id: number) {
    const s = this.stranded.get(id);
    const left = this.exposure.get(id) ?? 0;
    if (!s) return;
    const pending = this.ledger
      .unsettled()
      .filter(
        (r) =>
          r.positionId === id &&
          (r.purpose === 'exit' ||
            ((r.purpose === 'stop' || r.purpose === 'tp') && r.state !== 'acknowledged')),
      );
    for (const row of pending) {
      if (row.purpose !== 'exit' && row.exchangeId) {
        try {
          await this.transport.cancelOrder(row.exchangeId, row.productId);
        } catch (e: any) {
          this.ledger.unknown(row.id, `cancel outcome uncertain: ${e?.message ?? e}`);
          return;
        }
      }
      const c = await this.confirmOnce(row);
      if (c.status === 'unknown') {
        this.ledger.unknown(
          row.id,
          `${row.purpose === 'exit' ? 'exit' : 'cancel'} outcome unresolved; no second exit sent`,
        );
        return;
      }
      if (c.status === 'filled') this.refreshExposure(id);
      this.syncAccounting();
      const b = this.brackets.get(id),
        leg = b && [b.stop, ...b.tps].find((l) => l?.ledgerId === row.id);
      if (b && leg) this.dropLeg(b, leg);
    }
    if (pending.length) return; // recompute remaining quantity on the next sweep
    if (left <= 0) {
      this.stranded.delete(id);
      await this.cancelBracket(id, 'stranded exposure closed');
      log.info(`stranded #${id} ${s.symbol} resolved`);
      return;
    }
    s.attempts++;
    this.syncAccounting();
    const remainder = this.accounting.remainder(id);
    const payload: OrderPayload = {
      product_id: s.product_id,
      size: Math.min(left, remainder?.qty ?? left),
      side: s.exitSide,
      order_type: 'market_order',
      reduce_only: true,
      client_order_id: cid(id, 'stranded'),
      purpose: 'exit',
    };
    const sent = await this.send(payload, id, s.symbol, null, 'stranded', remainder?.sourceOrderId);
    if (!sent.ok) return;
    const c = await this.confirm(sent.row);
    this.syncAccounting();
    if (c.status === 'filled') {
      const rest = this.refreshExposure(id);
      if (rest <= 0) {
        this.stranded.delete(id);
        await this.cancelBracket(id, 'stranded exposure closed');
        log.info(`stranded #${id} ${s.symbol} resolved after ${s.attempts} attempt(s)`);
      }
    }
  }

  /** Bracket payloads for a position: one reduce-only stop-market for the open size and one reduce-only TP limit per leg. */
  bracketPayloads(p: Position, product_id: number): OrderPayload[] {
    const exitSide = p.side === 'long' ? 'sell' : 'buy';
    const out: OrderPayload[] = [];
    if (p.sl !== null && p.qtyOpen > 0)
      out.push({
        product_id,
        size: Math.round(p.qtyOpen),
        side: exitSide,
        order_type: 'market_order',
        stop_order_type: 'stop_loss_order',
        stop_price: String(p.sl),
        stop_trigger_method: 'mark_price',
        reduce_only: true,
        client_order_id: cid(p.id, p.breakEven ? 'be' : 'sl'),
        purpose: 'stop',
      });
    let remaining = p.qtyOpen;
    for (let i = 0; i < p.tp.length && remaining > 0; i++) {
      if (p.tpHit[i]) continue;
      const isLast = i === p.tp.length - 1;
      const size = Math.round(isLast ? remaining : Math.min(p.legs[i] ?? 0, remaining));
      if (size <= 0) continue;
      remaining -= size;
      out.push({
        product_id,
        size,
        side: exitSide,
        order_type: 'limit_order',
        limit_price: String(p.tp[i]),
        reduce_only: true,
        time_in_force: 'gtc',
        client_order_id: cid(p.id, `tp${i + 1}`),
        purpose: 'tp',
      });
    }
    return out;
  }

  private async placeBracket(p: Position) {
    const product_id = this.productId(p.symbol);
    if (!product_id) return;
    const b: Bracket = this.brackets.get(p.id) ?? {
      positionId: p.id,
      symbol: p.symbol,
      product_id,
      stop: null,
      tps: [],
    };
    this.brackets.set(p.id, b);
    for (const o of this.bracketPayloads(p, product_id)) {
      const legNo = o.purpose === 'stop' ? 0 : Number(o.client_order_id?.match(/tp(\d)/)?.[1] ?? 0);
      if (o.purpose === 'stop' ? b.stop : b.tps.some((t) => t.leg === legNo)) continue; // already resting (recovery)
      if (
        this.ledger
          .unsettled()
          .some(
            (r) =>
              r.positionId === p.id && r.purpose === o.purpose && (o.purpose === 'stop' || r.leg === legNo),
          )
      )
        continue;
      const sent = await this.send(o, p.id, p.symbol, o.purpose === 'tp' ? legNo : null);
      if (!sent.ok) continue;
      const leg: Leg = {
        ledgerId: sent.row.id,
        exchangeId: String(sent.row.exchangeId),
        price: Number(o.stop_price ?? o.limit_price),
        size: o.size,
        leg: legNo,
      };
      if (o.purpose === 'stop') b.stop = leg;
      else b.tps.push(leg);
    }
    if (!b.stop && p.sl !== null)
      log.error(
        `bracket #${p.id} ${p.symbol}: NO STOP on the exchange; the paper stop will be sent at market when it hits`,
      );
    log.info(
      `bracket #${p.id} ${p.symbol}: stop ${b.stop?.price ?? '-'} x${b.stop?.size ?? 0}, tp ${b.tps.map((t) => `${t.price}x${t.size}`).join(' ') || '-'}`,
    );
  }

  /** Verify the identity and protective semantics before adopting any returned order. */
  private validateProtection(row: LedgerRow, o: ExchangeOrder): void {
    if (
      o.product_id !== row.productId ||
      o.side !== row.side ||
      (row.exchangeId && String(o.id) !== row.exchangeId) ||
      o.client_order_id !== row.clientOrderId ||
      o.reduce_only !== true ||
      (o.stop_order_type ?? o.order_type) !== row.orderType
    )
      throw new Error('protection identity or reduce-only mismatch');
    if (
      !Number.isSafeInteger(o.size) ||
      o.size <= 0 ||
      !Number.isSafeInteger(o.unfilled_size) ||
      o.unfilled_size! < 0 ||
      o.unfilled_size! > o.size ||
      o.size - o.unfilled_size! < row.filledSize
    )
      throw new Error('invalid or regressing protection quantities');
    if (
      row.purpose === 'stop' &&
      (o.stop_order_type !== 'stop_loss_order' ||
        o.stop_trigger_method !== 'mark_price' ||
        !Number.isFinite(Number(o.stop_price)) ||
        Number(o.stop_price) <= 0)
    )
      throw new Error('invalid protective stop');
    if (row.purpose === 'tp' && (!Number.isFinite(Number(o.limit_price)) || Number(o.limit_price) <= 0))
      throw new Error('invalid protective target');
    if (!['open', 'pending', 'closed', 'cancelled'].includes(o.state ?? ''))
      throw new Error('invalid protection state');
  }

  /** Persist uncertainty before PUT, then independently GET the exact protection.
   * A timeout may have applied. Only an explicit rejection permits replacement. */
  private async editStop(
    b: Bracket,
    price: number,
    size: number,
  ): Promise<'confirmed' | 'rejected' | 'unknown'> {
    const stop = b.stop!;
    const row = this.ledger.get(stop.ledgerId)!;
    if (row.state !== 'acknowledged' || row.filledSize > 0) return 'unknown';
    this.ledger.unknown(row.id, 'edit pending: awaiting independent readback');
    let rejected = false;
    try {
      await this.transport.editOrder({
        id: stop.exchangeId,
        product_id: b.product_id,
        stop_price: String(price),
        size,
      });
    } catch (e) {
      rejected = e instanceof DeltaRequestError && e.definitive;
      // Network failures, malformed acknowledgements and timeouts remain ambiguous.
    }
    try {
      const o = await this.transport.order(stop.exchangeId);
      if (!o) throw new Error('stop edit readback unavailable');
      this.validateProtection(row, o);
      if (!['open', 'pending'].includes(o.state!) || o.unfilled_size !== o.size)
        throw new Error('stop triggered during edit; reconcile fills');
      if (o.size !== size || Number(o.stop_price) !== price) {
        if (!rejected) throw new Error('stop edit not confirmed by readback');
        this.ledger.edited(row.id, { stopPrice: Number(o.stop_price), size: o.size });
        this.ledger.acknowledged(row.id, o.id);
        stop.price = Number(o.stop_price);
        stop.size = o.size;
        return 'rejected';
      }
      this.ledger.edited(row.id, { stopPrice: price, size });
      this.ledger.acknowledged(row.id, o.id);
      stop.price = price;
      stop.size = size;
      return 'confirmed';
    } catch {
      this.ledger.unknown(row.id, 'edit outcome uncertain: retain existing protection and reconcile');
      this.recoveryPending = true;
      this.lastSeen.delete(b.positionId);
      log.warn(`stop #${b.positionId} edit remains unconfirmed; no replacement submitted`);
      return 'unknown';
    }
  }

  /** Edit in place. Replace only after a definitive refusal, never an ambiguous response. */
  private async moveStop(p: Position, b: Bracket) {
    if (p.status !== 'open' || p.sl === null || p.qtyOpen <= 0) return;
    if (b.stop && (this.ledger.get(b.stop.ledgerId)?.filledSize ?? 0) > 0) return;
    if (
      this.ledger
        .unsettled()
        .some((r) => r.positionId === p.id && r.purpose === 'stop' && r.state !== 'acknowledged')
    )
      return;
    const size = Math.round(this.exposure.get(p.id) ?? p.qtyOpen);
    if (size <= 0) return;
    if (b.stop) {
      if (b.stop.price === p.sl && b.stop.size === size) return;
      const result = await this.editStop(b, p.sl, size);
      if (result !== 'rejected') return;
      log.warn(`edit stop #${p.id} rejected; placing a new stop before cancelling the old`);
    }
    const o = this.bracketPayloads(p, b.product_id).find((x) => x.purpose === 'stop');
    if (!o) return;
    o.size = size;
    const old = b.stop;
    const sent = await this.send(o, p.id, p.symbol);
    if (!sent.ok) {
      log.error(
        `replace stop #${p.id} failed; ${old ? `the old stop at ${old.price} x${old.size} stays` : 'the position has NO exchange stop'}; the next update retries`,
      );
      this.lastSeen.delete(p.id);
      return;
    }
    b.stop = {
      ledgerId: sent.row.id,
      exchangeId: String(sent.row.exchangeId),
      price: Number(o.stop_price),
      size: o.size,
      leg: 0,
    };
    if (old) {
      try {
        await this.transport.cancelOrder(old.exchangeId, b.product_id);
        this.ledger.cancelled(old.ledgerId, 'replaced');
      } catch {
        this.ledger.unknown(old.ledgerId, 'cancel outcome uncertain: replaced stop');
        this.recoveryPending = true;
      }
    }
    log.info(`stop #${p.id} ${p.symbol} → ${o.stop_price} x${o.size}${p.breakEven ? ' (break-even)' : ''}`);
  }

  private async cancelBracket(positionId: number, why: string) {
    const b = this.brackets.get(positionId);
    if (!b) return;
    this.brackets.delete(positionId);
    const legs = [...(b.stop ? [b.stop] : []), ...b.tps];
    for (const l of legs) {
      try {
        await this.transport.cancelOrder(l.exchangeId, b.product_id);
        this.ledger.cancelled(l.ledgerId, why);
      } catch (e: any) {
        log.warn(`cancel order ${l.exchangeId} failed: ${e?.message ?? e}`);
        this.ledger.unknown(l.ledgerId, `cancel failed: ${e?.message ?? e}`);
      }
    }
    if (legs.length)
      log.info(`bracket #${positionId} ${b.symbol}: cancelled ${legs.length} order(s) (${why})`);
  }

  // ---- exchange → paper: fills the simulator did not see ----

  /** Check every resting order and unconfirmed entry against the exchange; book what filled. */
  private async sweep(): Promise<void> {
    for (const row of this.accounting.missing(this.ledger)) await this.confirmOnce(row);
    this.syncAccounting();
    if (this.outbox.pending().some((c) => !this.productId(c.symbol))) await this.loadProducts();
    if (
      this.recoveryPending ||
      this.outbox.pending().length ||
      this.ledger.pendingAdoptions().length ||
      this.ledger
        .unsettled()
        .some(
          (r) =>
            r.purpose === 'exit' ||
            ((r.purpose === 'stop' || r.purpose === 'tp') && r.state !== 'acknowledged'),
        )
    )
      await this.recover();
    await this.drainOutbox();
    // A partial TP can leave a residual while the position stays open. Closing-only
    // recovery cannot see that gap. Retry one attributable remainder per sweep.
    for (const p of this.paper.openPositions()) {
      const remainder = this.accounting.remainder(p.id),
        product = this.productId(p.symbol);
      const gap = (this.exposure.get(p.id) ?? 0) - p.qtyOpen;
      if (!remainder || !product || gap <= 0 || this.outbox.pending().some((c) => c.positionId === p.id))
        continue;
      if (
        this.ledger
          .unsettled()
          .some(
            (r) =>
              r.positionId === p.id &&
              (r.purpose === 'entry' ||
                r.purpose === 'exit' ||
                r.state !== 'acknowledged' ||
                r.sourceOrderId === remainder.sourceOrderId),
          )
      )
        continue;
      await this.marketExit(
        {
          symbol: p.symbol,
          positionId: p.id,
          side: p.side === 'long' ? 'sell' : 'buy',
          qty: Math.min(gap, remainder.qty),
          reason: 'partial-rest',
        },
        product,
        undefined,
        remainder.sourceOrderId,
      );
    }
    if (!this.brackets.size && !this.unconfirmed.size && !this.stranded.size) return;
    if (!this.transport.hasAuth && !this.transport.dryRun) return;
    for (const id of [...this.stranded.keys()]) await this.closeStranded(id);
    for (const [positionId, ledgerId] of [...this.unconfirmed]) {
      const row = this.ledger.get(ledgerId);
      if (!row) {
        this.unconfirmed.delete(positionId);
        continue;
      }
      const c = await this.confirmOnce(row);
      await this.settleEntry(positionId, ledgerId, c);
    }
    if (!this.brackets.size) return;
    let open: Map<string, ExchangeOrder>;
    try {
      open = new Map((await this.transport.openOrders()).map((o) => [String(o.id), o]));
    } catch (e: any) {
      log.warn(`sweep: open orders failed: ${e?.message ?? e}`);
      return;
    }
    for (const b of [...this.brackets.values()]) {
      for (const leg of [...(b.stop ? [b.stop] : []), ...b.tps]) {
        const snapshot = open.get(leg.exchangeId);
        if (
          snapshot &&
          !(
            snapshot.size - (snapshot.unfilled_size ?? snapshot.size) >
            (this.ledger.get(leg.ledgerId)?.filledSize ?? 0)
          )
        )
          continue;
        await this.settleVanished(b, leg);
      }
    }
  }

  /** A resting order is no longer open: it filled, was cancelled, or the exchange lost it. */
  private async settleVanished(b: Bracket, leg: Leg, onAdopt?: () => void) {
    const row = this.ledger.get(leg.ledgerId)!;
    const c = await this.confirmOnce(row);
    if (c.status === 'unknown') return; // an open partial is still a working order
    const filled = c.filledSize;
    const pos = this.paper.position(b.positionId);
    const isStop = b.stop === leg;
    if (filled > 0) {
      this.dropLeg(b, leg);
      const rest = this.refreshExposure(b.positionId);
      if (pos && row.sourceOrderId === null) {
        const reason = isStop ? stopReason(pos) : `tp${leg.leg}`;
        const waiting = this.outbox.pending().find((c) => c.positionId === pos.id && c.reason === reason);
        const remainder = pos.status === 'closed' ? this.accounting.remainder(pos.id) : undefined;
        if (waiting) this.ledger.link(row.id, waiting.sourceOrderId);
        else if (remainder && filled <= remainder.qty) this.ledger.link(row.id, remainder.sourceOrderId);
        else if (pos.status === 'open') {
          log.warn(
            `${b.symbol} ${reason}: the exchange filled ${filled} @ ${c.avgPrice ?? leg.price} before the paper book saw it; booking it`,
          );
          this.adoptingLedger = row.id;
          try {
            this.adopt(b.positionId, () =>
              this.paper.adoptExitFill(b.positionId, {
                price: c.avgPrice ?? leg.price,
                qty: filled,
                fee: c.fee,
                reason,
                at: this.now(),
              }),
            );
          } finally {
            this.adoptingLedger = undefined;
          }
        }
        onAdopt?.();
      }
      this.syncAccounting();
      if (this.stranded.has(b.positionId) && rest <= 0) {
        this.stranded.delete(b.positionId);
        await this.cancelBracket(b.positionId, 'stranded exposure closed by the resting order');
      }
      return;
    }
    this.dropLeg(b, leg);
    if (isStop && pos && pos.status === 'open') {
      log.error(
        `${b.symbol} #${b.positionId}: the exchange STOP is gone while the position is open; re-placing it`,
      );
      await this.moveStop(pos, b);
    }
  }

  // ---- start-up recovery ----

  /** Settle what the ledger says was in flight, rebuild brackets from it, and verify them against the exchange. */
  async recover(): Promise<RecoveryReport> {
    // Upgrade only explicitly mirrored fills; never import historical paper activity.
    for (const cmd of this.paper.store.all<any>(
      'SELECT * FROM execution_commands WHERE scope=?',
      this.outbox.scope,
    )) {
      this.accounting.register(cmd.source_order_id);
      const row = this.ledger.byClientId(cmd.client_order_id);
      if (
        row &&
        row.sourceOrderId === null &&
        this.paper.store.get('SELECT id FROM orders WHERE id=? AND bt=0', cmd.source_order_id)
      )
        this.ledger.link(row.id, cmd.source_order_id);
    }
    this.recoveryPending = false;
    const rep: RecoveryReport = {
      at: this.now(),
      settled: 0,
      restored: 0,
      replacedStops: 0,
      adoptedFills: 0,
      cancelledStray: 0,
      unmirrored: [],
      notes: [],
    };
    const canAsk = this.transport.hasAuth || this.transport.dryRun;
    if (!canAsk) {
      rep.notes.push('no API keys: ledger not settled');
      this.lastRecovery = rep;
      return rep;
    }
    const uncertainProtection = new Set<number>();
    for (const row of this.ledger
      .unsettled()
      .filter((r) => (r.purpose === 'stop' || r.purpose === 'tp') && r.state !== 'acknowledged')) {
      try {
        const o = row.exchangeId
          ? await this.transport.order(row.exchangeId)
          : await this.transport.orderByClientId(row.clientOrderId);
        if (o && row.error?.startsWith('cancel') && o.state !== 'closed' && o.state !== 'cancelled')
          uncertainProtection.add(row.positionId);
        else if (o) {
          this.validateProtection(row, o);
          // A crash or lost PUT acknowledgement may leave different price/size
          // on the exchange. Restore the observed shape before cumulative fills.
          this.ledger.edited(row.id, {
            size: o.size,
            ...(row.purpose === 'stop'
              ? { stopPrice: Number(o.stop_price) }
              : { limitPrice: Number(o.limit_price) }),
          });
          this.ledger.acknowledged(row.id, o.id); // step 2 settles terminal protection
        } else {
          this.ledger.unknown(row.id, 'protection outcome uncertain: no lookup result');
          uncertainProtection.add(row.positionId);
        }
      } catch (e: any) {
        this.ledger.unknown(row.id, String(e?.message ?? e));
        uncertainProtection.add(row.positionId);
      }
    }
    // 1. orders sent before the last stop: what became of them? (resting stops and targets are
    //    verified against the exchange's open orders in step 2, not polled here)
    const interrupted = this.outbox.pending().flatMap((c) => {
      const r = this.ledger.byClientId(c.clientOrderId);
      return r ? [r] : [];
    });
    const recoverRows = [
      ...new Map([...this.ledger.unsettled(), ...interrupted].map((r) => [r.id, r])).values(),
    ];
    for (const row of recoverRows.filter((r) => r.purpose !== 'stop' && r.purpose !== 'tp')) {
      const pos = this.paper.position(row.positionId);
      const c: Confirmation =
        row.state === 'filled'
          ? { status: 'filled', filledSize: row.filledSize, avgPrice: row.avgPrice, fee: row.fee }
          : row.state === 'rejected' || row.state === 'cancelled'
            ? { status: 'unfilled', filledSize: 0, avgPrice: null, fee: null }
            : await this.confirmOnce(row);
      rep.settled++;
      if (c.status === 'filled' && pos && pos.status === 'open') {
        if (row.purpose === 'entry' && pos.qtyOpen === pos.qty) {
          this.adopt(pos.id, () =>
            this.paper.adoptEntryFill(pos.id, {
              price: c.avgPrice,
              qty: c.filledSize,
              fee: c.fee,
              at: row.updatedAt,
            }),
          );
          rep.adoptedFills++;
        }
        if (row.purpose === 'stop' || row.purpose === 'tp') {
          const reason = row.purpose === 'stop' ? stopReason(pos) : `tp${row.leg ?? 1}`;
          this.adopt(pos.id, () =>
            this.paper.adoptExitFill(pos.id, {
              price: c.avgPrice ?? row.stopPrice ?? row.limitPrice ?? pos.entryPrice,
              qty: c.filledSize,
              fee: c.fee,
              reason,
              at: row.updatedAt,
            }),
          );
          rep.adoptedFills++;
        }
      }
      if (
        c.status === 'unfilled' &&
        row.purpose === 'entry' &&
        pos &&
        pos.status === 'open' &&
        pos.qtyOpen === pos.qty &&
        pos.fills.length === 1
      ) {
        this.adopt(pos.id, () => this.paper.voidPosition(pos.id, 'exchange-unfilled (recovered)'));
        rep.notes.push(`#${pos.id} voided: entry never filled`);
      }
      if (c.status === 'unknown' && row.purpose === 'entry' && pos && pos.status === 'open')
        this.unconfirmed.set(pos.id, row.id);
      else if (row.purpose === 'entry') this.unconfirmed.delete(row.positionId);
    }
    // 1b. exposure from the ledger: entries filled minus exits, stops and targets filled, per position
    for (const cmd of this.outbox.pending().filter((c) => LEVEL_EXITS.has(c.reason))) {
      const r = this.ledger
        .forPosition(cmd.positionId)
        .find(
          (r) =>
            r.state === 'filled' &&
            ((r.purpose === 'stop' && !cmd.reason.startsWith('tp')) ||
              (r.purpose === 'tp' && `tp${r.leg}` === cmd.reason)),
        );
      if (r && (r.sourceOrderId === null || r.sourceOrderId === cmd.sourceOrderId))
        this.ledger.link(r.id, cmd.sourceOrderId);
    }
    this.syncAccounting();
    const bySize = new Map(this.ledger.filledExposure().map((r) => [r.positionId, r.qty]));
    this.exposure.clear();
    for (const [id, q] of bySize) if (q > 0) this.exposure.set(id, q);
    // 2. brackets from the ledger, verified against the exchange
    let openOrders: ExchangeOrder[] = [];
    try {
      openOrders = await this.transport.openOrders();
    } catch (e: any) {
      rep.notes.push(`open orders unavailable: ${e?.message ?? e}; protection recovery deferred`);
      this.recoveryPending = true;
      this.lastRecovery = rep;
      return rep;
    }
    const openById = new Map(openOrders.map((o) => [String(o.id), o]));
    const ours = new Set<string>();
    for (const p of this.paper.openPositions()) {
      const rows = this.ledger.forPosition(p.id);
      if (!rows.length) {
        if (this.outbox.pending().some((c) => c.positionId === p.id && c.reason === 'entry'))
          rep.notes.push(`#${p.id}: durable entry waiting for dispatch`);
        else {
          rep.unmirrored.push(p.id);
          log.error(
            `#${p.id} ${p.symbol} is open on paper with no exchange history: NOT mirrored, NOT protected on the exchange — close it or accept it as paper-only`,
          );
        }
        continue;
      }
      if (uncertainProtection.has(p.id)) {
        rep.notes.push(`#${p.id}: protection submission unresolved; no duplicate sent`);
        continue;
      }
      if (!this.bracketEnabled) continue;
      const product_id = this.productId(p.symbol);
      if (!product_id) continue;
      const b: Bracket = { positionId: p.id, symbol: p.symbol, product_id, stop: null, tps: [] };
      for (const r of rows.filter(
        (x) =>
          (x.purpose === 'stop' || x.purpose === 'tp') &&
          (x.state === 'acknowledged' || (x.state === 'filled' && x.adoptionPending)) &&
          x.exchangeId,
      )) {
        const leg: Leg = {
          ledgerId: r.id,
          exchangeId: String(r.exchangeId),
          price: r.stopPrice ?? r.limitPrice ?? 0,
          size: r.size,
          leg: r.purpose === 'stop' ? 0 : (r.leg ?? 0),
        };
        if (r.purpose === 'stop') b.stop = leg;
        else b.tps.push(leg);
        ours.add(leg.exchangeId);
      }
      this.brackets.set(p.id, b);
      this.lastSeen.set(p.id, { sl: p.sl, qtyOpen: p.qtyOpen });
      rep.restored++;
      const stopBefore = b.stop?.exchangeId ?? null;
      for (const leg of [...(b.stop ? [b.stop] : []), ...b.tps])
        if (!openById.has(leg.exchangeId))
          await this.settleVanished(b, leg, () => {
            rep.adoptedFills++;
          });
      const still = this.paper.position(p.id);
      if (still && still.status === 'open' && !this.unconfirmed.has(p.id)) {
        if (!b.stop && still.sl !== null) await this.moveStop(still, b);
        else if (
          b.stop &&
          (b.stop.price !== still.sl || b.stop.size !== Math.round(this.exposure.get(p.id) ?? still.qtyOpen))
        )
          await this.moveStop(still, b);
        if (!b.tps.length && still.tp.length) await this.placeBracket(still);
      }
      if (b.stop && b.stop.exchangeId !== stopBefore) rep.replacedStops++;
    }
    // 3. orders carrying this bot's prefix that no open position accounts for
    for (const o of openOrders) {
      if (!o.client_order_id?.startsWith(CID_PREFIX) || ours.has(String(o.id))) continue;
      const pending = this.ledger.byClientId(o.client_order_id);
      if (pending && ['intent', 'submitted', 'acknowledged', 'unknown'].includes(pending.state)) continue;
      const known = [...this.brackets.values()].some(
        (b) => b.stop?.exchangeId === String(o.id) || b.tps.some((t) => t.exchangeId === String(o.id)),
      );
      if (known) continue;
      try {
        await this.transport.cancelOrder(o.id, o.product_id);
        rep.cancelledStray++;
        const r = this.ledger.byClientId(o.client_order_id);
        if (r) this.ledger.cancelled(r.id, 'stray at start');
        log.warn(`cancelled stray order ${o.id} (${o.client_order_id}) on ${this.symbolOf(o.product_id)}`);
      } catch (e: any) {
        rep.notes.push(`stray ${o.id} not cancelled: ${e?.message ?? e}`);
      }
    }
    // 4. a closed paper position the exchange still holds: its bracket stays, the sweep closes the rest
    for (const [id, q] of this.exposure) {
      const pos = this.paper.position(id);
      if (!pos || pos.status === 'open' || q <= 0) continue;
      const product_id = this.productId(pos.symbol);
      if (!product_id) continue;
      if (!this.brackets.has(id)) {
        const b: Bracket = { positionId: id, symbol: pos.symbol, product_id, stop: null, tps: [] };
        for (const r of this.ledger.restingFor(id)) {
          const leg: Leg = {
            ledgerId: r.id,
            exchangeId: String(r.exchangeId),
            price: r.stopPrice ?? r.limitPrice ?? 0,
            size: r.size,
            leg: r.purpose === 'stop' ? 0 : (r.leg ?? 0),
          };
          if (r.purpose === 'stop') b.stop = leg;
          else b.tps.push(leg);
        }
        this.brackets.set(id, b);
      }
      this.stranded.set(id, {
        symbol: pos.symbol,
        product_id,
        exitSide: pos.side === 'long' ? 'sell' : 'buy',
        since: this.now(),
        attempts: 0,
      });
      rep.notes.push(
        `#${id} ${pos.symbol}: closed on paper, ${q} still held on the exchange — protection kept, closing at market`,
      );
    }
    this.lastRecovery = rep;
    log.info(
      `recovery: ${rep.settled} settled, ${rep.restored} bracket(s) restored, ${rep.replacedStops} stop(s) re-placed, ${rep.adoptedFills} fill(s) adopted, ${rep.cancelledStray} stray cancelled${rep.unmirrored.length ? `, UNMIRRORED ${rep.unmirrored.join(',')}` : ''}`,
    );
    return rep;
  }

  /** One look at an order's state, no waiting. */
  private async confirmOnce(row: LedgerRow): Promise<Confirmation> {
    const saved = this.opts.confirmSec;
    this.opts.confirmSec = 0;
    try {
      return await this.confirm(row);
    } finally {
      this.opts.confirmSec = saved;
    }
  }

  // ---- reconciliation ----

  /** Include touched products even if a new fill is absent from margin inventory. */
  private positionProducts(orders: ExchangeOrder[] = []): number[] {
    const ids = new Set([...this.ledger.productIds(), ...orders.map((o) => o.product_id)]);
    for (const p of this.paper.openPositions()) {
      const id = this.productId(p.symbol);
      if (id) ids.add(id);
    }
    return [...ids];
  }

  /** Compare exchange positions / open orders with the paper book; log and return every drift. */
  async reconcile(): Promise<ReconcileReport> {
    const at = this.now();
    if (!this.transport.hasAuth) {
      this.lastReconcile = {
        at,
        ok: false,
        drift: [],
        positions: 0,
        orders: 0,
        error: 'no API keys: nothing to reconcile',
      };
      return this.lastReconcile;
    }
    try {
      const orders = await this.transport.openOrders();
      const positions = await this.transport.positions(this.positionProducts(orders));
      const drift: Drift[] = [];
      const paperBySymbol = new Map<string, { size: number; notional: number; qty: number }>();
      for (const p of this.paper.openPositions()) {
        const a = paperBySymbol.get(p.symbol) ?? { size: 0, notional: 0, qty: 0 };
        a.size += (p.side === 'long' ? 1 : -1) * p.qtyOpen;
        a.notional += p.entryPrice * p.qtyOpen;
        a.qty += p.qtyOpen;
        paperBySymbol.set(p.symbol, a);
        if (!this.ledger.forPosition(p.id).length)
          drift.push({
            symbol: p.symbol,
            kind: 'unmirrored',
            paper: p.qtyOpen,
            exchange: 0,
            detail: `#${p.id} has no exchange history`,
          });
      }
      const exBySymbol = new Map(positions.filter((p) => p.size !== 0).map((p) => [p.symbol, p]));
      for (const [symbol, a] of paperBySymbol) {
        const ex = exBySymbol.get(symbol);
        if (!ex) {
          drift.push({
            symbol,
            kind: 'size',
            paper: a.size,
            exchange: 0,
            detail: 'paper position has no exchange position',
          });
          continue;
        }
        if (Math.round(ex.size) !== Math.round(a.size))
          drift.push({
            symbol,
            kind: 'size',
            paper: a.size,
            exchange: ex.size,
            detail: `net contracts differ by ${ex.size - a.size}`,
          });
        const avg = a.qty ? a.notional / a.qty : 0;
        if (avg > 0 && ex.entry_price > 0) {
          const bps = (Math.abs(ex.entry_price - avg) / avg) * 10_000;
          if (bps > 25)
            drift.push({
              symbol,
              kind: 'price',
              paper: avg,
              exchange: ex.entry_price,
              detail: `average entry differs by ${bps.toFixed(0)} bps`,
            });
        }
      }
      for (const [symbol, ex] of exBySymbol)
        if (!paperBySymbol.has(symbol))
          drift.push({
            symbol,
            kind: 'orphan-position',
            paper: 0,
            exchange: ex.size,
            detail: 'exchange position without a paper position',
          });
      const expected = new Map<number, number>();
      for (const b of this.brackets.values())
        expected.set(b.product_id, (expected.get(b.product_id) ?? 0) + (b.stop ? 1 : 0) + b.tps.length);
      const actual = new Map<number, number>();
      for (const o of orders) actual.set(o.product_id, (actual.get(o.product_id) ?? 0) + 1);
      for (const [pid, n] of expected) {
        const have = actual.get(pid) ?? 0;
        if (have !== n)
          drift.push({
            symbol: this.symbolOf(pid),
            kind: 'orders',
            paper: n,
            exchange: have,
            detail: `expected ${n} bracket order(s), exchange has ${have}`,
          });
      }
      for (const [pid, n] of actual)
        if (!expected.has(pid))
          drift.push({
            symbol: this.symbolOf(pid),
            kind: 'orphan-orders',
            paper: 0,
            exchange: n,
            detail: `${n} open order(s) not placed by this bot`,
          });
      for (const d of drift)
        log.warn(`DRIFT ${d.symbol} ${d.kind}: paper ${d.paper} vs exchange ${d.exchange} — ${d.detail}`);
      this.lastReconcile = {
        at,
        ok: drift.length === 0,
        drift,
        positions: positions.length,
        orders: orders.length,
      };
      if (!drift.length)
        log.debug(`reconcile ok: ${positions.length} exchange position(s), ${orders.length} open order(s)`);
    } catch (e: any) {
      this.lastReconcile = {
        at,
        ok: false,
        drift: [],
        positions: 0,
        orders: 0,
        error: String(e?.message ?? e),
      };
      log.warn(`reconcile failed: ${this.lastReconcile.error}`);
    }
    return this.lastReconcile;
  }

  // ---- emergency ----

  /** Flatten the exchange account: cancel all orders, then a reduce-only market order against every open exchange position. */
  async closeAll(opts: { confirm?: boolean } = {}): Promise<{
    submitted: Array<{ symbol: string; size: number; order: unknown }>;
    cancelled: number[];
    dryRun: boolean;
  }> {
    if (opts.confirm !== true) throw new Error('close-all needs { "confirm": true }');
    if (!this.transport.hasAuth && !this.transport.dryRun) throw new Error('no API keys configured');
    // Flattening must not leave an unsent entry that can reopen exposure next sweep.
    for (const cmd of this.outbox.pending())
      if (cmd.reason === 'entry' && !this.ledger.byClientId(cmd.clientOrderId)) {
        this.outbox.set(cmd.id, 'cancelled', 'cancelled by flatten exchange');
        this.adopt(cmd.positionId, () => this.paper.voidPosition(cmd.positionId, 'exchange-flatten-unsent'));
      }
    const orders = await this.transport.openOrders();
    const knownProducts = this.positionProducts(orders);
    const inventory = await this.transport.positions(knownProducts);
    const cancelled: number[] = [];
    const seen = new Set<number>();
    for (const p of [
      ...inventory,
      ...orders.map((o) => ({ product_id: o.product_id, symbol: this.symbolOf(o.product_id) })),
    ])
      if (!seen.has(p.product_id)) {
        seen.add(p.product_id);
        try {
          await this.transport.cancelAll(p.product_id);
          cancelled.push(p.product_id);
        } catch (e: any) {
          log.warn(`cancelAll ${p.symbol} failed: ${e?.message ?? e}`);
        }
      }
    for (const b of this.brackets.values())
      if (!seen.has(b.product_id)) {
        seen.add(b.product_id);
        try {
          await this.transport.cancelAll(b.product_id);
          cancelled.push(b.product_id);
        } catch {
          /* ignore */
        }
      }
    // Confirm which protections disappeared before changing durable state.
    const remaining = await this.transport.openOrders();
    const remainingIds = new Set(remaining.map((o) => String(o.id)));
    for (const [id, b] of this.brackets) {
      const legs = [...(b.stop ? [b.stop] : []), ...b.tps];
      for (const l of legs) {
        if (!remainingIds.has(l.exchangeId)) await this.confirmOnce(this.ledger.get(l.ledgerId)!);
        else this.ledger.unknown(l.ledgerId, 'cancel outcome uncertain: close-all');
      }
      if (legs.every((l) => ['filled', 'cancelled'].includes(this.ledger.get(l.ledgerId)?.state ?? '')))
        this.brackets.delete(id);
    }
    const positions = await this.transport.positions([...new Set([...knownProducts, ...seen])]);
    const submitted: Array<{ symbol: string; size: number; order: unknown }> = [];
    for (const p of positions) {
      if (!p.size) continue;
      const payload: OrderPayload = {
        product_id: p.product_id,
        size: Math.abs(Math.round(p.size)),
        side: p.size > 0 ? 'sell' : 'buy',
        order_type: 'market_order',
        reduce_only: true,
        client_order_id: cid(0, 'closeall'),
        purpose: 'close-all',
      };
      const sent = await this.send(payload, 0, p.symbol);
      submitted.push({
        symbol: p.symbol,
        size: p.size,
        order: { id: sent.row.exchangeId, state: sent.row.state, error: sent.error },
      });
      log.error(
        `CLOSE-ALL ${p.symbol} ${payload.side} ${payload.size} → ${sent.row.state} ${sent.row.exchangeId ?? ''} ${sent.error ?? ''}`,
      );
    }
    return { submitted, cancelled, dryRun: this.transport.dryRun };
  }

  status() {
    return {
      mode: this.mode,
      host: this.transport.host,
      baseUrl: this.transport.baseUrl,
      hasKeys: this.transport.hasAuth,
      dryRun: this.transport.dryRun,
      bracket: this.bracketEnabled,
      products: this.products.size,
      brackets: [...this.brackets.values()].map((b) => ({
        positionId: b.positionId,
        symbol: b.symbol,
        stop: b.stop,
        tps: b.tps,
      })),
      unconfirmed: [...this.unconfirmed.keys()],
      stranded: this.strandedExposure(),
      exposure: Object.fromEntries(this.exposure),
      lastReconcile: this.lastReconcile,
      lastRecovery: this.lastRecovery,
      ledger: this.ledger.recent(50),
      outbox: this.outbox.status(),
      accounting: this.accounting.status(),
      dryRunLog: this.transport instanceof DryRunTransport ? this.transport.log.slice(-50) : undefined,
    };
  }
}

function cid(_positionId: number, reason: string): string {
  return `${CID_PREFIX}${reason.replace(/[^a-z0-9]/gi, '').slice(0, 4)}-${randomUUID().replaceAll('-', '').slice(0, 20)}`;
}

/** Build the executor for the configured mode; null in plain `paper` mode. Reads keys from the environment (demo keys only). */
export function createExecutor(
  paper: PaperEngine,
  cfgRef: () => AppConfig,
  env: NodeJS.ProcessEnv = process.env,
): ExchangeExecutor | null {
  const x = cfgRef().execution;
  if (x.mode === 'paper') return null;
  const host = resolveHost(x, env);
  const hasKeys = Boolean(env.DELTA_API_KEY && env.DELTA_API_SECRET);
  if (x.mode === 'dry-run') {
    const reader = hasKeys
      ? new RestTransport(host, { apiKey: env.DELTA_API_KEY, apiSecret: env.DELTA_API_SECRET })
      : new RestTransport(host, {});
    log.warn(
      `execution.mode=dry-run on ${host}: order payloads are logged, nothing is sent${hasKeys ? ' (keys used for read-only reconciliation)' : ''}`,
    );
    return new ExchangeExecutor(paper, cfgRef, new DryRunTransport(reader, host));
  }
  if (!hasKeys) {
    log.warn(
      'execution.mode=testnet but DELTA_API_KEY/DELTA_API_SECRET are not set: falling back to dry-run',
    );
    return new ExchangeExecutor(paper, cfgRef, new DryRunTransport(new RestTransport(host, {}), host));
  }
  log.warn(
    `execution.mode=testnet: paper fills will be mirrored to the Delta India ${host.toUpperCase()} account`,
  );
  return new ExchangeExecutor(
    paper,
    cfgRef,
    new RestTransport(host, { apiKey: env.DELTA_API_KEY, apiSecret: env.DELTA_API_SECRET }),
  );
}

export { ExchangeExecutor as TestnetExecutor };
