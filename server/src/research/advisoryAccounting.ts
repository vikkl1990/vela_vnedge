import type { Position } from '../paper/logic.ts';
export interface AdvisoryAccountingPayload {
  position: Position;
  originalQty: number;
  reports: Array<{ at: number; qty: number }>;
}
export function reconciledHypotheticalNet(
  x: AdvisoryAccountingPayload,
  actual: Position['fills'],
  actualQty: number,
) {
  const through = x.reports.at(-1)?.at ?? 0,
    p = x.position;
  let funding = 0;
  for (const f of actual.filter((f) => f.reason === 'funding' && f.at <= through)) {
    const realQty =
      actualQty -
      actual
        .filter((e) => e.reason !== 'entry' && e.reason !== 'funding' && e.qty > 0 && e.at < f.at)
        .reduce((a, e) => a + e.qty, 0);
    const hypotheticalQty =
      f.at < (x.reports[0]?.at ?? Infinity)
        ? realQty
        : x.originalQty - x.reports.filter((e) => e.at < f.at).reduce((a, e) => a + e.qty, 0);
    funding += realQty > 0 ? (f.pnl * hypotheticalQty) / realQty : 0;
  }
  return (
    p.realizedPnl -
    p.fees -
    p.fills.filter((f) => f.reason === 'funding').reduce((a, f) => a + f.pnl, 0) +
    funding
  );
}
