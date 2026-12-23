import type { AgentDecision } from './ethAgents.ts';
export type Comparison = {
  closed: number;
  skips: number;
  wins: number;
  wr: number | null;
  net: number | null;
  cut: number;
  changed: number;
};
export type WindowGroup = { group: string; total: number; paired: number; stopsAvoided: number } & Record<
  'actual' | 'entry' | 'exit' | 'joint' | 'stress' | 'reserve',
  Comparison
>;
export type DeskStudy = {
  start: number;
  through: number;
  signals: number;
  capacity: number;
  competing: number;
  decisions: number;
  groups: WindowGroup[];
  scanners: WindowGroup[];
};
export type Ranked = Omit<AgentDecision, 'review'> & {
  verdict: { points: number | null; regime: string; reasons: string[]; plan: string };
  capacity: boolean;
  observed: number | null;
  flow: number | null;
  depth: number | null;
  close?: number;
  exitWatch: string | null;
  protection?: string;
};
export type EthDeskView = {
  desk: 'eth';
  at: number;
  mode: 'paper';
  total: number;
  capacity: number;
  overlap: number;
  rows: Ranked[];
};
export type SpotReceipt = {
  id: string;
  mint: string;
  side: 'buy' | 'sell';
  at: number;
  signal: number;
  slot: number;
  sourceSlot: number;
  hash: string;
  qty: string;
  usdc: number;
  poolFee: string;
  network: number;
  net: number | null;
  reason: string;
};
export type SpotTrialView = {
  cash: number;
  net: number;
  closed: number;
  wins: number;
  decisions: number;
  blocked: number;
  expired: number;
  pending: string | null;
  exposure: string | null;
  residual: string | null;
  unpriced: boolean;
  receipts: SpotReceipt[];
};
export type SolanaView = {
  desk: 'solana';
  mode: 'research' | 'paper';
  paper?: SpotTrialView & {
    start: number;
    paused: boolean;
    cancelled: number;
    signals?: {
      id: string;
      mint: string;
      name: string;
      slot: number;
      at: number;
      gate: string;
      hash: string;
      inflow: number;
      outcome: string;
      fillSlot?: number;
    }[];
    entry: SpotReceipt | null;
    pendingPool: string | null;
    pendingAt: number | null;
  };
  at: number;
  slot: number;
  discovered: number;
  terms: { ticket: number; network: number; latency: number; cash: number; maxHold: number };
  excluded: { name: string; reason: string; id: string }[];
  rows: {
    id: string;
    mint: string;
    name: string;
    usd: string;
    lpBurn: number;
    fee: number;
    mark: number | null;
    pressure: boolean;
    buyers: number;
    gate: string;
    inflow: number | null;
    creator: string;
    reason: string | null;
    check: {
      largestTenPct: number | null;
      sampleOwners: number | null;
      creatorInSample: boolean | null;
      flow: string;
      signature: string | null;
    } | null;
  }[];
  newPools: {
    at: number;
    rows: { name: string; mint: string; id: string; venue: string; opened: number }[];
  } | null;
  baseline: SpotTrialView;
  candidate: SpotTrialView;
};
