/** Reporting and research only. This contract grants no trading or promotion authority. */
export interface SignalTimeline {
  signalId: number;
  scannerId: string;
  symbol: string;
  tf: string;
  kind: string;
  action: string;
  positionId: number | null;
  origin: 'allocated' | 'copy' | 'unknown';
  sourceHash: string | null;
  fingerprint: string | null;
  attempts: number | null;
  stages: Array<{ key: string; at: number | null; label: string; detail: string; basis: 'recorded' | 'scheduled' | 'unavailable' }>;
  fills: Array<{ id: number; at: number; reason: string; qty: number; price: number; source: string | null }>;
  limits: string[];
}
export interface SelectionStudyView {
  version: string;
  mode: 'shadow-observation';
  promotionEligible: false;
  paperSelectionChanged: false;
  candidates: number;
  windows: number;
  changedChoices: number;
  unranked: number;
  comparablePortfolioReplays: number;
  verdict: 'not-proven';
  limitations: string[];
  recent: Array<{ id: string; at: number; side: string; candidates: number; controlSignalId: number | null; candidateSignalId: number | null; changed: boolean; status: string }>;
}
