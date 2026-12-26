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
};
