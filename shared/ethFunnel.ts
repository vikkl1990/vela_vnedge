// The ETH desk's signal funnel (decision 386): what was collected, what was eligible, what stopped
// each signal, and what opened. A report of what happened; it decides nothing.

export const FUNNEL_STAGES = [
  "record-only",
  "margin",
  "risk",
  "market",
  "levels",
  "position",
  "no-fill",
  "other",
  "waiting",
  "opened",
] as const;
export type FunnelStage = (typeof FUNNEL_STAGES)[number];

export const FUNNEL_LABEL: Record<FunnelStage, string> = {
  "record-only": "Recorded only, not eligible to trade",
  margin: "Refused: no free margin",
  risk: "Refused: loss limit, drawdown lock or pause",
  market: "Refused: market too quiet or choppy",
  levels: "Refused: stop or target missing, crossed or invalid",
  position: "Refused: already in a position or cooling off",
  "no-fill": "Resting entry not filled in time",
  other: "Refused: other checks",
  waiting: "Waiting: resting entry or decision pending",
  opened: "Opened",
};

export interface FunnelFrame {
  tf: string;
  collected: number;
  eligible: number;
  opened: number;
}
export interface FunnelReport {
  at: number;
  from: number;
  to: number;
  collected: number;
  scanners: number;
  /** Collected less the record-only signals. */
  eligible: number;
  stages: Record<FunnelStage, number>;
  frames: FunnelFrame[];
  /** The commonest refusal reasons among eligible signals, numbers removed so like reasons group. */
  reasons: Array<{ reason: string; stage: FunnelStage; signals: number }>;
  /** How the opened entries were filled: resting at a limit, or at market. */
  entries: { resting: number; market: number; unknown: number };
}

/** Where a signal's recorded action puts it in the funnel. */
export function funnelStage(action: string | null | undefined): FunnelStage {
  const a = action ?? "";
  if (/^(opened|reversed)/.test(a)) return "opened";
  if (/^(pending|received)/.test(a)) return "waiting";
  if (/record only/.test(a)) return "record-only";
  if (/no fill|limit lapsed/.test(a)) return "no-fill";
  if (/margin|leverage cap|cannot fund|exposure|capacity/.test(a))
    return "margin";
  // A desk limit that stops every entry is not the market being quiet.
  if (/drawdown|loss limit|paused|manual halt|kill/.test(a)) return "risk";
  if (/risk regime|choppy|ATR/.test(a)) return "market";
  if (/already in|already open|cooldown|opposite|position/.test(a))
    return "position";
  if (/stop|target|levels|crossed|price moved/.test(a)) return "levels";
  return "other";
}

/** A refusal reason with its numbers and prices removed, so the same reason groups across signals. */
export function funnelReason(action: string): string {
  return action
    .replace(/^(rejected|ignored):/, "")
    .replace(/\$?-?\d[\d,]*(\.\d+)?%?/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 90);
}
