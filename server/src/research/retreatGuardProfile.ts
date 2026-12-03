import type { ScannerProfitProfile } from './scannerProfitProfiles.ts';

/** One frozen hypothesis, compared separately per book, scanner, market, TF and policy.
 * This is an observer, never an execution or risk override. */
export const RETREAT_GUARD_PROFILE: ScannerProfitProfile = Object.freeze({
  id: 'retreat-guard',
  name: 'Retreat guard · all scanner/timeframe controls',
  scanners: Object.freeze(['*']),
  minPeakR: 0.15,
  peakSpreads: 4,
  givebackR: 0.06,
  peakGiveback: 0.35,
  givebackSpreads: 2,
  remainingR: 0.03,
  remainingSpreads: 2,
  adverseDepth: -0.2,
  confirmMs: 5000,
  distinctBooks: 3,
  requireFlow: false,
});
