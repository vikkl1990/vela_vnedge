/** ETH Paper allocation experiments. Caller supplies a receipt-time quote
 * and the leverage already earned by this policy. No repricing of open lots. */
import { feeFor } from '../paper/logic.ts';
import type { PaperConfig } from '../config.ts';

export type ReserveMode = 'current' | 'empty' | 'majority' | 'two' | 'shortCrowd' | 'shortOnly';
export interface CommittedMargin {
  available: number;
  long: number;
  short: number;
}

export function minimumTicket(price: number, contractValue: number, leverage: number, cfg: PaperConfig) {
  const limits = cfg.ethScannerPaper;
  if (
    !limits?.wholeContractBounds ||
    !limits.independentSides ||
    ![
      price,
      contractValue,
      leverage,
      limits.minMarginUsd,
      limits.maxMarginUsd,
      limits.minLeverage,
      limits.maxLeverage,
    ].every((n) => Number.isFinite(n) && n > 0) ||
    leverage < limits.minLeverage ||
    leverage > limits.maxLeverage
  )
    return;
  const qty = Math.ceil((limits.minMarginUsd * leverage) / (price * contractValue) - 1e-9);
  const margin = (price * contractValue * qty) / leverage;
  const fee = feeFor(price, qty, contractValue, cfg);
  if (
    !Number.isSafeInteger(qty) ||
    qty < 1 ||
    !Number.isFinite(fee) ||
    fee < 0 ||
    margin < limits.minMarginUsd - 1e-8 ||
    margin > limits.maxMarginUsd + 1e-8
  )
    return;
  return { qty, margin, fee, cash: margin + fee };
}

// Reserve a whole opposite ticket only while adding to the crowded side.
// Already-funded independent positions retain every stop and all collateral.
// A reservation never grants eligibility, raises leverage or bypasses sizing.
export function reserveDecision(
  mode: ReserveMode,
  book: CommittedMargin,
  side: 'long' | 'short',
  charge: number,
  oppositeCash: number,
) {
  if (
    !['current', 'empty', 'majority', 'two', 'shortCrowd', 'shortOnly'].includes(mode) ||
    !['long', 'short'].includes(side) ||
    ![book.available, book.long, book.short, charge, oppositeCash].every(
      (x) => Number.isFinite(x) && x >= 0,
    ) ||
    charge <= 0 ||
    oppositeCash <= 0
  )
    throw Error('Invalid ETH capital input');
  const same = book[side],
    other = book[side === 'long' ? 'short' : 'long'];
  const crowded =
    same > other + 1e-8 &&
    (mode === 'empty' || mode === 'shortOnly' ? other === 0 : same >= other * 2) &&
    ((mode !== 'shortCrowd' && mode !== 'shortOnly') || side === 'short');
  const retained = mode !== 'current' && crowded ? oppositeCash * (mode === 'two' ? 2 : 1) : 0;
  const after = book.available - charge;
  return {
    retained,
    after,
    reason: after < -1e-8 ? 'unfunded' : after < retained - 1e-8 ? 'reserve' : 'fits',
  } as const;
}
