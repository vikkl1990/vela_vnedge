import { useState } from 'react'
import { VelaChart } from './VelaChart'

/**
 * Decision 358: Bitcoin on 1m and 5m beside the coin being viewed. Most coins follow BTC's short moves, so a move on
 * the coin reads differently when BTC is making the same one. Shown only when the chart is on another market.
 */
export function BtcReference({ symbol }: { symbol: string }) {
  const [open, setOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem('vn.chart.btcReference') !== 'closed'
    } catch {
      return true
    }
  })
  if (symbol === 'BTCUSD') return null
  const toggle = () => {
    const next = !open
    setOpen(next)
    try {
      localStorage.setItem('vn.chart.btcReference', next ? 'open' : 'closed')
    } catch {
      /* a private window has no storage; the panel still toggles */
    }
  }
  return (
    <section id="chart-btc" className="panel chart-section btc-reference" aria-label="Bitcoin reference">
      <div className="row gap" style={{ flexWrap: 'wrap' }}>
        <h2 style={{ margin: 0 }}>BTC reference · 1m and 5m</h2>
        <button className="btn btn-xs" onClick={toggle} aria-expanded={open}>
          {open ? 'Hide' : 'Show'}
        </button>
        {open && <span className="small muted">Delta India BTCUSD, beside {symbol}</span>}
      </div>
      {open && (
        <div className="btc-grid">
          {(['1m', '5m'] as const).map((tf) => (
            <div key={tf}>
              <h3>BTCUSD · {tf}</h3>
              <VelaChart symbol="BTCUSD" tf={tf} height={300} />
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
