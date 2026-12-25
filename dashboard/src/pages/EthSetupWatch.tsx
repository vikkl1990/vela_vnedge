import { tfMs } from '../lib/timeframes'
import { WillyTickMonitor } from './WillyTickMonitor'
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import type { EthWatch, EthWatchResult, EthWatchSnapshot } from '../../../shared/ethSetupWatch'
import { api } from '../api/client'
import { Time } from '../components/kit'
import { stratId } from '../lib/ethSetup'
import { reasons } from '../lib/ethTrigger'
import { ethLink } from '../lib/ethWorkspace'
import { fmtRecordedPrice as px, fmtMs } from '../lib/format'
import { useNow } from '../lib/useNow'

type Frame = EthWatchSnapshot['frames'][number]

function status(f: Frame, fresh: boolean, now: number) {
  const w = f.watch
  if (!w)
    return f.status === 'quiet'
      ? 'No setup'
      : f.status === 'unavailable'
        ? 'Reader inactive'
        : 'Awaiting scan'
  if (now >= w.nextClose || f.status === 'closing') return 'Awaiting close decision'
  if (!fresh || !w.last || now - w.last.receivedAt > 5000) return 'Waiting for fresh print'
  const p = w.last.price
  if (w.long ? p < w.stop : p > w.stop) return 'Beyond invalidation · awaiting close'
  if (w.first)
    return (w.long ? p > w.trigger : p < w.trigger) ? 'Crossed · awaiting close' : 'Crossed and returned'
  if (w.beforeArm && (w.long ? p > w.trigger : p < w.trigger)) return 'Already beyond at publication'
  if (p === w.trigger) return 'Touched · no break'
  const gap = Math.abs(p - w.trigger)
  return (gap <= Math.abs(w.trigger - w.stop) * 0.1 ? 'Near · ' : '') + '$' + gap.toFixed(2) + ' to trigger'
}

function Details({ w }: { w: EthWatch }) {
  const c = w.first
  return (
    <details className="watch-details">
      <summary>
        {w.pattern} · {w.tf} details
      </summary>
      <div>
        Watching since <Time t={w.armedAt} /> · expires <Time t={w.expires} />
      </div>
      {w.partial && <div>Partial tick coverage</div>}
      {w.beforeArm && (
        <div>
          Crossed before publication at <Time t={w.beforeArm.exchangeAt} /> · {px(w.beforeArm.price)}
        </div>
      )}
      {w.touched && (
        <div>
          Touch <Time t={w.touched.exchangeAt} />
        </div>
      )}
      {c && (
        <>
          <div>
            Exchange <Time t={c.exchangeAt} /> · received <Time t={c.receivedAt} /> · {px(c.price)}
          </div>
          <div>
            {fmtMs(c.closeAt - c.receivedAt)} before close · extreme {px(w.extreme)}
          </div>
          <div>
            Higher setups at cross · aligned {c.aligned.join(', ') || 'none'} · opposing{' '}
            {c.opposing.join(', ') || 'none'}
          </div>
          {w.returned && (
            <div>
              Returned <Time t={w.returned.exchangeAt} /> · {px(w.returned.price)}
            </div>
          )}
        </>
      )}
      <Link to={ethLink('chart', w.tf, stratId)}>View in Vela ↗</Link>
    </details>
  )
}

function Outcome({ r }: { r: EthWatchResult }) {
  if (r.outcome !== 'confirmed') return <b>{r.outcome === 'unconfirmed' ? 'No matching close' : r.outcome}</b>
  if (r.fill)
    return (
      <b>
        Confirmed · Filled {px(r.fill.price)} · #{r.fill.positionId}
      </b>
    )
  const reason = r.reason ?? ''
  const blocked = /^(rejected|ignored|gated|blocked)/.test(reason) || reasons.has(reason.split(' ')[0])
  const label = reason
    .split(' ')
    .map((s) => reasons.get(s) ?? s)
    .join(' ')
  return (
    <b>
      Confirmed · {blocked ? 'Blocked · ' : ''}
      {reason === 'opened' || reason === 'reversed' ? 'Awaiting fill evidence' : label || 'No fill recorded'}
    </b>
  )
}

function Crossing({ data, now }: { data: EthWatchSnapshot; now: number }) {
  // One announcement for the same print and level. The underlying watches stay independent.
  const watches = data.frames.flatMap((f) => (f.watch ? [f.watch] : [])).concat(data.results)
  const latest = watches
    .filter((w) => w.first && now - w.first.receivedAt < 15000 && now >= w.first.receivedAt)
    .sort((a, b) => b.first!.receivedAt - a.first!.receivedAt)[0]
  if (!latest) return null
  const group = watches.filter(
    (w) =>
      w.first?.exchangeAt === latest.first!.exchangeAt &&
      w.trigger === latest.trigger &&
      w.long === latest.long,
  )
  return (
    <div className="watch-flash" role="status">
      {group.map((w) => w.tf).join(' + ')} · {latest.long ? 'Long' : 'Short'} crossed {px(latest.trigger)} at{' '}
      <Time t={latest.first!.exchangeAt} />
    </div>
  )
}

export function EthSetupWatch({
  tf,
  compact = false,
  scanner,
}: {
  tf: string
  compact?: boolean
  scanner?: string
}) {
  const [expanded, setExpanded] = useState(false)
  const now = useNow(1000)
  const q = useQuery({
    queryKey: ['eth-paper', 'setup-watch'],
    queryFn: ({ signal }) => api.ethSetupWatch(signal),
    refetchInterval: 1200,
    staleTime: 800,
    retry: false,
  })
  const data = q.isSuccess && Math.abs(now - q.data.at) < 6000 ? q.data : undefined
  const tick = data?.tick
  const fresh = !!(
    data?.connected &&
    tick &&
    Math.abs(now - tick.exchangeAt) <= 5000 &&
    Math.abs(now - tick.receivedAt) <= 5000
  )
  const focus = data?.frames.find((f) => f.tf === tf)?.watch
  if (!data)
    return (
      <div className="life-quiet">
        {q.isPending
          ? 'Connecting to ETH setup monitor…'
          : 'ETH setup monitor unavailable · awaiting fresh data'}
      </div>
    )
  const frames = data.frames.filter((f) => !compact || f.tf === tf)
  const body = (
    <>
      {fresh && <Crossing data={data} now={now} />}
      <div className={'watch-grid' + (compact ? ' compact' : '')}>
        {frames.map((f) => {
          const w = f.watch
          const higher = tfMs(f.tf) > tfMs(tf)
          const alignment =
            higher && w && focus && focus.nextClose > now && w.nextClose > now
              ? w.long === focus.long
                ? 'Aligned'
                : 'Opposing'
              : null
          return (
            <div key={f.tf} className={'watch-frame' + (tf === f.tf ? ' selected' : '')}>
              <div className="watch-row">
                <Link to={ethLink('lifecycle', f.tf, stratId)}>{f.tf} ↗</Link>
                {w && (
                  <strong className={w.long ? 'gain' : 'loss'}>
                    {w.long ? 'Long' : 'Short'} {now < w.nextClose ? 'armed' : 'closing'}
                  </strong>
                )}
              </div>
              <b>{status(f, fresh, now)}</b>
              {w && (
                <>
                  <div>
                    Trigger {w.long ? '>' : '<'} {px(w.trigger)}
                  </div>
                  <div>
                    Invalid if close {w.long ? '<' : '>'} {px(w.stop)}
                  </div>
                  <div>
                    Close <Time t={w.nextClose} />
                  </div>
                  {w.first && (
                    <div>
                      First cross <Time t={w.first.exchangeAt} />
                    </div>
                  )}
                  {w.beforeArm && !w.first && <div>Pre-publication cross</div>}
                  {alignment && (
                    <div>
                      {alignment} vs {tf}
                    </div>
                  )}
                </>
              )}
              {f.book && <div className="watch-book">{f.book}</div>}
              {w && <Details w={w} />}
            </div>
          )
        })}
      </div>
    </>
  )
  const board = data.willy && (
    <WillyTickMonitor
      data={data.willy}
      tf={tf}
      scanner={scanner}
      now={now}
      price={fresh ? tick?.price : undefined}
      compact={compact}
    />
  )
  if (compact && scanner && scanner !== stratId)
    return board ?? <div className="life-quiet">Awaiting Willy tick data</div>
  if (compact)
    return (
      <div className="watch-compact">
        {board}
        <Link to={ethLink('lifecycle', tf)}>STRAT · all timeframe watches ↗</Link>
        {body}
      </div>
    )
  return (
    <>
      {board ?? <div className="life-quiet">Waiting for Willy monitor data</div>}
      {(!scanner || scanner === stratId) && (
        <section className="panel life-sync" aria-label="ETH tick monitor">
          <header className="station-row">
            <h2>STRAT · tick monitor</h2>
            <span>
              {fresh && tick ? (
                <>
                  ETH {px(tick.price)} · last print <Time t={tick.exchangeAt} />
                </>
              ) : data.connected ? (
                'Waiting for fresh trade'
              ) : (
                'Feed disconnected'
              )}
            </span>
          </header>
          {body}
          <div className="life-quiet">
            Crossings are provisional until the scanner decides at close. Each STRAT setup uses the script’s
            published trigger and invalidation. Near means within 10% of the trigger-to-stop distance.
          </div>
          <details className="watch-history" open>
            <summary>Recent setup outcomes · {data.results.length}</summary>
            {data.results.slice(0, expanded ? 16 : 5).map((r) => (
              <div className="watch-result" key={r.tf + '-' + r.signalId}>
                <span>
                  <Time t={r.endedAt} /> · {r.tf} · {r.long ? 'Long' : 'Short'} {px(r.trigger)}
                </span>
                <span>
                  {r.first ? (
                    <>
                      Crossed <Time t={r.first.exchangeAt} />
                    </>
                  ) : r.beforeArm ? (
                    'Before publication'
                  ) : (
                    'No observed cross'
                  )}
                </span>
                <Outcome r={r} />
                <Details w={r} />
              </div>
            ))}
            {data.results.length > 5 && (
              <button className="btn btn-xs" type="button" onClick={() => setExpanded(!expanded)}>
                {expanded ? 'Show latest five' : 'Show all ' + data.results.length + ' outcomes'}
              </button>
            )}
            <div className="muted">
              Monitoring since <Time t={data.startedAt} />. Full decisions and fees appear below.
            </div>
          </details>
        </section>
      )}
    </>
  )
}
