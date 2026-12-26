import { TF_SECONDS, type EthScannerPaperConfig } from '../config.ts';
import type { Bar } from '../data/candleStore.ts';

type Close = Pick<Bar, 'time' | 'close'>;
const minute = 60_000;

// A candle is keyed by its open. Never substitute a nearby close for a missing
// observation or use a newer minute when a scanner delivery was delayed.
function closeAt(bars: readonly Close[], end: number): number | null {
  const open = end - minute;
  const index = bars.findLastIndex((b) => b.time === open);
  if (index < 0 || bars[index - 1]?.time === open) return null;
  const price = bars[index].close;
  return Number.isFinite(price) && price > 0 ? price : null;
}

/** A decision-time quote compared with two fixed closes relative to the signal bar. */
export function ethReversion(
  signal: { tf: string; barTime: number; at: number; side: 'long' | 'short' },
  quote: number | null,
  minutes: readonly Close[],
  mode: NonNullable<EthScannerPaperConfig['reversion30m4h']> = 'observe',
) {
  const step = TF_SECONDS[signal.tf] * 1000;
  const end = signal.barTime + step;
  const confirmed =
    Number.isSafeInteger(end) &&
    signal.barTime > 0 &&
    signal.barTime % step === 0 &&
    Number.isSafeInteger(signal.at) &&
    end <= signal.at;
  const close30m = confirmed ? closeAt(minutes, end - 30 * minute) : null;
  const close4h = confirmed ? closeAt(minutes, end - 240 * minute) : null;
  const price = quote !== null && Number.isFinite(quote) && quote > 0 ? quote : null;
  let verdict: 'unknown' | 'pass' | 'skip' = 'unknown';
  if (price !== null && close30m !== null && close4h !== null) {
    const qualifies =
      signal.side === 'long' ? price < Math.min(close30m, close4h) : price > Math.max(close30m, close4h);
    verdict = qualifies ? 'pass' : 'skip';
  }
  return { version: 1, mode, end: confirmed ? end : null, price, close30m, close4h, verdict };
}
