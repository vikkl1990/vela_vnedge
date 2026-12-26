// The ETH selector: a record-only score written beside every ETHUSD entry signal.
// It never admits, refuses, sizes or closes anything; it exists so the desk can show how
// signals with a given score went before any rule is allowed to act on the score.
export type SelectorBand = {
  key: string;
  label: string;
  /** Entry signals recorded in the band. */
  signals: number;
  /** Signals the desk turned into a position, open or closed. */
  opened: number;
  closed: number;
  wins: number;
  /** After fees, closed positions only. */
  net: number;
  /**
   * Signals the desk did not take, followed for up to four hours from the signal's own price:
   * how many reached the first target or the stop, and the sum of their results in units of risk
   * after costs. A reference, not a result: a refused order was never filled.
   */
  skipped: { resolved: number; targets: number; stops: number; sumR: number };
};
export type EthSelectorReport = {
  at: number;
  from: number;
  to: number;
  /** When the selector started recording; null before its first row. */
  since: number | null;
  version: number;
  /** The candidate rule under forward test: many scanners agreeing against the hourly trend on 15m or longer. */
  candidate: SelectorBand;
  agreement: SelectorBand[];
  trend: SelectorBand[];
  /** By reward to the first target per unit of risk, both after round-trip costs. */
  reward: SelectorBand[];
};
/** The selector's figures for one signal, attached to its decision row. */
export type SelectorNote = {
  /** Reward to the first target per unit of risk after costs; null when no stop or target was published. */
  reward: number | null;
  /** For a signal the desk did not take: 'target', 'stop', 'expired', 'unknown', or null while unresolved. */
  outcome: string | null;
  outcomeR: number | null;
};
