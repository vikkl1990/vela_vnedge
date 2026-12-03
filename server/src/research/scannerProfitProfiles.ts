import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export interface ScannerProfitProfile {
  id: string;
  name: string;
  scanners: readonly string[];
  minPeakR: number;
  peakSpreads: number;
  givebackR: number;
  peakGiveback: number;
  givebackSpreads: number;
  remainingR: number;
  remainingSpreads: number;
  adverseDepth: number;
  confirmMs: number;
  distinctBooks: number;
  requireFlow: boolean;
}
/** Fixed prospective hypotheses, not fitted winners. No engine or configuration setters. */
export const SCANNER_PROFIT_PROFILES: readonly ScannerProfitProfile[] = [
  {
    id: 'trend-impulse',
    name: 'Trend Impulse · continuation protection',
    scanners: ['trend-impulse-channels-zeiierman'],
    minPeakR: 0.25,
    peakSpreads: 4,
    givebackR: 0.1,
    peakGiveback: 0.45,
    givebackSpreads: 2,
    remainingR: 0.06,
    remainingSpreads: 2,
    adverseDepth: -0.25,
    confirmMs: 5000,
    distinctBooks: 3,
    requireFlow: false,
  },
  {
    id: 'supertrend-cluster',
    name: 'SuperTrend Cluster · confirmed pressure',
    scanners: ['supertrend-cluster-zeiierman'],
    minPeakR: 0.25,
    peakSpreads: 4,
    givebackR: 0.1,
    peakGiveback: 0.45,
    givebackSpreads: 2,
    remainingR: 0.06,
    remainingSpreads: 2,
    adverseDepth: -0.25,
    confirmMs: 5000,
    distinctBooks: 3,
    requireFlow: true,
  },
  {
    id: 'ai-predictive-flow',
    name: 'AI Predictive Flow · momentum protection',
    scanners: ['ai-predictive-flow-zeiierman'],
    minPeakR: 0.2,
    peakSpreads: 4,
    givebackR: 0.08,
    peakGiveback: 0.4,
    givebackSpreads: 2,
    remainingR: 0.05,
    remainingSpreads: 2,
    adverseDepth: -0.2,
    confirmMs: 3000,
    distinctBooks: 3,
    requireFlow: true,
  },
  {
    id: 'standard-error-bands',
    name: 'Standard Error Bands · retreat protection',
    scanners: ['standard-error-bands'],
    minPeakR: 0.2,
    peakSpreads: 4,
    givebackR: 0.08,
    peakGiveback: 0.4,
    givebackSpreads: 2,
    remainingR: 0.05,
    remainingSpreads: 2,
    adverseDepth: -0.2,
    confirmMs: 5000,
    distinctBooks: 3,
    requireFlow: false,
  },
  {
    id: 'fisher-divergence',
    name: 'Fisher divergence · reversal protection',
    scanners: ['fisher-transform-of-williams-r-divergence'],
    minPeakR: 0.15,
    peakSpreads: 4,
    givebackR: 0.06,
    peakGiveback: 0.35,
    givebackSpreads: 2,
    remainingR: 0.04,
    remainingSpreads: 2,
    adverseDepth: -0.2,
    confirmMs: 5000,
    distinctBooks: 3,
    requireFlow: false,
  },
].map((p) => Object.freeze({ ...p, scanners: Object.freeze(p.scanners) }));
// Only these NEW research rules change identity if their algorithm or presets change.
// Existing generic studies, scanner readers and paper evidence identities stay untouched.
const producer = createHash('sha256');
for (const file of [
  './intrabarProtection.ts',
  './scannerProfitProfiles.ts',
  './openTradeMonitor.ts',
  './advisoryAccounting.ts',
  './monitorRuntime.ts',
  '../paper/exitExecution.ts',
  '../paper/logic.ts',
  '../orderflow/intrabar.ts',
])
  producer.update(readFileSync(new URL(file, import.meta.url)));
const producerHash = producer.digest('hex');
export function scannerProfitRules(p: ScannerProfitProfile) {
  const signature = createHash('sha256')
    .update(
      JSON.stringify({ producer: producerHash, profile: p, execution: 'existing-advisory-depth-delay-v1' }),
    )
    .digest('hex')
    .slice(0, 16);
  const rule = `scanner-profit-${p.id}-v1:${signature}`;
  return { rule, stressRule: `${rule}:stress`, signature };
}
