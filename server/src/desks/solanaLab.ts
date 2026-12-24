import assert from 'node:assert/strict';
import type { Observation, Batch, Diligence } from './solanaFeed.ts';

// USD amounts below use 6-decimal USDC atoms. No wallet or transaction path.
// Shared pricing assumptions. Research and Paper have independent ledgers.
export const terms = Object.freeze({
  cash: 100_000_000,
  ticket: 10_000_000,
  network: 3000,
  latency: 1500,
  ttl: 30000,
  maxHold: 180000,
});
export function swap(x: bigint, y: bigint, amount: bigint, rate: number) {
  assert(x > 0n && y > 0n && amount > 0n && Number.isSafeInteger(rate) && rate >= 0 && rate < 1e6);
  const fee = (amount * BigInt(rate) + 999999n) / 1000000n,
    net = amount - fee;
  return { out: (y * net) / (x + net), fee };
}
const quote = (r: Observation) => BigInt(r.usd);
const asset = (r: Observation) => BigInt(r.units);
export function preview(r: Observation) {
  const buy = swap(quote(r), asset(r), BigInt(terms.ticket), r.fee);
  if (!buy.out) return null;
  // Round-trip mark from the same observed pool only, never an execution.
  const sell = swap(asset(r), quote(r), buy.out, r.fee);
  return Number(sell.out) - terms.ticket - terms.network * 2;
}
export type Seen = Observation & {
  inflow: number | null;
  mark: number | null;
  check: Diligence | null;
  buyers: number;
  pressure: boolean;
  gate: string;
};
export function screen(
  r: Observation,
  prev: Observation | undefined,
  observed: Diligence[],
  at: number,
): Seen {
  const recent = observed.filter(
    (x) =>
      x.pool === r.id && x.mint === r.mint && x.slot <= r.slot && x.at <= r.requested && at - x.at < 180000,
  );
  const latest = recent.at(-1);
  const hold = recent.findLast((x) => {
    if (x.largestTenPct == null) return false;
    const proof = x.holderProof;
    // Preserve historic research replay. New observations with LP evidence
    // must carry a verified holder sample for this exact pool state.
    if (!proof) return !r.lp;
    return (
      proof.source === 'moltnode.ag' &&
      proof.supply === r.supply &&
      proof.creator === r.creator &&
      proof.assetVault === r.assetVault &&
      proof.quoteVault === r.quoteVault &&
      proof.indexSlot <= proof.slot &&
      proof.slot <= x.slot &&
      proof.at <= x.at &&
      at - proof.at < 180000 &&
      proof.accounts >= 1 &&
      proof.accounts <= 20 &&
      Number.isSafeInteger(x.sampleOwners) &&
      x.sampleOwners! <= proof.accounts &&
      typeof x.creatorInSample === 'boolean' &&
      x.largestTenPct >= 0 &&
      /^[0-9a-f]{64}$/.test(proof.hash)
    );
  });
  const check = latest
    ? {
        ...latest,
        ...(r.lp ? { holderProof: hold?.holderProof } : {}),
        largestTenPct: hold?.largestTenPct ?? null,
        creatorInSample: hold?.creatorInSample ?? null,
        sampleOwners: hold?.sampleOwners ?? null,
      }
    : null;
  const buyers = new Set(
    recent.filter((x) => x.flow === 'buy' && x.signature && x.wallet).map((x) => x.wallet),
  ).size;
  const usable =
    prev &&
    prev.id === r.id &&
    prev.mint === r.mint &&
    prev.slot < r.slot &&
    prev.at < r.requested &&
    at - prev.at <= terms.ttl;
  const inflow = usable ? Number(quote(r) - quote(prev!)) / 1e6 : null;
  const pressure = !!(usable && inflow !== null && inflow >= 1 && asset(r) < asset(prev!));
  const mark = preview(r);
  const gate =
    r.reason ??
    (mark === null
      ? 'No round trip'
      : r.lp && r.lpBurn < 90
        ? 'LP burn below 90%'
        : check?.largestTenPct == null ||
            !Number.isFinite(check.largestTenPct) ||
            check.creatorInSample == null ||
            check.sampleOwners == null
          ? 'Holders unknown'
          : check.sampleOwners < 10 || check.largestTenPct > 40
            ? 'Concentrated sample'
            : check.creatorInSample
              ? 'Creator in large accounts'
              : !Number.isFinite(r.lpBurn) || r.lpBurn < 90
                ? 'LP burn unconfirmed'
                : buyers < 2
                  ? 'Buyer diversity unconfirmed'
                  : !pressure
                    ? 'Waiting for inflow'
                    : 'Candidate');
  return { ...r, inflow, pressure, mark, gate, buyers, check };
}
type Ticket = { row: Seen; reason: string };
type Receipt = {
  id: string;
  mint: string;
  side: 'buy' | 'sell';
  at: number;
  signal: number;
  slot: number;
  sourceSlot: number;
  hash: string;
  qty: string;
  usdc: number;
  poolFee: string;
  network: number;
  net: number | null;
  reason: string;
};
export class SpotTrial {
  cash: number = terms.cash;
  pending?: Ticket;
  held?: {
    fill: Receipt;
    spent: number;
    qty: bigint;
    since: number;
    mint: string;
    id: string;
    cost: number;
    proceeds: number;
  };
  receipts: Receipt[] = [];
  stale = 0;
  blocked = 0;
  decisions = 0;
  wins = 0;
  closed = 0;
  net = 0;
  strict: boolean;
  constructor(strict: boolean) {
    this.strict = strict;
  }
  advance(rows: Seen[], at: number, onSignal?: (row: Seen, selected: boolean) => void) {
    const order = this.pending;
    if (order) {
      const sell = !!this.held;
      const row = rows.find((x) => x.id === order.row.id && x.mint === order.row.mint);
      if (!sell && at - order.row.at > terms.ttl) {
        this.pending = undefined;
        this.stale++;
        return;
      }
      if (!row || row.at !== at || row.slot <= order.row.slot || row.requested < order.row.at + terms.latency)
        return;
      if (
        !sell &&
        (row.fee !== order.row.fee ||
          row.decimals !== order.row.decimals ||
          row.creator !== order.row.creator)
      ) {
        this.pending = undefined;
        this.blocked++;
        return;
      }
      if (row.reason) {
        if (!sell) {
          this.blocked++;
          this.pending = undefined;
        }
        return;
      }
      const remaining = this.held?.qty ?? 0n;
      const amount = sell
        ? remaining < asset(row) / 100n
          ? remaining
          : asset(row) / 100n
        : BigInt(terms.ticket);
      if (amount <= 0n) return;
      const { out, fee } = sell
        ? swap(asset(row), quote(row), amount, row.fee)
        : swap(quote(row), asset(row), amount, row.fee);
      if (
        out === 0n ||
        (out > BigInt(Number.MAX_SAFE_INTEGER) && sell) ||
        (sell && out <= BigInt(terms.network))
      )
        return;
      const f: Receipt = {
        id: row.id,
        mint: row.mint,
        side: sell ? 'sell' : 'buy',
        at,
        signal: order.row.at,
        slot: row.slot,
        sourceSlot: order.row.slot,
        hash: row.hash,
        qty: String(sell ? amount : out),
        usdc: sell ? Number(out) : terms.ticket,
        poolFee: String(fee),
        network: terms.network,
        net: null,
        reason: order.reason,
      };
      if (!this.held) {
        assert(this.cash >= terms.ticket + 2 * terms.network);
        this.cash -= terms.ticket + terms.network;
        this.held = {
          id: row.id,
          mint: row.mint,
          qty: out,
          since: at,
          spent: terms.ticket + terms.network,
          cost: terms.ticket,
          proceeds: 0,
          fill: f,
        };
        this.pending = undefined;
      } else {
        const h = this.held;
        this.cash += Number(out) - terms.network;
        h.proceeds += Number(out) - terms.network;
        h.qty -= amount;
        if (!h.qty) {
          f.net = h.proceeds - h.spent;
          this.net += f.net;
          this.closed++;
          if (f.net > 0) this.wins++;
          this.held = undefined;
          this.pending = undefined;
          assert(this.cash === terms.cash + this.net);
        } else this.pending = { row, reason: order.reason };
      }
      this.receipts.push(f);
      if (this.receipts.length > 80) this.receipts.shift();
      return;
    }
    const h = this.held;
    if (h) {
      const r = rows.find((x) => x.id === h.id && x.mint === h.mint);
      if (!r) return;
      const net = Number(swap(asset(r), quote(r), h.qty, r.fee).out) + h.proceeds - terms.network - h.spent;
      const reason =
        net <= -h.cost * 0.03
          ? 'Stop'
          : net >= h.cost * 0.05
            ? 'Target'
            : at - h.since >= terms.maxHold
              ? 'Time exit'
              : null;
      if (reason) this.pending = { row: r, reason };
      return;
    }
    if (this.cash < terms.ticket + terms.network * 2) return;
    const options = rows
      .filter((x) => x.pressure && !x.reason && x.mark !== null)
      .sort((a, b) => b.inflow! - a.inflow! || a.id.localeCompare(b.id));
    this.decisions += options.length;
    const pick = options.find((r) => !this.strict || r.gate === 'Candidate');
    this.blocked += options.length - Number(!!pick);
    if (onSignal) for (const row of options) onSignal(row, row === pick);
    if (pick) this.pending = { row: pick, reason: 'Reserve inflow' };
  }
  view(rows: Seen[]) {
    const active = rows.find((r) => r.id === this.held?.id && r.mint === this.held?.mint);
    return {
      cash: this.cash,
      net: this.net,
      closed: this.closed,
      wins: this.wins,
      decisions: this.decisions,
      blocked: this.blocked,
      expired: this.stale,
      pending: this.pending?.reason ?? null,
      exposure: this.held?.id ?? null,
      residual: this.held ? String(this.held.qty) : null,
      unpriced: !!this.held && (!active || !!active.reason),
      receipts: this.receipts.slice(-12).reverse(),
    };
  }
}
export type Event = { batch: Batch; details: Diligence[] };
export class SpotLab {
  previous = new Map<string, Observation>();
  history = new Map<string, Diligence[]>();
  baseline = new SpotTrial(false);
  candidate = new SpotTrial(true);
  slot = 0;
  at = 0;
  rows: Seen[] = [];
  excluded: Batch['excluded'] = [];
  discovered = 0;
  apply({ batch, details }: Event) {
    assert(batch.slot > this.slot && batch.at > this.at && batch.rows.length <= 12);
    assert(new Set(batch.rows.map((x) => x.id)).size === batch.rows.length);
    for (const x of details) {
      assert(x.at <= batch.at && x.slot <= batch.slot);
      const list = this.history.get(x.mint) ?? [];
      list.push(x);
      this.history.set(x.mint, list.slice(-20));
    }
    for (const [id, items] of this.history) if (items.at(-1)!.at < batch.at - 180000) this.history.delete(id);
    const rows = batch.rows.map((x) => {
      assert(
        x.slot === batch.slot &&
          x.at === batch.at &&
          x.requested <= x.at &&
          x.at - x.requested < 10000 &&
          /^[0-9a-f]{64}$/.test(x.hash),
      );
      return screen(x, this.previous.get(x.id), this.history.get(x.mint) ?? [], batch.at);
    });
    for (const t of [this.baseline, this.candidate]) t.advance(rows, batch.at);
    this.previous = new Map(batch.rows.map((x) => [x.id, x]));
    this.rows = rows;
    this.discovered = batch.discovered;
    this.excluded = batch.excluded;
    this.slot = batch.slot;
    this.at = batch.at;
  }
  view() {
    return {
      desk: 'solana' as const,
      mode: 'research' as const,
      at: this.at,
      slot: this.slot,
      terms,
      discovered: this.discovered,
      excluded: this.excluded,
      rows: this.rows,
      baseline: this.baseline.view(this.rows),
      candidate: this.candidate.view(this.rows),
    };
  }
}
