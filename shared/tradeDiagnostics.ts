export interface TradeDiagnostics {
  from: number;
  to: number;
  book: 0 | 2;
  truncated: boolean;
  promotionEligible: false;
  groups: Array<{
    key: string;
    scanner: string;
    symbol: string;
    tf: string;
    policyId: string | null;
    closed: number;
    net: number;
    stops: number;
    stopBelowHalfR: number;
    stopsNeverGreen: number;
    stopExecutionCost: number;
    stopExecutionMeasured: number;
    stopTriggerOvershoot: number;
    stopAfterTriggerCost: number;
    entriesOverFiveMinutes: number;
    modeledMakerEntries: number;
    reviews: number;
    waits: Array<{ seconds: number; controls: number; skipped: number; losersAvoided: number; winnersBlocked: number; discoveryDelta: number }>;
    invalidation: { controls: number; skipped: number; losersAvoided: number; winnersBlocked: number; discoveryDelta: number };
  }>;
}
