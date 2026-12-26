/** The three script families shown on the Scanner chart page, in tab order. */
export const ETH_FAMILIES = ["willy", "zeiierman", "algoalpha"] as const;
export type EthFamily = (typeof ETH_FAMILIES)[number];
export const ETH_FAMILY_NAME: Record<EthFamily, string> = {
  willy: "Willy",
  zeiierman: "Zeiierman",
  algoalpha: "AlgoAlpha",
};

/** What one scanner did on one timeframe in the reporting window. */
export interface FamilyCell {
  entries: number;
  exits: number;
  info: number;
  /** Entry signals that became a position or a resting order. */
  taken: number;
  last: {
    at: number;
    kind: string;
    side: string | null;
    action: string | null;
  } | null;
}
export interface FamilyScanner {
  id: string;
  name: string;
  /** Signals are recorded and never traded. */
  recordOnly: boolean;
  /** Timeframes the scanner is assigned to, in desk order. */
  frames: string[];
  cells: Record<string, FamilyCell>;
}
export interface FamilyReport {
  at: number;
  hours: number;
  families: Record<EthFamily, FamilyScanner[]>;
}

/** Which family a script belongs to, from its own identity; undefined for anything else. */
export function familyOf(
  s: { id: string; name: string; file: string },
  willy: boolean,
): EthFamily | undefined {
  if (willy) return "willy";
  const text = s.name + " " + s.file;
  if (/zeiierman/i.test(text)) return "zeiierman";
  if (/algoalpha/i.test(text)) return "algoalpha";
  return undefined;
}
