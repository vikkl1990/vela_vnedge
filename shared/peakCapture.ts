export const PEAK_BASIS = 'sampled-marked-net-r-v1' as const;
export interface PeakCapture {
  basis: typeof PEAK_BASIS;
  coverage: 'sampled' | 'unavailable';
  reason: string | null;
  peakR: number | null;
  peakAt: number | null;
  netR: number | null;
  givebackR: number | null;
  kept: number | null;
}
