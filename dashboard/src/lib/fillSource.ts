/** A recorded fill source as words. Models are named as models: none of them proves a queue position. */
export function entryModel(source: string | null) {
  switch (source) {
    case 'limit-candle-model':
    case 'candle-model':
      return 'Candle model · tick/queue unverified'
    case 'limit-tick-depth-model':
      return 'Tick/depth model · queue unverified'
    case 'limit-tape-model':
    case 'tape-limit-model':
      return 'Tape model · queue unverified'
    case 'depth':
      return 'Depth model'
    case 'quote':
      return 'Quote model'
    case 'slippage':
      return 'Slippage model'
    case 'exchange':
      return 'Exchange receipt'
    default:
      return source ? `Recorded source: ${source}` : 'Fill source unknown'
  }
}
