import type { WorkerAlert } from '../pine/worker.ts';
import type { ExtractOptions, ScanEvent, Side } from './extractor.ts';

// These particular source revisions are chart studies. Stop the generic
// reader from routing either leg of any simulated or pending trade.
const chartOnly = new Set([
  'undertow-liquidity-reversal-model',
  'swing-breakout-gold-1h-strategy',
  'bitcoin-almanac-review-z4dinskb',
  'mirage-liquidity-sweep-pro-review-qbuhu6aw',
  'liquidity-pools-pro-review-uwc4kq9o',
  'self-aware-trend-system-review-sxfwvpmg',
  'fibonacci-structure-engine-review-d7i2kmxr',
  'aperture-profile-zeiierman',
  'volume-reclaim-nodes-zeiierman',
  'volumetric-fair-value-block-zeiierman',
  'higher-timeframe-trend-frontier-zeiierman',
  'rolling-candle-profile-with-buy-sell-signals-zeiierman',
]);

function direction(id: string, a: WorkerAlert): Side | undefined {
  if (id === 'rolling-candle-profile-with-buy-sell-signals-zeiierman') {
    const side = /^Zeiierman Rolling Candle Profile: (BUY|SELL) confirmed on /.exec(a.message)?.[1];
    if (side) return side === 'BUY' ? 'long' : 'short';
  }
  if (id === 'volume-reclaim-nodes-zeiierman') {
    if (a.title === 'Support Mitigated') return 'short';
    if (a.title === 'Resistance Mitigated') return 'long';
  }
  if (id === 'volumetric-fair-value-block-zeiierman') {
    if (a.title === 'Bullish FairValueBlock confirmed') return 'long';
    if (a.title === 'Bearish FairValueBlock confirmed') return 'short';
  }
}

export function authorContext(alerts: WorkerAlert[], opts: ExtractOptions): ScanEvent[] | undefined {
  const id = opts.scannerId;
  if (!id || !chartOnly.has(id)) return;
  return alerts
    .filter((a) => opts.sinceBarTime === undefined || a.time >= opts.sinceBarTime)
    .map((a) => ({
      kind: 'info',
      tp: [],
      side: direction(id, a),
      barTime: a.time,
      barIndex: a.barIndex,
      message: a.message.slice(0, 500),
      label: (a.title || a.message || 'Chart context').slice(0, 90),
      source: a.type,
    }));
}
