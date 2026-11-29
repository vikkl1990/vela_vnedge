export interface FeeBudget {
  feeR: number | null;
  limitR: number | null;
  entry: number;
  stop: number;
  crossingPct: number;
  maker: boolean;
  at: number;
  phase: string;
  basis: "recorded-admission" | "current-taker-estimate";
}
