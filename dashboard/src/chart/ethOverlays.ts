import type { ChartScript } from './VelaChart'
import trend from './pine/ethTrend.pine?raw'
import atr from './pine/ethAtr.pine?raw'

export const ethOverlays: ChartScript[] = [
  { id: 'eth-context-ema', title: 'Scalp EMAs', source: trend, overlay: true },
  { id: 'eth-context-atr', title: 'ATR channel', source: atr, overlay: true },
]
