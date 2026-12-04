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
  ok: boolean;
}
