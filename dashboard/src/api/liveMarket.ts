/** GET /api/live/market: Delta India's rolling tape and order book for one market (decision 356). */
export interface LiveMarketView {
  /** 24-hour turnover on Delta, USD (decision 362). */
  turnover24h?: number | null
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
    /** The last prints, newest first; `qty` in contracts. */
    recent: Array<{ at: number; price: number; qty: number; side: 'buy' | 'sell' | null }>
  }
  book: {
    source: string
    at: number
    bids: Array<{ price: number; size: number }>
    asks: Array<{ price: number; size: number }>
  } | null
}

/** GET /api/live/books: the order books of the bot's markets on Delta India (decision 358). */
export interface LiveBooksView {
  at: number
  venue: string
  markets: Array<{
    symbol: string
    contractValue: number | null
    /** 24-hour turnover on Delta, USD. */
    turnover24h: number | null
    book: {
      source: string
      at: number
      bids: Array<{ price: number; size: number }>
      asks: Array<{ price: number; size: number }>
    } | null
  }>
}
