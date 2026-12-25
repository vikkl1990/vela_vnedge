import { ETH_SCALPING_FRAMES } from '../lib/timeframes'
import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { willyContract } from '../../../shared/willyContracts'
import type {
  WillyLevel,
  WillyCell,
  WillyResolution,
  WillyWatchSnapshot,
} from '../../../shared/ethSetupWatch'
import { Time } from '../components/kit'
import { ethLink } from '../lib/ethWorkspace'
import { fmtRecordedPrice as px } from '../lib/format'

const frames = ETH_SCALPING_FRAMES
function name(id: string) {
  const c = willyContract(id)
  return (c?.name ?? id) + (id.endsWith('-atr-maker') ? ' · maker' : '')
}
function latest(c: WillyCell) {
  return c.levels.filter((l) => l.cross).sort((a, b) => b.cross!.receivedAt - a.cross!.receivedAt)[0]
}
function Level({ level: l, price }: { level: WillyLevel; price?: number }) {
  return (
    <div className="willy-ref">
      <span>
        {l.source === 'plot' ? 'Pine plot' : 'Market reference'} · {l.label}
      </span>
      <b>{px(l.price)}</b>
      <span>
        From <Time t={l.from} />
      </span>
      {price !== undefined && <span>${Math.abs(l.price - price).toFixed(2)} away</span>}
      {l.before && <span>Beyond at publication</span>}
      {l.touch && (
        <span>
          Touch <Time t={l.touch.exchangeAt} />
        </span>
      )}
      {l.cross && (
        <span className={l.cross.up ? 'gain' : 'loss'}>
          Crossed {l.cross.up ? 'up' : 'down'} · {px(l.cross.price)} at <Time t={l.cross.exchangeAt} />
        </span>
      )}
      {l.returned && (
        <span>
          Returned <Time t={l.returned.exchangeAt} />
        </span>
      )}
    </div>
  )
}
function WatchCell({ cell: c, price, selected }: { cell: WillyCell; price?: number; selected: boolean }) {
  const crossed = latest(c)
  const nearest =
    price !== undefined
      ? [...c.levels].sort((a, b) => Math.abs(a.price - price) - Math.abs(b.price - price))[0]
      : undefined
  return (
    <div className={'watch-frame' + (selected ? ' selected' : '')}>
      <div className="watch-row">
        <Link to={ethLink('lifecycle', c.tf, c.scannerId)}>{c.tf} ↗</Link>
        <span>{c.assigned ? 'Paper reader' : 'Context only'}</span>
      </div>
      <b>
        {c.unavailable ??
          (price === undefined
            ? 'Waiting for live print'
            : crossed
              ? crossed.returned
                ? 'Crossed and returned'
                : crossed.cross?.up
                  ? 'Crossed up'
                  : 'Crossed down'
              : nearest?.touch
                ? 'Touched'
                : 'Watching')}
      </b>
      {crossed && (
        <div>
          {crossed.label} · {px(crossed.price)}
          <br />
          <Time t={crossed.cross!.exchangeAt} />
        </div>
      )}
      {nearest && !crossed && (
        <div>
          {nearest.label} · {px(nearest.price)}
          <br />${Math.abs(nearest.price - price!).toFixed(2)} away
        </div>
      )}
      <div>
        Close <Time t={c.closeAt} />
      </div>
      {c.book && <div className="watch-book">{c.book}</div>}
      {c.partial && <div>Partial tick coverage</div>}
      {c.levels.length > 0 && (
        <details className="watch-details">
          <summary>{c.levels.length} levels</summary>
          {c.levels.map((l) => (
            <Level key={l.label} level={l} price={price} />
          ))}
          {c.assigned && <Link to={ethLink('chart', c.tf, c.scannerId)}>View in Vela ↗</Link>}
        </details>
      )}
    </div>
  )
}
function Resolution({ r }: { r: WillyResolution }) {
  const cross = latest(r)
  const side = r.long ? 'Long' : 'Short'
  const status =
    r.status === 'unverified'
      ? 'No verified live close'
      : r.status === 'quiet'
        ? 'No entry at close'
        : r.fill
          ? side + ' filled ' + px(r.fill.price) + ' · #' + r.fill.positionId
          : side +
            ' · ' +
            (r.reason === 'opened' || r.reason === 'reversed'
              ? 'Awaiting fill evidence'
              : (r.reason ?? 'Entry reported'))
  return (
    <details className="willy-outcome">
      <summary>
        <span>
          <Time t={r.closeAt} /> · {r.tf} · {name(r.scannerId)}
        </span>
        <span>
          {cross
            ? cross.label + ' ' + px(cross.price) + ' ' + (cross.cross!.up ? '↑' : '↓')
            : 'No observed crossing'}
        </span>
        <b>{status}</b>
      </summary>
      {r.levels.map((l) => (
        <Level key={l.label} level={l} />
      ))}
      <div>
        Decision <Time t={r.endedAt} /> {r.decisionId ? ' · Signal #' + r.decisionId : ''}
        {r.fill && (
          <>
            {' '}
            · Order #{r.fill.orderId} · {r.fill.qty} contracts at <Time t={r.fill.at} />
          </>
        )}
        {r.partial && ' · Partial tick coverage'} ·{' '}
        <Link to={ethLink('chart', r.tf, r.scannerId)}>View in Vela ↗</Link>
      </div>
    </details>
  )
}
export function WillyTickMonitor({
  data,
  tf,
  scanner,
  now,
  price,
  compact = false,
}: {
  data: WillyWatchSnapshot
  tf: string
  scanner?: string
  now: number
  price?: number
  compact?: boolean
}) {
  const navigate = useNavigate()
  const [filter, setFilter] = useState('all')
  const [expanded, setExpanded] = useState(false)
  const [showAllCrosses, setShowAllCrosses] = useState(false)
  const cells = data.cells.filter((c) => c.closeAt > now)
  const ids = Array.from(new Set([...data.cells, ...data.recent].map((c) => c.scannerId))).sort((a, b) =>
    name(a).localeCompare(name(b)),
  )
  const selected = ids.includes(scanner ?? '')
    ? scanner
    : scanner && willyContract(scanner)
      ? ids.find((id) => willyContract(id) === willyContract(scanner))
      : undefined
  const current = cells.filter((c) => c.assigned)
  const active = cells.filter((c) => (!selected ? c.assigned : c.scannerId === selected))
  const crossed = active.filter((c) => latest(c))
  const newest = [...crossed].sort((a, b) => latest(b)!.cross!.receivedAt - latest(a)!.cross!.receivedAt)
  const history = data.recent.filter(
    (r) =>
      (!selected || r.scannerId === selected) &&
      (filter === 'all' ||
        (filter === 'fills' ? r.fill : filter === 'entry' ? r.status === 'entry' : latest(r))),
  )
  const show = expanded ? history : history.slice(0, 5)
  const focused = selected ? active.find((c) => c.tf === tf) : undefined
  if (compact)
    return (
      <div className="watch-compact">
        <Link to={ethLink('lifecycle', tf, scanner)}>
          Willy tick monitor · {selected ? name(selected) : crossed.length + ' crossed'} ↗
        </Link>
        {focused && <WatchCell cell={focused} price={price} selected />}
      </div>
    )
  return (
    <section className="panel life-sync" aria-label="Willy tick monitor">
      <header className="station-row">
        <h2>Willy · tick monitor</h2>
        <span>
          {price === undefined ? 'Waiting for fresh ETH print' : 'ETH ' + px(price)} ·{' '}
          {current.filter((c) => c.levels.length).length}/{current.length} Paper assignments with levels
        </span>
      </header>
      <div className="willy-toolbar">
        <label>
          Scanner{' '}
          <select
            aria-label="Monitor scanner"
            value={selected ?? ''}
            onChange={(e) => {
              setExpanded(false)
              navigate(ethLink('lifecycle', tf, e.target.value || undefined))
            }}
          >
            <option value="">All Paper readers</option>
            {ids.map((id) => (
              <option key={id} value={id}>
                {name(id)}
                {current.some((c) => c.scannerId === id) ? '' : ' · context'}
              </option>
            ))}
          </select>
        </label>
        <span>
          {crossed.length} crossed · {active.filter((c) => c.levels.length > 0).length} watching ·{' '}
          {new Set(ids.map((id) => willyContract(id)?.publication)).size} scripts
        </span>
      </div>
      {!selected ? (
        <div className="watch-grid">
          {frames.map((f) => {
            const group = current.filter((c) => c.tf === f)
            const hit = newest.find((c) => c.tf === f)
            const level = hit && latest(hit)
            return (
              <div key={f} className={'watch-frame' + (f === tf ? ' selected' : '')}>
                <div className="watch-row">
                  <Link to={ethLink('lifecycle', f)}>{f} ↗</Link>
                  <span>{group.length} assigned</span>
                </div>
                <b>
                  {group.length ? group.filter((c) => latest(c)).length + ' crossed' : 'Waiting for candle'}
                </b>
                {hit && level && (
                  <div>
                    {name(hit.scannerId)} · <Time t={level.cross!.exchangeAt} />
                  </div>
                )}
              </div>
            )
          })}
        </div>
      ) : (
        <div className="watch-grid">
          {frames.map((f) => {
            const cell = active.find((c) => c.tf === f)
            return cell ? (
              <WatchCell key={f} cell={cell} price={price} selected={tf === f} />
            ) : (
              <div key={f} className="watch-frame">
                {f} · Awaiting closed candle
              </div>
            )
          })}
        </div>
      )}
      {price !== undefined && !!newest.length && (
        <div className="willy-latest">
          {(showAllCrosses ? newest : newest.slice(0, 4)).map((c) => {
            const l = latest(c)!
            return (
              <Link key={c.scannerId + c.tf} to={ethLink('lifecycle', c.tf, c.scannerId)}>
                <strong>
                  {c.tf} · {name(c.scannerId)}
                </strong>{' '}
                {l.label} {l.cross!.up ? '↑' : '↓'} {px(l.price)} · <Time t={l.cross!.exchangeAt} />
                {l.returned ? ' · returned' : ''}
              </Link>
            )
          })}
          {newest.length > 4 && (
            <button className="btn btn-xs" type="button" onClick={() => setShowAllCrosses(!showAllCrosses)}>
              {showAllCrosses ? 'Latest four' : 'Show all ' + newest.length + ' crossed frames'}
            </button>
          )}
        </div>
      )}
      <div className="life-quiet">
        Market references use closed candles. Pine levels come from live scanner plots. A crossing can prompt
        a closer look. Only a separate entry decision can open a Paper trade.
      </div>
      <div className="watch-history">
        <div className="willy-toolbar">
          <b>Recent closes</b>
          <select
            aria-label="Filter Willy outcomes"
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value)
              setExpanded(false)
            }}
          >
            <option value="all">Crossings and entries</option>
            <option value="cross">Crossings</option>
            <option value="entry">Entry decisions</option>
            <option value="fills">Verified fills</option>
          </select>
        </div>
        {show.map((r) => (
          <Resolution key={[r.scannerId, r.tf, r.closeAt, r.decisionId].join('/')} r={r} />
        ))}
        {!show.length && <div>Waiting for a matching close or entry</div>}
        {history.length > 5 && (
          <button type="button" className="btn btn-xs" onClick={() => setExpanded(!expanded)}>
            {expanded ? 'Show latest five' : 'Show all ' + history.length}
          </button>
        )}
      </div>
    </section>
  )
}
