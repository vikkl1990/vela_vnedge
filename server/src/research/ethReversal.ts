// ETH Paper research only. An opposite signal never grants a waiver from the
// one-way wallet. The caller still owns ordinary sizing, risk and fill checks.
import { spans, type Vote } from './ethAgentPolicy.ts';

export const staleMs = 60 * 60_000;
type Holding = {
  id: number;
  entryAt: number;
  qtyOpen: number;
  side: Vote['side'];
  scannerId: string;
  tf: string;
};
export type Receipt = {
  id: number;
  entryAt: number;
  qty: number;
  ready: number;
  exchange: number;
  receipt: number;
  filled: number;
};

export function proposeRotation(v: Vote, peers: Vote[], open: Holding[], pending: boolean) {
  const duration = spans[v.tf];
  if (
    !duration ||
    !Number.isSafeInteger(v.at) ||
    !Number.isSafeInteger(v.close) ||
    v.close <= 0 ||
    !Number.isSafeInteger(v.id) ||
    v.id <= 0 ||
    !v.scanner ||
    v.close % duration ||
    v.at < v.close ||
    v.at >= v.close + duration ||
    v.scanner.includes('machine-learning-rsi') ||
    pending ||
    !open.length ||
    new Set(open.map((p) => p.id)).size !== open.length ||
    open.some(
      (p) =>
        !Number.isSafeInteger(p.id) ||
        p.id <= 0 ||
        !Number.isSafeInteger(p.entryAt) ||
        p.side === v.side ||
        !Number.isSafeInteger(p.qtyOpen) ||
        p.qtyOpen <= 0 ||
        !(p.entryAt > 0 && p.entryAt < v.at),
    )
  )
    return;
  const aged = open.filter((p) => v.at - p.entryAt >= staleMs);
  if (!aged.length) return;
  // An earlier recorded reader on another timeframe must agree on this exact
  // close. A later receipt or another frame from the candidate cannot vote.
  const recent = peers.filter(
    (x) =>
      x.id !== v.id &&
      x.scanner !== v.scanner &&
      x.close === v.close &&
      x.at >= x.close &&
      x.at < v.at &&
      v.at - x.at <= 90000 &&
      x.close % spans[x.tf] === 0 &&
      v.at < x.close + spans[x.tf] &&
      !x.scanner.includes('machine-learning-rsi'),
  );
  const agrees =
    recent.some((x) => x.tf !== v.tf && x.side === v.side) && recent.every((x) => x.side === v.side);
  const policies = [];
  if (aged.length === open.length) policies.push('all-aged');
  if (aged.some((x) => x.tf === v.tf && x.scannerId === v.scanner)) policies.push('own-reversal');
  if (agrees) policies.push('two-frames');
  if (!policies.length) return;
  return {
    id: v.id,
    at: v.at,
    side: v.side,
    policies,
    expires: Math.min(v.at + 60000, v.close + duration),
    aged: aged.length,
    holdings: open.map((p) => ({ id: p.id, entryAt: p.entryAt, qty: p.qtyOpen })),
  };
}

export type Rotation = NonNullable<ReturnType<typeof proposeRotation>>;

// Count each incumbent once. No release of old margin on an intent, partial
// fill, mismatched position generation, stale book or new reservation.
export function settledRotation(
  plan: Rotation,
  receipts: Receipt[],
  at: number,
  open: number,
  pending: number,
  latencyMs: number,
) {
  if (
    !Number.isSafeInteger(latencyMs) ||
    latencyMs <= 0 ||
    open !== 0 ||
    pending !== 0 ||
    !Number.isSafeInteger(at) ||
    at >= plan.expires ||
    !plan.holdings.length ||
    plan.holdings.length !== receipts.length
  )
    return;
  const byId = new Map(receipts.map((r) => [r.id, r]));
  if (byId.size !== plan.holdings.length) return;
  let last = plan.at;
  for (const h of plan.holdings) {
    const r = byId.get(h.id);
    if (
      !r ||
      r.entryAt !== h.entryAt ||
      r.qty !== h.qty ||
      ![r.ready, r.exchange, r.receipt, r.filled].every(Number.isSafeInteger) ||
      r.ready !== plan.at + latencyMs ||
      r.exchange < r.ready ||
      r.receipt < r.exchange ||
      r.filled < r.receipt ||
      r.filled - r.exchange > 1000 ||
      r.filled > at
    )
      return;
    last = Math.max(last, r.filled);
  }
  return last;
}
