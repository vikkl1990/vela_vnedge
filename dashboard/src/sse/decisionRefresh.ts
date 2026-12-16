/** Decision changes can arrive after the scanner event: a resting fill, expiry or cancellation. */
export function decisionRefreshKeys(event: string, type?: string): string[][] {
  const financial = [
    ['eth-scalping', 'journal'],
    ['eth-paper', 'fills'],
    ['eth-paper', 'performance'],
  ]
  if (event === 'accounting') return [...financial, ['eth-paper', 'live'], ['eth-paper', 'lifecycle']]
  if (!['signal', 'order', 'pending', 'trade', 'position'].includes(event)) return []
  if (event === 'position' && type === 'updated') return []
  // Receipt refreshes follow order/position changes, not each scanner observation.
  const receipts = event === 'signal' ? [] : [['journal'], ['journal-detail'], ...financial]
  return [
    ...receipts,
    ['eth-scalping', 'signals'],
    ['eth-paper', 'live'],
    ['eth-paper', 'lifecycle'],
    ['eth-paper', 'decisions'],
    ['eth-paper', 'gates'],
    ['signals'],
    ['signal-activity'],
    ['decision-trace'],
    ['scanner-pipeline'],
    ['scanners'],
    ['incubator'],
    ['radar'],
    ['gates'],
  ]
}
