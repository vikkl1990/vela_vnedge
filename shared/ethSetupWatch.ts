/** Observations only. Only the matched order in the reporting API may supply a fill. */
export type EthPrint = {
  price: number;
  exchangeAt: number;
  receivedAt: number;
};
export type EthCross = EthPrint & {
  closeAt: number;
  aligned: string[];
  opposing: string[];
};
export type EthWatch = {
  tf: string;
  origin: number;
  signalId: number;
  long: boolean;
  pattern: string;
  trigger: number;
  stop: number;
  armedAt: number;
  expires: number;
  nextClose: number;
  partial: boolean;
  beforeArm?: EthPrint;
  first?: EthCross;
  extreme?: number;
  returned?: EthPrint;
  touched?: EthPrint;
  last?: EthPrint;
};
export type EthWatchResult = EthWatch & {
  endedAt: number;
  outcome: "confirmed" | "invalidated" | "expired" | "replaced" | "unconfirmed";
  decisionId?: number;
  reason?: string;
  fill?: {
    orderId: number;
    positionId: number;
    price: number;
    qty: number;
    at: number;
  };
};
export interface EthWatchSnapshot {
  willy?: WillyWatchSnapshot;
  at: number;
  startedAt: number;
  connected: boolean;
  tick?: EthPrint;
  frames: {
    tf: string;
    status: "waiting" | "armed" | "quiet" | "closing" | "unavailable";
    book: string | null;
    watch?: EthWatch;
  }[];
  results: EthWatchResult[];
}

/** A reference crossing can precede a scanner decision, but never authorizes one. */
export type WillyLevel = {
  label: string;
  price: number;
  source: "plot" | "structure";
  from: number;
  touch?: EthPrint;
  before?: EthPrint;
  cross?: EthPrint & { up: boolean };
  returned?: EthPrint;
};
export type WillyCell = {
  scannerId: string;
  tf: string;
  closeAt: number;
  assigned: boolean;
  partial: boolean;
  levels: WillyLevel[];
  unavailable?: string;
  book?: string;
};
export type WillyResolution = WillyCell & {
  endedAt: number;
  status: "entry" | "quiet" | "unverified";
  decisionId?: number;
  long?: boolean;
  reason?: string;
  fill?: EthWatchResult["fill"];
};
export type WillyWatchSnapshot = {
  cells: WillyCell[];
  recent: WillyResolution[];
};
