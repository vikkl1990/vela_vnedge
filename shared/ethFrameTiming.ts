/** Scanner diagnostics only. Each frame refers to its own most recent closed candle. */
export interface EthFrameTiming {
  at: number;
  frames: {
    tf: string;
    closeAt: number;
    assigned: number;
    timed: number;
    firstStartMs: number | null;
    maxQueueMs: number | null;
  }[];
  overlap: { closeAt: number; peak: number; due: number } | null;
}
