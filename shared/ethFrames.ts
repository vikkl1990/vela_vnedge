/**
 * The timeframes the ETH Paper desk scans and trades. One list for the engine, the API and the dashboard:
 * a frame is offered everywhere or nowhere. 1m to 30m are the scalping frames; 1h and 4h were added
 * (decision 367) because that is where most published scripts are designed to be read.
 */
export const ETH_FRAMES = ["1m", "3m", "5m", "15m", "30m", "1h", "4h"] as const;
export type EthFrame = (typeof ETH_FRAMES)[number];
/** Milliseconds in one candle of an ETH desk frame. Never parse the label: `parseInt('1h')` is one minute. */
export const ETH_FRAME_MS: Readonly<Record<string, number>> = Object.freeze({
  "1m": 60_000,
  "3m": 180_000,
  "5m": 300_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "1h": 3_600_000,
  "4h": 14_400_000,
});
/** `(1m|3m|…|4h)` for patterns that name a desk frame. */
export const ETH_FRAME_PATTERN = "(" + ETH_FRAMES.join("|") + ")";
