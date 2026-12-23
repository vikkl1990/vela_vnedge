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
