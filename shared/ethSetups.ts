// Live setups recorded by the lab's watcher (decision 387). Record-only: a setup is a level the
// rule would rest an order at, followed on public candles. Nothing here places an order.

export type SetupStatus =
  "waiting" | "open" | "missed" | "won" | "lost" | "timed";

export interface LiveSetup {
  id: string;
  rule: string;
  title: string;
  side: "long" | "short";
  /** When the rule's conditions were complete, in seconds. */
  at: number;
  /** When the watcher first recorded it. */
  seenAt: number;
  entry: number;
  stop: number;
  target: number;
  expireMin: number;
  holdMin: number;
  riskBps: number;
  status: SetupStatus;
  reason?: string;
  entryT?: number;
  exitT?: number;
  exitPx?: number;
  /** Result in units of the risk to the stop. */
  r?: number;
  /** Result after fees, in basis points of the entry price. */
  netBps?: number;
}

export interface SetupLedger {
  /** Null until the watcher has run once. */
  goLive: number | null;
  updatedAt?: number;
  /** Open time of the newest one-minute bar the watcher held. */
  lastBar?: number;
  priceError?: string | null;
  setups: LiveSetup[];
}

export interface SetupSummary {
  seen: number;
  waiting: number;
  open: number;
  missed: number;
  finished: number;
  won: number;
  lost: number;
  totalR: number;
  /** Average result of a finished setup after fees, in basis points; 0 with none finished. */
  netBps: number;
}

const FINISHED: readonly SetupStatus[] = ["won", "lost", "timed"];
export const setupFinished = (s: LiveSetup) => FINISHED.includes(s.status);

export function setupSummary(ledger: SetupLedger): SetupSummary {
  const all = ledger.setups;
  const finished = all.filter(setupFinished);
  const sum = (k: "r" | "netBps") =>
    finished.reduce((a, s) => a + (s[k] ?? 0), 0);
  const count = (status: SetupStatus) =>
    all.filter((s) => s.status === status).length;
  return {
    seen: all.length,
    waiting: count("waiting"),
    open: count("open"),
    missed: count("missed"),
    finished: finished.length,
    won: count("won"),
    lost: count("lost"),
    totalR: Number(sum("r").toFixed(2)),
    netBps: finished.length
      ? Number((sum("netBps") / finished.length).toFixed(1))
      : 0,
  };
}
