/** GET /api/live/market: Delta India's rolling tape and order book for one market (decision 356). */
export interface LiveMarketView {
  symbol: string
  at: number
  venue: string
  /** Coins per contract; null for a market the bot does not know. */
  contractValue: number | null
  /** Whether the bot follows this market's tape. */
  tracked: boolean
  quote: { bid: number; ask: number; at: number | null } | null
  tape: {
    symbol: string
    lastPrice: number | null
    lastAt: number | null
    windows: Array<{
      seconds: number
      buy: number
      sell: number
      unknown: number
      buyValue: number
      sellValue: number
      buyTrades: number
      sellTrades: number
      high: number | null
      low: number | null
    }>
  }
  book: {
    source: string
    at: number
    bids: Array<{ price: number; size: number }>
    asks: Array<{ price: number; size: number }>
  } | null
}
