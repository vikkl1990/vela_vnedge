import type { Signal } from '../api/types'

export const reasons = new Map([
  ['trap_only', 'Trap Bar mode excludes pattern triggers'],
  ['disabled', 'Script entries disabled'],
  ['forming', 'Waiting for candle close'],
  ['paper_open', 'Paper position open on this frame'],
  ['paper_pending', 'Paper entry already pending on this frame'],
  ['paper_unknown', 'Paper position could not be matched safely'],
  ['active', 'STRAT already tracks a trade on this frame'],
  ['risk_history', 'Risk distance unavailable during warm-up'],
  ['trap_priority', 'A trap bar took priority'],
  ['risk_distance', 'Stop distance failed the script risk limit'],
  ['volume', 'Volume filter failed'],
  ['continuity', 'Higher timeframes disagree'],
  ['regime', 'Trend regime filter failed'],
])

// Use only facts recorded on the signal. Current input settings cannot
// explain a prior candle, and a trigger level is not an execution price.
export function triggerDetail(s: Pick<Signal, 'kind' | 'label' | 'action' | 'scannerId' | 'message'>) {
  const msg = s.message ?? ''
  if (s.kind !== 'info') {
    const at = s.action.indexOf(':')
    if (at >= 0) return s.action.slice(at + 1).trim()
    if (s.scannerId === 'adaptive-squeeze-momentum-pro' && msg.includes('ETH Paper momentum range'))
      return 'Paper stop · momentum range'
    if (s.scannerId === 'phantom-trend-cloud' && msg.includes('ETH Paper cloud edge'))
      return 'Paper stop · opposite cloud edge'
    return ''
  }
  if (msg.includes('invalid structural stop') && msg.startsWith('ETH Paper '))
    return 'Blocked · no valid structural stop'
  if (s.label?.startsWith('Author entry rejected:')) return s.label
  if (s.scannerId === 'strat-trap-vwap-engine-author-native') {
    try {
      const data = JSON.parse(msg)
      if (data?.ind === 'STRAT' && data.v === '1.9.0') {
        const pattern = typeof data.pattern === 'string' ? data.pattern.slice(0, 34) + ' · ' : ''
        if (data.action === 'setup_end')
          return ['expired', 'invalidated', 'replaced'].includes(data.ethReason)
            ? 'Setup ' + data.ethReason
            : 'Setup ended'
        if (/^watch_(bear|bull)$/.test(data.action)) return pattern + 'Setup still armed'
        if (/^setup_(bear|bull)$/.test(data.action)) return pattern + 'Setup armed · waiting for trigger'
        if (/^trigger_(bear|bull)$/.test(data.action) && data.entry === undefined) {
          const codes = typeof data.ethReason === 'string' ? data.ethReason.trim().split(/\s+/) : []
          const why =
            codes.length && codes.every((k: string) => reasons.has(k))
              ? codes.map((k: string) => reasons.get(k)).join(' · ')
              : 'Script sent a trigger without an entry plan'
          return pattern + (data.action === 'trigger_bull' ? 'Bull' : 'Bear') + ' trigger blocked · ' + why
        }
      }
    } catch {
      /* Legacy messages can be plain text. */
    }
  }
  return s.label?.replace(/^Author context: /, '') || 'Context only'
}
