/**
 * How many bars a chart loads. Vela's own default is 500 while the bot scans `historyBars` of them (1,000 by default),
 * and indicators that depend on where their history starts then draw different signals from the ones the bot saw
 * (measured: 21 of 276 script-by-market runs differed between 500 and 1,000 bars on identical candles).
 */
export const DEFAULT_CHART_BARS = 1000

/** The bot's configured `historyBars` when it is within the server's own bounds (200..4000), else the default. */
export function chartHistoryBars(configured: unknown): number {
  return typeof configured === 'number' && configured >= 200 && configured <= 4000
    ? Math.floor(configured)
    : DEFAULT_CHART_BARS
}
