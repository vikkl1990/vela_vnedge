/** Durable partial-target lifecycle: notifications request quantities; only reports complete targets. */
import type { Db } from '../db.ts';
import type { Position } from './logic.ts';
import { stopReason, fillExit, type Fill } from './logic.ts';
import type { PaperConfig } from '../config.ts';
import type { PaperExitExecution } from './exitExecution.ts';
import { randomUUID } from 'node:crypto';

/** One delivery can be offered to multiple account positions. A second delivery
 * of the same exchange event (including after restart) cannot use its remainder. */
export interface TargetDelivery {
  aggressor: 'buy' | 'sell' | null;
  token?: string;
  key?: string;
}

interface Request {
  position_id: number;
  target: number;
  at: number;
  reference: number;
  full_reason: string | null;
  full_at: number | null;
  full_reference: number | null;
}
/**
 * A target counts as hit only when contracts were allocated to it and that many were filled there.
 * A level with nothing allocated is a reference price: zero filled against zero allocated is not a hit.
 */
export function targetLegFilled(p: Pick<Position, 'fills' | 'legs'>, i: number): boolean {
  const allocated = p.legs[i];
  if (!(allocated > 0)) return false;
  const filled = p.fills.filter((f) => f.reason === `tp${i + 1}`).reduce((a, f) => a + f.qty, 0);
  return filled >= allocated;
}

export class PartialExits {
  private db: Db;
  private ledger: PaperExitExecution;
  constructor(db: Db, ledger: PaperExitExecution) {
    this.db = db;
    this.ledger = ledger;
    db.run(
      'CREATE TABLE IF NOT EXISTS paper_target_prints(position_id INTEGER NOT NULL,print_key TEXT NOT NULL,at INTEGER NOT NULL,qty INTEGER NOT NULL,PRIMARY KEY(position_id,print_key))',
    );
    db.run(`CREATE TABLE IF NOT EXISTS paper_target_volume(
      symbol TEXT NOT NULL, print_key TEXT NOT NULL, delivery TEXT NOT NULL,
      exchange_at INTEGER NOT NULL, received_at INTEGER NOT NULL, price REAL NOT NULL,
      aggressor TEXT NOT NULL, available INTEGER NOT NULL CHECK(available>0),
      used INTEGER NOT NULL DEFAULT 0 CHECK(used>=0 AND used<=available),
      PRIMARY KEY(symbol,print_key))`);
    db.run('CREATE INDEX IF NOT EXISTS paper_target_clock ON paper_target_volume(symbol,exchange_at)');
    db.run(`CREATE TABLE IF NOT EXISTS paper_target_allocations(
      order_id INTEGER PRIMARY KEY, position_id INTEGER NOT NULL, symbol TEXT NOT NULL,
      print_key TEXT NOT NULL, qty INTEGER NOT NULL CHECK(qty>0),
      FOREIGN KEY(symbol,print_key) REFERENCES paper_target_volume(symbol,print_key))`);
    db.run(
      `CREATE TABLE IF NOT EXISTS paper_partial_requests(position_id INTEGER NOT NULL,target INTEGER NOT NULL,at INTEGER NOT NULL,reference REAL NOT NULL,full_reason TEXT,full_at INTEGER,full_reference REAL,PRIMARY KEY(position_id,target))`,
    );
  }
  targets(p: Position, index: number, at: number, reference: number) {
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      index >= p.tp.length ||
      at < p.entryAt ||
      !Number.isFinite(at)
    )
      return;
    for (let i = 0; i <= index; i++)
      if (!p.tpHit[i])
        this.db.run(
          `INSERT OR IGNORE INTO paper_partial_requests(position_id,target,at,reference) VALUES(?,?,?,?)`,
          p.id,
          i,
          at,
          reference,
        );
  }
  full(p: Position, reason: string, at: number, reference: number) {
    if (!Number.isFinite(at) || at < p.entryAt || !Number.isFinite(reference) || reference <= 0) return;
    // A protective/full close replaces the unfilled target remainder; confirmed fills stay booked.
    const active = this.ledger.active(p.id);
    if (active && /^tp[123]$/.test(active.reason))
      this.db.run(
        "UPDATE paper_exit_intents SET status='cancelled',last_error='superseded by full close',updated_at=? WHERE id=?",
        at,
        active.id,
      );
    this.db.run(
      `INSERT INTO paper_partial_requests(position_id,target,at,reference,full_reason,full_at,full_reference) VALUES(?,-1,?,?,?,?,?)
   ON CONFLICT(position_id,target) DO UPDATE SET full_reason=coalesce(full_reason,excluded.full_reason),full_at=coalesce(full_at,excluded.full_at),full_reference=coalesce(full_reference,excluded.full_reference)`,
      p.id,
      at,
      reference,
      reason,
      at,
      reference,
    );
  }
  /** Only an already-requested full close frees the native state machine for re-entry.
   * A TP1/TP2 reduction or a stop amendment is not a close. Actual margin stays held. */
  closing(p: Position): boolean {
    return !!this.db.get(
      'SELECT 1 FROM paper_partial_requests WHERE position_id=? AND (full_reason IS NOT NULL OR target=?)',
      p.id,
      p.tp.length - 1,
    );
  }
  /** Fill ledger is authoritative, including partial depth and earlier resting fills. */
  refresh(p: Position) {
    for (let i = 0; i < p.tp.length; i++) if (targetLegFilled(p, i)) p.tpHit[i] = true;
  }
  drain(p: Position, latency: number) {
    if (p.status !== 'open') {
      this.db.run('DELETE FROM paper_partial_requests WHERE position_id=?', p.id);
      return;
    }
    if (this.ledger.active(p.id)) return;
    const r = this.db.get<Request>(
      'SELECT * FROM paper_partial_requests WHERE position_id=? ORDER BY target LIMIT 1',
      p.id,
    );
    if (!r) return;
    if (r.full_reason) {
      this.ledger.request(p, r.full_reason, p.qtyOpen, r.full_reference!, r.full_at!, latency);
      return;
    }
    for (let i = 0; i <= r.target; i++) {
      const filled = p.fills.filter((f) => f.reason === `tp${i + 1}`).reduce((a, f) => a + f.qty, 0);
      const remaining = Math.min(p.qtyOpen, Math.max(0, p.legs[i] - filled));
      if (remaining > 0) {
        this.ledger.request(p, `tp${i + 1}`, remaining, r.reference, r.at, latency);
        return;
      }
    }
    this.db.run('DELETE FROM paper_partial_requests WHERE position_id=? AND target=?', p.id, r.target);
    this.drain(p, latency);
  }
  /** Through-price tape remains a queue approximation, bounded by observed contracts and deduplicated durably. */
  resting(
    p: Position,
    price: number,
    qty: number,
    at: number,
    time: number,
    cfg: PaperConfig,
    tradeId?: string,
    delivery?: TargetDelivery,
  ): Fill[] {
    if (!Number.isSafeInteger(qty) || qty <= 0 || time < p.entryAt) return [];
    const key = tradeId ? `id:${tradeId}` : JSON.stringify([time, price, qty]);
    if (this.db.get('SELECT 1 FROM paper_target_prints WHERE position_id=? AND print_key=?', p.id, key))
      return [];
    let left = qty;
    if (delivery) {
      if (!this.db.inTransaction) throw Error('Target allocation requires a fill transaction');
      if (delivery.aggressor !== (p.side === 'long' ? 'buy' : 'sell')) return [];
      // The in-memory feed clock is empty after a restart. A late delivery
      // must not take precedence over a more recent committed allocation.
      if (
        !delivery.token &&
        this.db.get(
          'SELECT 1 FROM paper_target_volume WHERE symbol=? AND exchange_at>? LIMIT 1',
          p.symbol,
          time,
        )
      )
        return [];
      delivery.token ??= randomUUID();
      delivery.key = key;
      this.db.run(
        `INSERT INTO paper_target_volume(symbol,print_key,delivery,exchange_at,received_at,price,aggressor,available)
         VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(symbol,print_key) DO NOTHING`,
        p.symbol,
        key,
        delivery.token,
        time,
        at,
        price,
        delivery.aggressor,
        qty,
      );
      const balance = this.db.get<{ remaining: number }>(
        'SELECT available-used remaining FROM paper_target_volume WHERE symbol=? AND print_key=? AND delivery=?',
        p.symbol,
        key,
        delivery.token,
      );
      if (!balance?.remaining) return [];
      left = balance.remaining;
    }
    const available = left;
    const fills: Fill[] = [];
    for (let i = 0; i < p.tp.length && left > 0 && p.qtyOpen > 0; i++) {
      if (p.tpHit[i]) continue;
      const through = (cfg.limitFill ?? 'through') === 'through';
      const hit =
        p.side === 'long'
          ? through
            ? price > p.tp[i]
            : price >= p.tp[i]
          : through
            ? price < p.tp[i]
            : price <= p.tp[i];
      if (!hit) break;
      const filled = p.fills.filter((f) => f.reason === `tp${i + 1}`).reduce((n, f) => n + f.qty, 0);
      const n = Math.min(left, p.qtyOpen, Math.max(0, p.legs[i] - filled));
      if (n > 0) {
        fills.push(fillExit(p, p.tp[i], n, `tp${i + 1}`, at, cfg, false));
        left -= n;
      }
    }
    if (fills.length) {
      this.refresh(p);
      const consumed = available - left;
      if (delivery) {
        const changed = this.db.run(
          'UPDATE paper_target_volume SET used=used+? WHERE symbol=? AND print_key=? AND delivery=? AND available-used>=?',
          consumed,
          p.symbol,
          key,
          delivery.token,
          consumed,
        );
        if (Number(changed.changes) !== 1) throw Error('Inconsistent resting target allocation');
      }
      this.db.run('INSERT INTO paper_target_prints VALUES(?,?,?,?)', p.id, key, at, consumed);
    }
    return fills;
  }
  linkOrders(p: Position, fills: Fill[], delivery: TargetDelivery) {
    for (const fill of fills) {
      if (!this.db.inTransaction || !fill.orderId || !delivery.key) throw Error('Missing target order');
      const row = this.db.run(
        `INSERT INTO paper_target_allocations(order_id,position_id,symbol,print_key,qty)
         SELECT ?,?,symbol,print_key,? FROM paper_target_volume WHERE symbol=? AND print_key=? AND delivery=?`,
        fill.orderId,
        p.id,
        fill.qty,
        p.symbol,
        delivery.key,
        delivery.token,
      );
      if (Number(row.changes) !== 1) throw Error('Missing target print for order');
    }
  }
  protect(p: Position, price: number, at: number, latency: number) {
    if (p.sl !== null && (p.side === 'long' ? price <= p.sl : price >= p.sl))
      this.full(p, stopReason(p), at, price);
    this.drain(p, latency);
  }
}
