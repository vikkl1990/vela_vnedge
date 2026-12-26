/** One displayed order-book level, with its share of the largest level shown and the size resting at or better than it. */
export type LadderRow = { price: number; size: number; cumulative: number; share: number }
export type Ladder = {
  /** Asks listed highest first, so the best ask sits just above the spread. */
  asks: LadderRow[]
  /** Bids listed best first, just below the spread. */
  bids: LadderRow[]
  bid: number
  ask: number
  mid: number
  spreadBps: number
  /** Resting bid size minus ask size over their sum, across the rows shown: +1 all bids, -1 all asks. */
  imbalance: number
}
type Level = { price: number; size: number }

/**
 * A price-centred ladder from the displayed book. Null when either side is empty or the book is
 * crossed: a ladder drawn from a crossed book would show a spread that does not exist.
 */
export function buildLadder(
  book: { bids: Level[]; asks: Level[] } | null | undefined,
  depth = 12,
): Ladder | null {
  if (!book) return null
  const ok = (l: Level) => Number.isFinite(l.price) && l.price > 0 && Number.isFinite(l.size) && l.size > 0
  const bids = book.bids
    .filter(ok)
    .sort((a, b) => b.price - a.price)
    .slice(0, depth)
  const asks = book.asks
    .filter(ok)
    .sort((a, b) => a.price - b.price)
    .slice(0, depth)
  if (!bids.length || !asks.length || bids[0].price >= asks[0].price) return null
  const largest = Math.max(...bids.map((l) => l.size), ...asks.map((l) => l.size))
  const rows = (levels: Level[]) => {
    let cumulative = 0
    return levels.map((l) => ({ ...l, cumulative: (cumulative += l.size), share: l.size / largest }))
  }
  const b = rows(bids),
    a = rows(asks)
  const bidSize = b.at(-1)!.cumulative,
    askSize = a.at(-1)!.cumulative,
    mid = (bids[0].price + asks[0].price) / 2
  return {
    asks: a.reverse(),
    bids: b,
    bid: bids[0].price,
    ask: asks[0].price,
    mid,
    spreadBps: ((asks[0].price - bids[0].price) / mid) * 10_000,
    imbalance: (bidSize - askSize) / (bidSize + askSize),
  }
}

/** How far a price is from the mark, as a signed percent: negative below the mark. */
export const distancePct = (price: number | null | undefined, mark: number | null | undefined) =>
  price == null || !mark ? null : ((price - mark) / mark) * 100
