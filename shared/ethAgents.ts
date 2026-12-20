export type AgentRole =
  | "SCOUT"
  | "SIGNAL"
  | "WHALE"
  | "RUG"
  | "SHILL"
  | "SNIPER"
  | "RISK"
  | "CHIEF"
  | "EXIT"
  | "JOURNAL";
export type AgentReading = {
  role: AgentRole;
  call: string;
  detail: string;
  tone: "neutral" | "positive" | "negative" | "unknown";
  at: number;
};
export type AgentFill = {
  id: number;
  at: number;
  reason: string;
  qty: number;
  price: number;
  fee: number | null;
  source: string;
  waived: boolean | null;
};
export type IndicatorFrame = {
  tf: string;
  closedAt: number;
  receivedAt: number;
  close: number;
  ema8: number;
  ema21: number;
  vwap: number;
  rsi: number;
  previousRsi: number;
  relativeVolume: number;
  seeded: boolean;
};
export type TradeIndicators = {
  history?: {
    count: number;
    wins: number;
    days: number;
    meanR: number;
    weak: boolean;
    through: number;
  };
  signal: IndicatorFrame;
  context: IndicatorFrame;
  setup: "continuation" | "reversal" | "wait";
  reason: string;
};
export type AgentCall = {
  indicators?: TradeIndicators | null;
  weakHistory?: boolean;
  exitReason?: "protect" | "failure";
  at: number;
  opposed: boolean;
  against: number;
  support: number;
  frames: string[];
  sideIds: number[];
  flow: number | null;
  depth: number | null;
  drop: number | null;
  sniper: boolean;
  eligible: boolean;
  exitAt?: number;
};
export type AgentComparison = {
  arm: string;
  total: number;
  paired: number;
  available: number;
  actual: number;
  candidate: number;
  stressDelta: number;
  avoided: number;
  green: number;
  cut: number;
  lost: number;
  skipped: number;
  early: number;
};
export type AgentStudy = {
  through: number;
  cut: number;
  all: AgentComparison[];
  later: AgentComparison[];
};
export type AgentDecision = {
  id: number;
  at: number;
  scanner: string;
  tf: string;
  side: "long" | "short";
  action: string;
  price: number | null;
  stop: number | null;
  position: number | null;
  open: number | null;
  stage:
    | "blocked"
    | "pending"
    | "open"
    | "closed"
    | "exiting"
    | "cancelled"
    | "unverified";
  fills: AgentFill[];
  net: number | null;
  review?: AgentCall;
  context?: { id: number; at: number; side: string };
};
export type AgentBoard = {
  study?: AgentStudy;
  servedAt?: number;
  at: number;
  started: number;
  tf: string;
  scanner: string | null;
  symbol: "ETHUSD";
  mode: "paper";
  tickAt: number | null;
  frames: { tf: string; assigned: number; live: number; crossed: number }[];
  scanners: { id: string; name: string; live: boolean; crossed: boolean }[];
  roles: AgentReading[];
  changes: AgentReading[];
  decisions: AgentDecision[];
  latestFill: {
    scanner: string;
    tf: string;
    position: number;
    signal: number;
    fill: AgentFill;
  } | null;
};
