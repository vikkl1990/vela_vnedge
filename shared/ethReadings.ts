/** ETHUSD market readings computed by the engine from its own Delta India candles, book and funding state. */
export interface EthReadings {
  at: number;
  /** Close of the newest closed one-minute candle used; null when the series is not continuous. */
  closedAt: number | null;
  price: number | null;
  /** High to low over the last N closed minutes, as a percent of the latest close. */
  rangePct: {
    m5: number | null;
    m15: number | null;
    h1: number | null;
    h3: number | null;
  };
  /** Reported contracts over the last 15 closed minutes. */
  volume15m: number | null;
  /** That volume against the 15 minutes ending three hours earlier, as a percent change. */
  volumeGrowthPct: number | null;
  /** Average true range as a percent of price: 30 one-minute bars and 14 five-minute bars. */
  natrPct: { m1: number | null; m5: number | null };
  /** Distance from the latest close to the 24-hour high and low, and the 24-hour change, in percent. */
  day: { toHighPct: number; toLowPct: number; changePct: number } | null;
  funding: {
    ratePct: number;
    predictedRatePct: number | null;
    nextAt: number;
    at: number;
  } | null;
  /** Largest displayed level on each side of the book and its distance from the mid price. */
  book: {
    at: number;
    spreadBps: number;
    bid: { price: number; size: number; distancePct: number };
    ask: { price: number; size: number; distancePct: number };
  } | null;
}
