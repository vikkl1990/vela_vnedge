import type { Desk } from '../../../shared/meme'
import { Link } from 'react-router-dom'
import '../styles/pages/memeQuant.css'
export function MemeQuant({ data, now }: { data: Desk; now: number }) {
  const q = data.quant
  if (!q || now - q.at > 8000 || q.account !== data.start || q.mode !== 'research')
    return <div className="mq">Meme quant research · Waiting for a fresh observation</div>
  const statuses = new Map(data.signals.map((s) => [s.id, s.status]))
  return (
    <details className="mq">
      <summary>
        <strong>Meme quant research</strong> · {q.connected ? 'Streaming' : 'Reconnecting'} · {q.markets}{' '}
        {q.markets === 1 ? 'market' : 'markets'} · {q.seen} signals · {q.complete} with flow data
      </summary>
      <p>
        Research only. Each row pairs the model reading with the Paper decision for the same signal. R
        measures the initial stop risk.
      </p>
      {q.rows.slice(0, 20).map((r) => (
        <div key={r.id}>
          <Link to={'/desks/meme?' + new URLSearchParams({ symbol: r.symbol, tf: r.tf })}>
            {r.symbol} · {r.tf} · {r.side}
            <small>
              {r.scanner} · {new Date(r.at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata' })} IST
            </small>
          </Link>
          <span>
            {r.reason}
            <small>
              {r.flow ? 'Flow observed' : 'Flow incomplete'} · Spread{' '}
              {r.spread == null ? '—' : r.spread.toFixed(2) + ' bp'}
            </small>
          </span>
          <span>
            Forecast {r.edge == null ? '—' : r.edge.toFixed(3) + 'R'}
            <small>Win estimate {r.probability == null ? '—' : (r.probability * 100).toFixed(1) + '%'}</small>
          </span>
          <span>
            {statuses.get(r.id) ?? 'Outside recent decisions'}
            <small>Paper decision</small>
          </span>
        </div>
      ))}
      {!q.rows.length && <p>Waiting for the next signal.</p>}
    </details>
  )
}

export function MemeForward({ data, now }: { data: Desk; now: number }) {
  const f = data.forward
  if (!f || f.mode !== 'observation' || f.account !== data.start || now - f.through >= 120000) return null
  const time = new Date(f.through).toLocaleString('en-GB', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })
  return (
    <details className="mq">
      <summary>
        <strong>Meme forward tests</strong> · Observation only · {f.scanned}/{f.expected} scans · Through{' '}
        {time} IST
      </summary>
      <p>
        Each rule uses its own simulated $1,000 balance. Estimates use delayed minute prices, slippage and
        fees. No orders or changes to the paper purse. Filtered rules require six active bars in the last
        twelve and estimated spread plus fees within one ATR.
      </p>
      {f.rows.map((r) => (
        <div key={r.name}>
          <span>
            <strong>{r.name}</strong>
            <small>
              {r.setups} setups · {r.pending} pending · {r.rejected} rejected
              {r.filtered > 0 && ' (' + r.filtered + ' by filter)'}
            </small>
          </span>
          <span>
            {r.open} open · {r.closed} closed
            <small>
              Win rate {r.closed ? ((100 * r.wins) / r.closed).toFixed(1) + '%' : '—'} · {r.incomplete}{' '}
              incomplete
            </small>
          </span>
          <span>
            Net {r.net.toLocaleString('en-US', { style: 'currency', currency: 'USD' })}
            <small>Profit factor {r.pf === null ? '—' : r.pf.toFixed(3)}</small>
          </span>
          <span>
            Daily Sharpe {r.sharpe === null ? '—' : r.sharpe.toFixed(3)}
            <small>{r.days} full days</small>
          </span>
        </div>
      ))}
      <p>
        Net and win rate use closed observations. Profit factor needs a loss. Daily Sharpe needs at least
        seven complete daily returns with variation. {f.missed} missed minutes.
      </p>
    </details>
  )
}
