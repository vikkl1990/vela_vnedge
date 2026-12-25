import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import type { EthLifecycleRow } from '../../../shared/ethLifecycle'
import { api } from '../api/client'
import { EthSetupWatch } from './EthSetupWatch'
import { Time } from '../components/kit'
import { SignalTimelineButton } from '../components/SignalTimeline'
import { stratId } from '../lib/ethSetup'
import { triggerDetail } from '../lib/ethTrigger'
import { ethLink } from '../lib/ethWorkspace'
import { fmtPnlUsd, fmtRecordedPrice as px, fmtMoney } from '../lib/format'

function verb(r: EthLifecycleRow) {
  if (r.scannerId === stratId) {
    try {
      const m = JSON.parse(r.message)
      if (m.action === 'setup_end') return 'Setup'
      if (/^trigger_/.test(m.action)) return m.fallback ? 'Pattern after failed trap' : 'Pattern triggered'
      if (/^trap_/.test(m.action)) return 'Trap'
    } catch {
      /* Plain text or legacy schema */
    }
  }
  return r.kind === 'entry' ? 'Signal' : 'Alert'
}

function Decision({ row: r, tf }: { row: EthLifecycleRow; tf: string }) {
  const entry = r.fills.find((f) => f.reason === 'entry')
  const exits = r.fills.filter((f) => f.reason !== 'entry')
  const last = exits.at(-1)
  const detail = triggerDetail(r)
  return (
    <li>
      <div className="life-origin">
        <Link to={ethLink('chart', tf, r.scannerId)}>{r.scannerName}</Link>
        <span>
          <Time t={r.at} /> · {r.side ?? 'Context'}
          {r.positionId ? ' · #' + r.positionId : ''}
        </span>
      </div>
      <div className="life-track">
        {r.setup && (
          <span title={'Armed at ' + px(r.setup.trigger) + ' · invalidation ' + px(r.setup.stop)}>
            Armed <Time t={r.setup.at} />
          </span>
        )}
        <span>{verb(r)}</span>
        {entry && <span>Filled {px(entry.price)}</span>}
        {last && (
          <span>
            {exits.length > 1 ? exits.length + ' exits · last ' : ''}
            {last.reason} {px(last.price)}
          </span>
        )}
        <b className={'life-state ' + r.stage}>{r.stage === 'ended' ? detail : r.stage}</b>
        {r.net !== null && <strong className={r.net < 0 ? 'loss' : 'gain'}>{fmtPnlUsd(r.net)} net</strong>}
        {r.stage === 'closed' && r.net === null && <small>Net pending</small>}
        {r.stage === 'blocked' && <small>{detail || r.action}</small>}
        {r.stage === 'unconfirmed' && <small>{r.action} · awaiting matched records</small>}
        {r.fills.length > 0 && (
          <details>
            <summary>Fills &amp; fees ({r.fills.length})</summary>
            {r.fills.map((f) => (
              <div key={f.id}>
                <Time t={f.at} /> · #{f.id} · {f.reason} · {f.qty} @ {px(f.price)} ·{' '}
                {f.fee === null ? 'Fee pending' : '$' + fmtMoney(f.fee, 5) + ' fee'}
                {f.reason === 'entry' ? ' · ' + (f.receipt ?? 'No matched receipt') : ''}
              </div>
            ))}
          </details>
        )}
      </div>
      <SignalTimelineButton id={r.id} />
    </li>
  )
}

export function EthLifecycle({
  tf,
  scanner,
  full = false,
}: {
  tf: string
  scanner?: string
  full?: boolean
}) {
  const [expanded, set] = useState(full)
  const q = useQuery({
    queryKey: ['eth-paper', 'lifecycle', tf, scanner],
    queryFn: ({ signal }) => api.ethLifecycle(tf, scanner, signal),
    refetchInterval: 15000,
    retry: false,
  })
  const rows = q.isSuccess && q.data.tf === tf ? q.data.rows : undefined
  return (
    <section className="panel desk-life" aria-label="Signal lifecycle">
      <header className="station-row">
        <h2>
          {full ? 'Recent decisions' : 'Signal lifecycle'} <span>{tf} · 24h</span>
        </h2>
        <Link to={ethLink('decisions', tf, scanner)}>All decisions ↗</Link>
      </header>
      {!full && <EthSetupWatch tf={tf} scanner={scanner} compact />}
      {rows?.length ? (
        <>
          <ul>
            {rows.slice(0, expanded ? 40 : 4).map((r) => (
              <Decision key={r.id} row={r} tf={tf} />
            ))}
          </ul>
          {!full && rows.length > 4 && (
            <button type="button" className="btn btn-xs" onClick={() => set(!expanded)}>
              {expanded ? 'Show fewer' : 'Show ' + rows.length + ' recent decisions'}
            </button>
          )}
          {(full || expanded) && (q.data?.omitted || q.data?.more) ? (
            <p className="small muted">
              Latest {rows.length} of {rows.length + (q.data?.omitted ?? 0)}
              {q.data?.more ? '+' : ''} decisions in 24h.{' '}
              <Link to={ethLink('decisions', tf, scanner)}>See all ↗</Link>
            </p>
          ) : null}
        </>
      ) : (
        <div className="life-quiet">
          {q.isError
            ? 'Lifecycle unavailable'
            : q.isPending
              ? 'Loading recent decisions…'
              : 'No recorded decisions on this frame'}
        </div>
      )}
    </section>
  )
}
