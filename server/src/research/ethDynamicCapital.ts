/** Read-only ETH Paper planner. A proposal releases no funds. The caller must
 * revalidate the book, pricing and risk after actual reduction receipts. */
export type CapitalRule = 'demand' | 'consensus' | 'single';
export interface ShortLot {
  id: number;
  entryAt: number;
  frameMs: number;
  original: number;
  remaining: number;
  reduced: number;
  marginEach: number;
  netEach: number;
  riskEach: number;
}
export interface CapitalDemand {
  rule: CapitalRule;
  at: number;
  side: 'long' | 'short';
  independentPaper: boolean;
  available: number;
  ticket: number;
  long: number;
  short: number;
  confirmations: number;
  donors: ShortLot[];
}
export type Reduction = { id: number; qty: number };

const positive = (n: number) => Number.isFinite(n) && n > 0;
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
export function planCapital(d: CapitalDemand): Reduction[] {
  if (
    !d.independentPaper ||
    d.side !== 'long' ||
    !['demand', 'consensus', 'single'].includes(d.rule) ||
    !count(d.at) ||
    !positive(d.ticket) ||
    !positive(d.short) ||
    ![d.available, d.long].every((n) => Number.isFinite(n) && n >= 0) ||
    d.short < d.long * 2 ||
    d.ticket <= d.available + 1e-8 ||
    !count(d.confirmations) ||
    (d.rule === 'consensus' && d.confirmations < 2)
  )
    return [];
  const seen = new Set<number>();
  const lots: ShortLot[] = [];
  for (const x of d.donors) {
    if (!count(x.id) || !x.id || seen.has(x.id)) return [];
    seen.add(x.id);
    if (
      ![x.entryAt, x.frameMs, x.remaining, x.reduced, x.original].every(count) ||
      x.remaining + x.reduced !== x.original ||
      !x.frameMs ||
      d.at - x.entryAt < x.frameMs ||
      ![x.netEach, x.riskEach, x.marginEach].every(positive)
    )
      continue;
    lots.push(x);
  }
  // Fewest contracts, then most realized net per unit of initial risk.
  // Size against released collateral alone. Never spend projected profits.
  lots.sort(
    (a, b) => b.marginEach - a.marginEach || b.netEach / b.riskEach - a.netEach / a.riskEach || a.id - b.id,
  );
  const proposal: Reduction[] = [];
  let need = d.ticket - d.available;
  for (const lot of lots) {
    const limit = d.rule === 'single' ? 1 : Math.floor(lot.original / 4);
    const qty = Math.min(limit - lot.reduced, lot.remaining - 1, Math.ceil((need - 1e-8) / lot.marginEach));
    if (qty < 1) continue;
    proposal.push({ id: lot.id, qty });
    need -= lot.marginEach * qty;
    if (need <= 1e-8) return proposal;
  }
  return [];
}

export function fundedAfterSettlement(
  orders: Reduction[],
  receipts: { id: number; qty: number; at: number }[],
  ready: number,
  now: number,
  available: number,
  ticket: number,
) {
  if (
    !orders.length ||
    orders.length !== receipts.length ||
    !count(ready) ||
    !count(now) ||
    !positive(ticket) ||
    !positive(available) ||
    available + 1e-8 < ticket
  )
    return false;
  const expected = new Map(orders.map((o) => [o.id, o.qty]));
  if (expected.size !== orders.length) return false;
  for (const r of receipts) {
    if (
      !count(r.id) ||
      !count(r.qty) ||
      !r.qty ||
      !count(r.at) ||
      r.at < ready ||
      r.at > now ||
      expected.get(r.id) !== r.qty
    )
      return false;
    expected.delete(r.id);
  }
  return expected.size === 0;
}
