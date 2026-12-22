import type { Bar } from '../data/candleStore.ts';
import type { WillyLevel } from '../../../shared/ethSetupWatch.ts';
import { WILLY_CONTRACTS, willyContract } from '../scanners/willyContracts.ts';

// Only price-valued outputs. In particular, scores, offsets, oscillators,
// position entry/TP/SL plots and retroactively placed labels aren't triggers.
const plotNames: Record<string, string[]> = {
  'structure-anchored-vwap': ['VWAP', '+1 band', '-1 band'],
  'reactive-trail-system': ['Trail'],
  'liquidity-trail-matrix': ['Band 1', 'Band 2'],
  'meridian-flow': ['ATR Trend ▲', 'ATR Trend ▼'],
  'synapse-trail-pro': ['Synapse Trail'],
  'pulse-trend-radar': ['Trend'],
  'stealthtrail-supertrend-ml-pro': ['Band'],
  'adaptive-ichimoku-nexus': ['Tenkan-Sen', 'Kijun-Sen'],
  'precision-sniper': ['EMA Fast', 'EMA Slow'],
  'stealthtrail-supertrend': ['SuperTrend Band'],
  'adaptive-momentum-classifier': ['Band Upper', 'Band Lower'],
  'smarttrend-pro': ['Cloud Fast', 'Cloud Slow', 'AVTE Trend'],
  'adaptive-volatility-trend': ['Adaptive Trend', 'Upper Band', 'Lower Band'],
  'phantom-trend-cloud': ['Upper Cloud', 'Lower Cloud', 'Midline'],
};
export function pricePlots(id: string, plots: Map<string, number>, now: number): WillyLevel[] {
  const key = willyContract(id)?.scannerIds[0];
  if (!key) return [];
  const out: WillyLevel[] = [];
  for (const label of plotNames[key] ?? []) {
    const price = plots.get(label);
    if (price && Number.isFinite(price) && price > 0 && !out.some((x) => x.price === price))
      out.push({ label, price, source: 'plot', from: now });
  }
  return out;
}

type Input = Record<string, number | string | boolean>;
type Context = { levels: WillyLevel[]; unavailable?: string };
// An observed market component only. The actual Pine reader owns all
// confluence, pattern recognition, filters, entry direction and risk.
export function references(id: string, bars: Bar[], from: number, inputs: Input = {}): Context {
  const key = willyContract(id)?.scannerIds[0];
  const none = (unavailable: string): Context => ({ levels: [], unavailable });
  const prices = (pairs: [string, number][]): Context => {
    const levels: WillyLevel[] = [];
    for (const [label, price] of pairs)
      if (Number.isFinite(price) && price > 0 && !levels.some((l) => l.price === price))
        levels.push({ label, price, source: 'structure', from });
    return levels.length ? { levels } : none('Waiting for confirmed structure');
  };
  const n = (key: string, fallback: number) =>
    Number.isInteger(inputs[key]) && Number(inputs[key]) > 0 && Number(inputs[key]) <= 200
      ? Number(inputs[key])
      : fallback;
  const edges = (len: number) => {
    const list = bars.slice(-len);
    return [Math.max(...list.map((b) => b.high)), Math.min(...list.map((b) => b.low))];
  };
  const range = (len: number, name: string) => {
    const [h, l] = edges(len);
    return bars.length < len
      ? none('Warming up')
      : prices([
          [name + ' high · ' + len, h],
          [name + ' low · ' + len, l],
        ]);
  };
  // Require both sides of each pivot, never date an observation back to the pivot.
  const pivot = (k: number, name: string, age = bars.length) => {
    const points: [string, number][] = [];
    for (const dir of ['high', 'low'] as const) {
      for (let i = bars.length - 1 - k; i >= Math.max(k, bars.length - age - 1); i--) {
        let ok = true;
        for (let j = i - k; j <= i + k; j++) {
          if (i === j) continue;
          const d = (bars[j][dir] - bars[i][dir]) * (dir === 'high' ? 1 : -1);
          if (d > 0 || (d === 0 && j > i)) {
            ok = false;
            break;
          }
        }
        if (ok) {
          points.push([name + ' ' + dir + ' · ' + k, bars[i][dir]]);
          break;
        }
      }
    }
    return prices(points);
  };
  const ema = (len: number) => {
    let v = bars[0].close;
    const a = 2 / (1 + len);
    for (const b of bars) v += a * (b.close - v);
    return v;
  };
  const vwap = (list: Bar[], label: string) =>
    prices([
      [
        label,
        list.reduce((v, b) => v + ((b.high + b.low + b.close) / 3) * b.volume, 0) /
          list.reduce((v, b) => v + b.volume, 0),
      ],
    ]);
  const midpoint = (len: number) => edges(len).reduce((a, b) => a + b) / 2;
  const fib = (len: number) => {
    const [h, l] = edges(len);
    return prices([
      [len + ' bar midpoint', midpoint(len)],
      ['38.2% of ' + len + ' bars', l + (h - l) * 0.382],
      ['61.8% of ' + len + ' bars', l + (h - l) * 0.618],
    ]);
  };
  if (!key || !bars.length) return none('No reference');
  switch (key) {
    case 'undertow-liquidity-reversal-model':
      return pivot(n('poolLenInput', 8), 'Liquidity pool pivot');
    case 'harmonic-gartley-engine':
      return range(n('rangeBarsInput', 4), 'Breakout window');
    case 'kalman-supertrend-sentinel-v1-native':
      return range(n('atrLenRiskInput', 13), 'Risk ATR window');
    case 'htf-sweep-cisd-market':
      return pivot(n('pivotLenInput', 3), 'CISD swing');
    case 'reaction-level-matrix':
      return pivot(n('swingLenInput', 6), 'Reaction pivot');
    case 'mirage-liquidity-sweep-pro':
      return pivot(n('swingLenInput', 21), 'Sweep pivot', n('lookbackBarsInput', 80));
    case 'meridian-flow':
      return pivot(n('swingLenInput', 13), 'Structure');
    case 'liquidity-pools-pro':
      return pivot(n('manualPivotLenInput', 8), 'Liquidity pivot');
    case 'abcd-harmonic-projection':
      return pivot(n('zigzagLengthInput', 8), 'Zigzag pivot');
    case 'breakout-pattern-setup':
      return pivot(n('pivotLenInput', 5), 'Pattern pivot');
    case 'smart-breakout-targets':
      return range(n('squeezeLengthInput', 20), 'Compression range');
    case 'adaptive-squeeze-momentum-pro':
      return range(n('momLengthInput', 20), 'Momentum range');
    case 'amd-po3-with-live-edge-stats':
      return range(20, 'Donchian');
    case 'precision-sniper': {
      const fast = n('emaFastLenInput', 9),
        slow = n('emaSlowLenInput', 21);
      const a = 2 / (fast + 1),
        b = 2 / (slow + 1);
      return prices([
        [
          'Next EMA ' + fast + '/' + slow + ' crossover',
          ((1 - b) * ema(slow) - (1 - a) * ema(fast)) / (a - b),
        ],
      ]);
    }
    case 'adaptive-ichimoku-nexus':
      return prices([
        ['9 bar midpoint', midpoint(9)],
        ['26 bar midpoint', midpoint(26)],
      ]);
    case 'synapse-trail-pro':
      return pivot(n('swingLeftInput', 3), 'Trail swing');
    case 'pulse-trend-radar':
      return pivot(n('liqPivotInput', 4), 'Liquidity pivot');
    case 'structure-anchored-vwap':
      return vwap(bars.slice(-55), 'Rolling VWAP · 55');
    case 'smarttrend-pro':
      return pivot(n('swingLenInput', 10), 'Trend swing');
    case 'phantom-trend-cloud':
      return range(n('ribbonLenInput', 21), 'Ribbon window');
    case 'reactive-trail-system':
      return range(n('maLenInput', 21), 'Trail window');
    case 'liquidity-trail-matrix':
      return range(n('retestWindowInput', 8), 'Retest window');
    case 'stealthtrail-supertrend':
    case 'stealthtrail-supertrend-ml-pro':
      return range(n('atrLengthInput', 13), 'ATR window');
    case 'adaptive-volatility-trend':
      return range(n('lengthInput', 21), 'Trend window');
    case 'adaptive-momentum-classifier':
      return prices([['9 bar ROC zero', bars.at(-n('rocLenInput', 9))?.close ?? NaN]]);
    case 'strat-trap-vwap-engine':
      return range(1, 'Previous candle');
    case 'ict-structure-engine':
    case 'smart-money-engine':
      return pivot(5, 'Structure pivot');
    case 'swing-volume-profile-pro':
      return vwap(bars.slice(-50), 'Rolling VWAP · 50');
    case 'daily-volume-profile-pro': {
      const day = Math.floor(bars.at(-1)!.time / 86400000);
      const session = bars.filter((b) => Math.floor(b.time / 86400000) === day);
      return session[0]?.time === day * 86400000
        ? vwap(session, 'UTC session VWAP')
        : none('Session incomplete');
    }
    case 'wyckoff-range-engine':
      return range(50, 'Range');
    case 'elliott-impulse-engine':
      return pivot(8, 'Wave pivot');
    case 'adaptive-fibonacci-trailing-system':
    case 'fibonacci-structure-engine':
      return fib(55);
    case 'self-aware-trend-system':
      return range(14, 'Trend window');
    case 'squeeze-breakout-pro':
      return range(20, 'Compression window');
    case 'volume-weighted-s-r-zones':
    case 'auto-s-r-channels':
      return pivot(10, 'S/R pivot');
    case 'adaptive-pivot-structure':
      return pivot(5, 'Pivot');
    case 'nexus-fusion-engine-ml':
    case 'adaptive-momentum-fusion':
      return prices([['12 bar momentum zero', bars.at(-12)?.close ?? NaN]]);
    case 'adaptive-spectral-forecast':
      return prices([['32 bar mean', bars.slice(-32).reduce((a, b) => a + b.close, 0) / 32]]);
    case 'ict-session-zones-sweep-signals': {
      const boundary = Math.floor(from / 86400000) * 86400000;
      const session = bars.filter((b) => b.time >= boundary - 86400000 && b.time < boundary);
      return session[0]?.time === boundary - 86400000
        ? prices([
            ['Prior UTC high', Math.max(...session.map((b) => b.high))],
            ['Prior UTC low', Math.min(...session.map((b) => b.low))],
          ])
        : none('Prior day incomplete');
    }
    case 'swing-breakout-gold-1h-strategy':
    case 'gold-breakout-15m-strategy':
    case 'bitcoin-almanac':
      return none('Different instrument');
    case 'automatic-fibonacci-levels':
      return none('Needs visible chart range');
    case 'manual-wedge-setup':
    case 'trade-strategy-calculator':
    case 'adaptive-trend-pro':
    case 'trader-assistant-pro':
      return none('Manual / restricted');
    default:
      return none('No price adapter');
  }
}

// Preserve the two Liquidity Trail configurations separately. Never infer
// a trading assignment from a catalogue item or a different reader variant.
export function observedReaders(enabled: string[]) {
  return WILLY_CONTRACTS.flatMap((c) => {
    const ids = enabled.filter((id) => willyContract(id) === c);
    return ids.length ? ids : [c.scannerIds[0]];
  });
}
