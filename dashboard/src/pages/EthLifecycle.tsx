import { useQuery } from '@tanstack/react-query'
import { memo, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import type { EthLifecycleRow } from '../../../shared/ethLifecycle'
import { api } from '../api/client'
import { useEthLiveBoard } from '../api/useEthLiveBoard'
import { Time } from '../components/kit'
import { SignalTimelineButton } from '../components/SignalTimeline'
import {
  currentSetup,
  setupProgress,
  stratId,
  updateSetup,
  type Setup,
  type SetupTick,
} from '../lib/ethSetup'
import { triggerDetail } from '../lib/ethTrigger'
import { ethLink } from '../lib/ethWorkspace'
import { fmtPnlUsd, fmtRecordedPrice as px, fmtMoney } from '../lib/format'
import { tfMs } from '../lib/timeframes'
import { useNow } from '../lib/useNow'
import { sseBus } from '../sse/bus'

const PriceWatch = memo(
  function PriceWatch({ setup, tf }: { setup: Setup; tf: string }) {
    const [tick, setTick] = useState<SetupTick>()
    const now = useNow(1000)
    useEffect(() => {
      // The high/low of the current forming bar preserves a wick across
      // navigation. Only an exchange-timestamped tick can mark the price fresh.
      let high = 0,
        low = Infinity,
        alive = true
      const observe = (t: number, h: number, l: number) => {
        if (t !== setup.closeAt || !Number.isFinite(h) || !Number.isFinite(l) || l <= 0 || h < l) return
        high = Math.max(high, h)
        low = Math.min(low, l)
      }
      void api
        .candles({ symbol: 'ETHUSD', tf, limit: 2 })
        .then((bars) => {
          const b = bars.at(-1)
          if (alive && b) observe(b.time, b.high, b.low)
        })
        .catch(() => {})
      const off = sseBus.on('candle', (c) => {
        if (c.symbol === 'ETHUSD' && c.tf === tf && !c.closed) observe(c.bar.time, c.bar.high, c.bar.low)
      })
      const stop = sseBus.on('tick', (t) => {
        if (t.symbol !== 'ETHUSD') return
        const h = Math.max(high, t.price),
          l = Math.min(low, t.price),
          at = Date.now()
        setTick((last) => updateSetup(setup, last, t.price, t.time, at, h, l))
      })
      return () => {
        alive = false
        off()
        stop()
      }
    }, [setup, tf])
    return <span className="life-watch">{setupProgress(setup, tick, Math.max(now, tick?.time ?? 0))}</span>
  },
  (a, b) =>
    a.tf === b.tf &&
    a.setup.id === b.setup.id &&
    a.setup.closeAt === b.setup.closeAt &&
    a.setup.trigger === b.setup.trigger &&
    a.setup.stop === b.setup.stop &&
    a.setup.long === b.setup.long &&
    a.setup.expires === b.setup.expires,
)

function Watch({ tf }: { tf: string }) {
  const { current } = useEthLiveBoard(tf, true)
  const cell = current?.rows.find((c) => c.scannerId === stratId)
  const setup = current && currentSetup(cell, current.closeAt, tfMs(tf))
  if (!setup)
    return (
      <div className="life-quiet">
        {cell?.source === 'live'
          ? 'No active STRAT setup on this close'
          : 'Waiting for a confirmed STRAT scan'}
      </div>
    )
  return (
    <div className="life-armed">
      <Link to={ethLink('chart', tf, stratId)}>STRAT · {setup.pattern} ↗</Link>
      <strong className={setup.long ? 'gain' : 'loss'}>{setup.long ? 'Long' : 'Short'} armed</strong>
      <span>
        Trigger {setup.long ? '>' : '<'} {px(setup.trigger)}
      </span>
      <span>
        Invalid if close {setup.long ? '<' : '>'} {px(setup.stop)}
      </span>
      <span>
        Expires <Time t={setup.expires} />
      </span>
      <PriceWatch key={setup.id} tf={tf} setup={setup} />
    </div>
  )
}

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
      {(!scanner || scanner === stratId) && <Watch tf={tf} />}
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
