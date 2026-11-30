/** A source clock never becomes fresh merely because a packet arrived now.
 * This is a data-integrity boundary, independent of admission/risk settings. */
export function priceTimeRefusal(timeMs: number, receivedAt: number, timeKnown = true): string | null {
  if (!timeKnown || !Number.isFinite(timeMs) || timeMs <= 0) return 'unknown source time';
  if (!Number.isFinite(receivedAt) || receivedAt <= 0) return 'invalid receipt time';
  if (timeMs > receivedAt + 2000) return 'future source time';
  if (receivedAt - timeMs > 10_000) return 'stale price arrival';
  return null;
}
