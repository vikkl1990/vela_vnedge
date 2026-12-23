import assert from 'node:assert/strict';
import { chmodSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { SpotTrial, terms, type Seen } from './solanaLab.ts';

// Forward-only. Research replay never calls this account. All money is in USDC atoms.
export class SolanaPaper extends SpotTrial {
  start: number;
  paused = false;
  armed: number;
  cancelled = 0;
  signals: {
    id: string;
    mint: string;
    name: string;
    slot: number;
    at: number;
    gate: string;
    hash: string;
    inflow: number;
    outcome: string;
    fillSlot?: number;
  }[] = [];
  private resolve(row: Seen, outcome: string, fillSlot?: number) {
    const signal = this.signals.find((s) => s.id === row.id && s.slot === row.slot && s.mint === row.mint);
    if (signal) {
      signal.outcome = outcome;
      if (fillSlot) signal.fillSlot = fillSlot;
    }
  }
  constructor(start: number, snapshot?: string) {
    super(true);
    this.start = this.armed = start;
    if (snapshot) {
      const state = JSON.parse(snapshot);
      assert(state.strict === true && state.start > 0 && state.armed >= state.start);
      if (state.held) state.held.qty = BigInt(state.held.qty);
      Object.assign(this, state);
      assert.equal(this.cash, terms.cash + this.net + (this.held ? this.held.proceeds - this.held.spent : 0));
    }
  }
  serialize() {
    return JSON.stringify(this, (_, x) => (typeof x === 'bigint' ? String(x) : x));
  }
  apply(rows: Seen[], at: number) {
    if (at < this.start) return;
    const order = this.pending;
    if (!this.held) {
      if (this.paused) return;
      rows = rows.filter((r) => r.requested >= this.armed);
      if (order && at - order.row.at <= terms.ttl) {
        // A pulse need not repeat but all safety evidence must still pass at the fill.
        const fill = rows.find((r) => r.id === order.row.id && r.mint === order.row.mint);
        if (fill && !['Candidate', 'Waiting for inflow'].includes(fill.gate)) {
          this.resolve(order.row, 'Blocked at fill · ' + fill.gate);
          this.pending = undefined;
          this.blocked++;
          return;
        }
      }
    }
    const buying = order && !this.held;
    super.advance(rows, at, (row, selected) => {
      const { id, mint, name, slot, gate, hash, inflow } = row;
      this.signals.unshift({
        id,
        mint,
        name,
        slot,
        at,
        gate,
        hash,
        inflow: inflow!,
        outcome: selected ? 'Pending buy' : gate === 'Candidate' ? 'Another pool selected' : gate,
      });
      if (this.signals.length > 48) this.signals.pop();
    });
    if (buying && !this.pending) {
      if (this.held) this.resolve(order.row, 'Filled', this.held.fill.slot);
      else this.resolve(order.row, at - order.row.at > terms.ttl ? 'Expired' : 'Pool changed');
    }
    const receipt = this.receipts.at(-1);
    if (receipt?.at === at) {
      const fill = rows.find((r) => r.id === receipt.id && r.mint === receipt.mint);
      assert(order && fill && fill.hash === receipt.hash && receipt.signal >= this.start);
      return { receipt, order, fill };
    }
  }
  control(action: string, id: string, at: number, rows: Seen[]) {
    if (action === 'close') {
      const h = this.held;
      if (!h || id !== String(h.fill.slot) || this.pending) return false;
      const row = rows.find((r) => r.id === h.id && r.mint === h.mint);
      if (!row) return false;
      this.pending = { row: { ...row, at }, reason: 'Manual exit' };
    } else if (action === 'pause' && !id) {
      this.paused = true;
      if (!this.held && this.pending) {
        this.resolve(this.pending.row, 'Cancelled on pause');
        this.pending = undefined;
        this.cancelled++;
      }
    } else if (action === 'resume' && !id) {
      if (this.paused) this.armed = at;
      this.paused = false;
    } else return false;
    return true;
  }
  snapshot(rows: Seen[]) {
    return {
      ...this.view(rows),
      start: this.start,
      paused: this.paused,
      cancelled: this.cancelled,
      signals: this.signals,
      entry: this.held?.fill ?? null,
      pendingPool: this.pending?.row.id ?? null,
      pendingAt: this.pending?.row.at ?? null,
    };
  }
}

export function serveControls(dir: string, command: (action: string, id: string) => boolean) {
  const path = join(dir, 'controls.sock');
  rmSync(path, { force: true });
  const server = createServer((req, res) => {
    req.resume();
    const id = req.headers['x-position'] ?? '';
    const ok =
      req.method === 'POST' &&
      typeof id === 'string' &&
      /^\/(pause|resume|close)$/.test(req.url ?? '') &&
      command(req.url!.slice(1), id);
    res.writeHead(ok ? 200 : 409).end();
  });
  return server.listen(path, () => chmodSync(path, 0o660));
}
