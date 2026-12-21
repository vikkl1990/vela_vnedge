import type { PaperEngine } from '../paper/engine.ts';
type Exposure = { tf: string; side: string; scannerId: string };
export function overlap(s: Exposure, held: Exposure[]) {
  const same = held.filter((p) => p.side === s.side);
  return {
    sameSide: same.length,
    sameFrame: same.filter((p) => p.tf === s.tf).length,
    sameScanner: same.filter((p) => p.scannerId === s.scannerId).length,
  };
}
// Observational. A slot is a ceiling before contract rounding, fees and risk limits.
// Both pending commitments and unrealized losses are already debited by ethPortfolio.
export function capitalReceipt(
  book: Pick<PaperEngine, 'ethPortfolio' | 'openPositions'>,
  s: Exposure,
  minMargin: number,
) {
  const wallet = book.ethPortfolio();
  if (
    !wallet.independentSides ||
    !(minMargin > 0) ||
    ![minMargin, ...Object.values(wallet).filter((x) => typeof x === 'number')].every(Number.isFinite) ||
    wallet.available < 0
  )
    return;
  const held = book.openPositions().filter((p) => p.symbol === 'ETHUSD' && p.qtyOpen > 0);
  return {
    ...wallet,
    minMargin,
    slotCeiling: Math.floor((wallet.available + 1e-8) / minMargin),
    ...overlap(s, held),
    openIds: held.map((p) => p.id),
  };
}
