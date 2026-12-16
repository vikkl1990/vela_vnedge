/** UTC aggregation for Synapse's non-native four-times resolution.
 * Omit the partial leading bucket. The right edge has only observed bars,
 * as in a forming Delta higher-timeframe candle. Never invent a missing bar.
 */
type Bar = {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};
export function synapseFrames(rows: readonly Bar[], step: number) {
  if (![60000, 180000, 300000].includes(step))
    throw Error("Unsupported primary interval");
  const out: Bar[] = [];
  for (const [i, b] of rows.entries()) {
    if (
      !Number.isSafeInteger(b.time) ||
      b.time < 0 ||
      b.time % step !== 0 ||
      (i > 0 && b.time !== rows[i - 1].time + step) ||
      ![b.open, b.high, b.low, b.close, b.volume].every(Number.isFinite) ||
      b.low <= 0 ||
      b.volume < 0 ||
      b.high < Math.max(b.open, b.close) ||
      b.low > Math.min(b.open, b.close)
    )
      throw Error("Invalid Synapse primary history");
    if (b.time % (step * 4) === 0) {
      out.push({ ...b });
      continue;
    }
    const current = out.at(-1);
    if (!current) continue;
    current.high = Math.max(current.high, b.high);
    current.low = Math.min(current.low, b.low);
    current.close = b.close;
    current.volume += b.volume;
  }
  if (!out.length) throw Error("Missing Synapse frame");
  return out;
}
