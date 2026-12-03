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

/** Predeclared alternatives, never fitted to today's losses. Each has separate controls and identity. */
export const RETREAT_GUARD_ALTERNATIVES: readonly ScannerProfitProfile[] = Object.freeze(
  [0.25, 0.35].map((minPeakR) =>
    Object.freeze({
      ...RETREAT_GUARD_PROFILE,
      id: `retreat-guard-${Math.round(minPeakR * 100)}`,
      name: `Retreat guard · arm at +${minPeakR.toFixed(2)}R net`,
      minPeakR,
    }),
  ),
);
