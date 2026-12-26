import { triggerDetail } from '../lib/ethTrigger'
import { istDate } from '../../../shared/platformBook'
import { useQuery } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router-dom'
import { willyContract } from '../../../shared/willyContracts'
import { api } from '../api/client'
import { useEthJournal } from '../api/useEthJournal'
import { useSignals } from '../api/queries'
import { QueryState, Time, ToggleGroup, Pnl, SidePill } from '../components/kit'
import { SignalTimelineButton } from '../components/SignalTimeline'
import { ethLink } from '../lib/ethWorkspace'
import { fmtMoney, fmtRecordedPrice, isNum } from '../lib/format'
import { useNow } from '../lib/useNow'
import { EthPaperPositions } from './EthPaperPositions'

type Scope = { tf: string; scanner?: string }
function trade(tf: string, scanner: string, id: number) {
  return ethLink('journal', tf, scanner) + '&status=all&trade=' + id
}

function Open({ tf, scanner }: Scope) {
  const pending = useEthJournal(tf, 'pending', scanner)
  return (
    <>
      <div className="desk-pending">
        <QueryState {...pending} data={pending.data} onRetry={() => pending.refetch()}>
          {(data) =>
            data.rows.length ? (
              <>
                <strong>
                  {data.total} pending · {tf}
                </strong>
                {data.rows.map((r) => (
                  <Link key={r.id} to={trade(tf, r.scannerId, r.id)}>
                    {willyContract(r.scannerId)?.name ?? r.scannerName} · {r.side} ·{' '}
                    {r.pending?.price != null
                      ? 'Limit ' + fmtRecordedPrice(r.pending.price)
                      : 'Waiting for fill'}
                    {r.pending?.expiresAt != null && (
                      <>
                        {' '}
                        · Expires <Time t={r.pending.expiresAt} mode="datetime" />
                      </>
                    )}
                  </Link>
                ))}
              </>
            ) : (
              'No pending entries on ' + tf + '.'
            )
          }
        </QueryState>
      </div>
      <EthPaperPositions key={tf + '/' + scanner} tf={tf} scanner={scanner} />
    </>
  )
}

function Decisions({ tf, scanner }: Scope) {
  const signals = useSignals({ symbol: 'ETHUSD', tf, scanner, limit: 30 })
  const rows = signals.data?.filter(
    (s) => s.symbol === 'ETHUSD' && s.tf === tf && (!scanner || s.scannerId === scanner),
  )
  return (
    <QueryState
      {...signals}
      data={rows}
      empty={'No decisions on ' + tf + '.'}
      onRetry={() => signals.refetch()}
    >
      {(data) => (
        <ul>
          {data.map((s) => (
            <li key={s.id}>
              <Link title={s.scannerId} to={ethLink('overview', tf, s.scannerId) + '&activity=Decisions'}>
                {willyContract(s.scannerId)?.name ?? s.scannerName}
              </Link>
              <Time t={s.at} mode="datetime" />
              <span>
                {s.kind} <SidePill side={s.side} />
              </span>
              <span>Signal {fmtRecordedPrice(s.price)}</span>
              <span>
                {s.action?.split(':')[0] || '—'}
                {triggerDetail(s) && <small className="eth-reason">{triggerDetail(s)}</small>}
              </span>
              {s.positionId ? (
                <Link to={trade(tf, s.scannerId, s.positionId)}>Trade #{s.positionId}</Link>
              ) : (
                <SignalTimelineButton id={s.id} />
              )}
            </li>
          ))}
        </ul>
      )}
    </QueryState>
  )
}

function Fills({ tf, scanner }: Scope) {
  const date = istDate(useNow(60_000))
  const q = { date, scanner, tf }
  const fills = useQuery({
    queryKey: ['eth-paper', 'fills', q],
    queryFn: () => api.ethPaperFills(q),
    refetchInterval: 30_000,
  })
  const rows = fills.data?.rows.filter((r) => r.tf === tf && (!scanner || r.scannerId === scanner))
  return (
    <QueryState
      {...fills}
      data={rows}
      empty={'No confirmed fills today on ' + tf + ' (IST).'}
      onRetry={() => fills.refetch()}
    >
      {(data) => (
        <>
          <div className="desk-pending">
            {data.length === 1
              ? '1 confirmed fill'
              : 'Latest ' + Math.min(12, data.length) + ' confirmed fills'}{' '}
            · Today (IST)
          </div>
          <ul>
            {data.slice(0, 12).map((r) => (
              <li key={r.id}>
                <Link title={r.scannerId} to={ethLink('overview', tf, r.scannerId) + '&activity=Fills'}>
                  {willyContract(r.scannerId)?.name ?? r.scannerName}
                </Link>
                <Time t={r.at} mode="datetime" />
                <span>
                  {r.reason} · {r.side}
                </span>
                <span>
                  {fmtRecordedPrice(r.qty)} @ {fmtRecordedPrice(r.price)}
                </span>
                <span>
                  {r.accountingPending || !isNum(r.fee) ? 'Fee pending' : 'Fee $' + fmtMoney(r.fee, 4)}
                  {r.feeWaived === true && (
                    <small className="gain">
                      {' '}
                      · Scalper waiver{isNum(r.feeDiscount) ? ' $' + fmtMoney(r.feeDiscount, 4) : ''}
                    </small>
                  )}
                </span>
                <Link to={trade(tf, r.scannerId, r.positionId)}>Trade #{r.positionId}</Link>
              </li>
            ))}
          </ul>
        </>
      )}
    </QueryState>
  )
}

function Closed({ tf, scanner }: Scope) {
  const closed = useEthJournal(tf, 'closed', scanner)
  return (
    <QueryState
      {...closed}
      data={closed.data?.rows}
      empty={'No closed trades in the last 24h on ' + tf + '.'}
      onRetry={() => closed.refetch()}
    >
      {(rows) => (
        <ul>
          {rows.map((r) => (
            <li key={r.id}>
              <Link
                title={r.scannerId}
                to={ethLink('overview', tf, r.scannerId) + '&activity=' + encodeURIComponent(tabs[3])}
              >
                {willyContract(r.scannerId)?.name ?? r.scannerName}
              </Link>
              <Time t={r.exitAt} mode="datetime" />
              <span>
                {r.side} · {r.exitReason ?? '—'}
              </span>
              <span>
                {fmtRecordedPrice(r.entryPrice)} → {fmtRecordedPrice(r.exitPrice)}
              </span>
              <span>Net {r.accountingPending ? 'Pending' : <Pnl value={r.net} />}</span>
              <Link to={trade(tf, r.scannerId, r.id)}>Trade #{r.id}</Link>
            </li>
          ))}
          {(closed.data?.total ?? 0) > rows.length && (
            <li className="small muted">
              Latest {rows.length} of {closed.data!.total} closed in 24h. The journal has the rest.
            </li>
          )}
        </ul>
      )}
    </QueryState>
  )
}

const tabs = ['Positions', 'Decisions', 'Fills', 'Closed · 24h']
export function EthActivity({ tf, scanner }: Scope) {
  const [params, setParams] = useSearchParams()
  const tab = params.get('activity') ?? ''
  const view = tab === 'Fills' ? 'fills' : tab === 'Decisions' ? 'decisions' : 'journal'
  const Content = tab === 'Fills' ? Fills : tab === 'Decisions' ? Decisions : tab === tabs[3] ? Closed : Open
  return (
    <section className="desk-activity panel" aria-label="Paper activity">
      <header className="station-row">
        <ToggleGroup
          ariaLabel="Paper activity view"
          options={tabs}
          value={tabs.includes(tab) ? tab : tabs[0]}
          onChange={(value) => {
            const next = new URLSearchParams(params)
            if (value === tabs[0]) next.delete('activity')
            else next.set('activity', value)
            setParams(next)
          }}
        />
        <Link
          to={
            ethLink(view, tf, scanner) +
            (view === 'fills' && !scanner ? '&frames=selected' : tab === tabs[3] ? '&status=closed' : '')
          }
        >
          View {view} ↗
        </Link>
      </header>
      <Content tf={tf} scanner={scanner} />
    </section>
  )
}
