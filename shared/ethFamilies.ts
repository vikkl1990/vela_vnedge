/** The script families shown on the Scanner chart page, in tab order. */
export const ETH_FAMILIES = [
  "willy",
  "zeiierman",
  "algoalpha",
  "vnedge",
] as const;
export type EthFamily = (typeof ETH_FAMILIES)[number];
export const ETH_FAMILY_NAME: Record<EthFamily, string> = {
  willy: "Willy",
  zeiierman: "Zeiierman",
  algoalpha: "AlgoAlpha",
  vnedge: "VN Edge",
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
  /** Assigned timeframes the script has shown it cannot run on, with the reason. */
  blocked: Record<string, string>;
  cells: Record<string, FamilyCell>;
}
/** What a scanner's recorded entries went on to do (see server scanners/adapt.ts). */
export interface FamilyScore {
  scannerId: string;
  n: number;
  meanBps: number;
  winRate: number;
  thin: boolean;
}
export interface ScoreReport {
  at: number;
  /** Minutes each entry is followed for. */
  horizonMin: number;
  /** Round-trip cost charged to every entry, in basis points. */
  costBps: number;
  /** Hours of entries covered: limited by the one-minute candles held. */
  hours: number;
  scores: FamilyScore[];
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
  // In-house scripts are filed as OPERATOR<number>-<name>-operator.pine.
  if (/^OPERATOR\d+-/.test(s.file)) return "vnedge";
  return undefined;
}
