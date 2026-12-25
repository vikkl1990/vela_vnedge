import { useNow } from '../lib/useNow'
import { Link, useSearchParams } from 'react-router-dom'
import { willyContract } from '../../../shared/willyContracts'
import { useEthCandles } from '../api/useEthCandles'
import { useEthLiveBoard } from '../api/useEthLiveBoard'
import { inspectWindow } from '../chart/candleQuality'
import { Time } from '../components/kit'
import { ethLink, focusId } from '../lib/ethWorkspace'
import { fmtRecordedPrice } from '../lib/format'
import { tfMs } from '../lib/timeframes'

function PriceCheck({ tf, closeAt }: { tf: string; closeAt?: number }) {
  const query = useEthCandles(tf)
  const now = useNow(5000)
  const interval = tfMs(tf)
  const { last, issue } = inspectWindow(
    query.data ?? [],
    interval,
    closeAt ?? Math.floor(now / interval) * interval,
  )
  const status = query.isError ? 'Price feed unavailable' : !query.data ? 'Checking bars…' : issue
  return (
    <div className="eth-context-cell">
      <span>Delta India · {tf}</span>
      <strong className={status ? 'eth-warning' : ''}>
        {status || 'Last closed bar $' + fmtRecordedPrice(last?.close)}
      </strong>
      <small>
        {last ? (
          <>
            Closed <Time t={last.time + interval} mode="datetime" />
          </>
        ) : (
          'Awaiting closed bar'
        )}
      </small>
    </div>
  )
}

export function EthContext({ tf, view }: { tf: string; view: string }) {
  const [params, setParams] = useSearchParams()
  const id = focusId(params)
  const multi = params.get('add')?.includes(',')
  const { current, query } = useEthLiveBoard(tf, true)
  const rows = current?.rows ?? []
  const match = rows.find((r) => r.scannerId === id)
  const ids = rows.map((r) => r.scannerId)
  if (id && !match) ids.unshift(id)
  const name = (s: string) => willyContract(s)?.name ?? s
  const publication = id ? willyContract(id)?.publication : undefined
  const reader =
    !match && publication
      ? rows.find((r) => willyContract(r.scannerId)?.publication === publication)
      : undefined
  const outcome = match?.decisions[0]
  const fill = match?.lastFill
  const liveCount = rows.filter((r) => r.source === 'live').length
  const status = !current
    ? query.isError
      ? 'Board unavailable'
      : query.isLoading
        ? 'Connecting…'
        : 'Awaiting fresh run'
    : !id
      ? liveCount + ' / ' + rows.length + ' scanned at close'
      : !match
        ? reader
          ? 'Chart preview · Paper reads ' + name(reader.scannerId)
          : 'Not assigned on ' + tf
        : !match.source
          ? 'Waiting for scan'
          : match.source === 'live'
            ? 'Live close'
            : match.source
  const delay = match?.completedAt && current ? match.completedAt - current.closeAt : null
  const fillValid = !!fill
  return (
    <section className="eth-context panel" aria-label="ETH scanner context">
      <label className="eth-context-cell">
        <span>ETHUSD · Paper</span>
        <select
          className="select"
          aria-label="Focus scanner"
          value={id ?? ''}
          onChange={(e) => {
            const value = e.target.value
            const next = new URLSearchParams(params)
            for (const key of ['scanner', 'decisionScanner', 'add', 'family', 'page', 'cohort', 'q', 'show'])
              next.delete(key)
            if (value) {
              if (view === 'chart' && willyContract(value)) next.set('family', 'willy')
              next.set(view === 'chart' ? 'add' : 'scanner', value)
            }
            next.set('tf', tf)
            setParams(next)
          }}
        >
          <option value="">{multi ? 'Multiple overlays' : 'All scanners'}</option>
          {ids.map((s) => (
            <option key={s} value={s}>
              {name(s)}
              {ids.some((other) => other !== s && name(other) === name(s)) ? ' · ' + s : ''}
            </option>
          ))}
        </select>
      </label>
      <PriceCheck tf={tf} closeAt={current?.closeAt} />
      <div className="eth-context-cell">
        <span>Scanner · {tf}</span>
        <strong
          className={
            match?.source === 'live' || (!id && liveCount > 0 && liveCount === rows.length)
              ? 'eth-good'
              : 'eth-warning'
          }
        >
          {status}
        </strong>
        <small>
          {current ? (
            <>
              <Time t={current.closeAt} />
              {delay != null && delay >= 0 ? ' · +' + (delay / 1000).toFixed(2) + 's' : ''}
            </>
          ) : (
            'No current snapshot'
          )}
        </small>
      </div>
      <Link className="eth-context-cell" to={ethLink('decisions', tf, id)}>
        <span>Decisions ↗</span>
        <strong>
          {!current
            ? '—'
            : id
              ? outcome?.action || (match?.source === 'live' ? 'No signal' : '—')
              : rows.reduce((n, r) => n + r.decisions.length, 0) + ' this close'}
        </strong>
        <small>
          {outcome ? [outcome.side, outcome.kind].filter(Boolean).join(' ') : 'View decision log'}
        </small>
      </Link>
      <Link
        className="eth-context-cell"
        to={
          fillValid
            ? ethLink('journal', tf, id) + '&trade=' + fill.positionId + '&status=all'
            : ethLink('fills', tf, id) + (id ? '' : '&frames=selected')
        }
      >
        <span>{id ? 'Last fill · 24h' : 'Paper orders'} ↗</span>
        <strong>
          {fillValid
            ? fill.qty + ' @ ' + fmtRecordedPrice(fill.price)
            : !id
              ? 'View fills'
              : match
                ? 'No fill'
                : '—'}
        </strong>
        <small>
          {fillValid ? (
            <>
              {fill.reason} · <Time t={fill.at} mode="datetime" />
            </>
          ) : (
            'Execution & fees'
          )}
        </small>
      </Link>
    </section>
  )
}
