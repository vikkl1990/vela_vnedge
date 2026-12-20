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
  context?: { id: number; at: number; side: string };
};
export type AgentBoard = {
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
