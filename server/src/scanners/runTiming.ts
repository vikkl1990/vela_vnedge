/** Advisory clocks from the existing run. Never admission or profitability evidence. */
export interface ScannerRunTiming {
  scannerId: string;
  symbol: string;
  tf: string;
  barClosedAt: number;
  requestedAt: number;
  completedAt: number;
  elapsedMs: number;
  workerMs: number;
  /** Includes any footprint wait before dispatch. Absent for old rows and shared consumers. */
  queueMs?: number;
  /** Latest dispatch in case of retry. Earlier rows have no dispatch clocks. */
  queuedAt?: number;
  startedAt?: number;
  /** Handler completed, including decisions, or absent if delivery was skipped. */
  deliveredAt?: number;
  ok: boolean;
}
