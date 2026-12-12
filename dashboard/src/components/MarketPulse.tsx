import { useMemo } from 'react'
import { Link } from 'react-router-dom'
import type { Position } from '../api/types/trading'
import { ageLabel, orderKey } from '../chart/densities'
import { useDensityFeed, type GradedDensity } from '../chart/densityFeed'
import { BandChip } from '../chart/DensitiesPanel'
import { Section } from './kit'
import { fmtCompactUsd, fmtNum } from '../lib/format'
import '../styles/market.css'

/**
 * The banded order-book densities around what the account holds (decision 362): for each open position the
 * nearest banded bid below price and ask above it, and a warning when one sits between price and the stop or
 * the first target, where it can stall the move or absorb the stop. With nothing open it lists the strongest
 * densities within 1% of price across the bot's markets.
 */
const BAND_RANK = { small: 1, medium: 2, large: 3 } as const

function nearest(rows: GradedDensity[], symbol: string, side: 'bid' | 'ask') {
  return rows
    .filter((d) => d.symbol === symbol && d.side === side && d.band)
    .sort((a, b) => Math.abs(a.distPct) - Math.abs(b.distPct))[0]
}

/** A banded density strictly between `from` and `to`, the largest band first. */
function between(rows: GradedDensity[], symbol: string, from: number, to: number) {
  const lo = Math.min(from, to)
  const hi = Math.max(from, to)
  return rows
    .filter((d) => d.symbol === symbol && d.band && d.price > lo && d.price < hi)
    .sort((a, b) => BAND_RANK[b.band!] - BAND_RANK[a.band!] || b.value - a.value)[0]
}

function Level({ d, now }: { d: GradedDensity | undefined; now: number }) {
  if (!d) return <span className="muted">none within 3%</span>
  const age = ageLabel(d.age, now)
  return (
    <span className="mp-level">
      <BandChip band={d.band} /> {fmtNum(d.price, d.price < 10 ? 4 : 2)} · {fmtCompactUsd(d.value)} ·{' '}
      {fmtNum(Math.abs(d.distPct), 2)}% · {d.venue === 'delta' ? 'Delta' : 'Binance'}
      {age && <span className="muted"> · {age}</span>}
    </span>
  )
}

export function MarketPulse({ positions }: { positions: Position[] | undefined }) {
  const feed = useDensityFeed(true)
  const { rows, now } = feed
  const open = useMemo(() => (positions ?? []).filter((p) => p.qtyOpen > 0), [positions])
  const loading = feed.delta.isLoading
  const failed = feed.delta.isError && !feed.delta.data

  let body
  if (failed) body = <div className="state muted">Order books are unavailable right now.</div>
  else if (loading) body = <div className="state muted">Reading order books…</div>
  else if (open.length) {
    body = (
      <ul className="mp-list">
        {open.map((p) => {
          const target = p.tp.find((t, i) => t != null && !p.tpHit[i]) ?? null
          const toStop = p.sl == null ? undefined : between(rows, p.symbol, p.markPrice, p.sl)
          const toTarget = target == null ? undefined : between(rows, p.symbol, p.markPrice, target)
          return (
            <li key={p.id} className="mp-row">
              <div className="mp-head">
                <Link to={`/chart?symbol=${encodeURIComponent(p.symbol)}#chart-live`}>{p.symbol}</Link>{' '}
                <span className={p.side === 'long' ? 'gain' : 'loss'}>{p.side}</span>{' '}
                <span className="muted">
                  {p.tf} · mark {fmtNum(p.markPrice, p.markPrice < 10 ? 4 : 2)}
                </span>
              </div>
              <div className="mp-sides">
                <span className="muted">Bid below</span>{' '}
                <Level d={nearest(rows, p.symbol, 'bid')} now={now} />
                <span className="muted">Ask above</span>{' '}
                <Level d={nearest(rows, p.symbol, 'ask')} now={now} />
              </div>
              {toTarget && (
                <div className="mp-warn">
                  Before the target: <Level d={toTarget} now={now} />
                </div>
              )}
              {toStop && (
                <div className="mp-note">
                  Between price and the stop: <Level d={toStop} now={now} />
                </div>
              )}
            </li>
          )
        })}
      </ul>
    )
  } else {
    const top = rows
      .filter((d) => d.band && Math.abs(d.distPct) <= 1)
      .sort((a, b) => BAND_RANK[b.band!] - BAND_RANK[a.band!] || b.value - a.value)
      .slice(0, 8)
    body = top.length ? (
      <ul className="mp-list">
        {top.map((d) => (
          <li key={orderKey(d)} className="mp-row mp-compact">
            <Link to={`/chart?symbol=${encodeURIComponent(d.symbol)}#chart-live`}>{d.symbol}</Link>{' '}
            <span className={d.side === 'bid' ? 'gain' : 'loss'}>{d.side}</span> <Level d={d} now={now} />
          </li>
        ))}
      </ul>
    ) : (
      <div className="state muted">No banded densities within 1% of price.</div>
    )
  }
  return (
    <Section
      variant="panel"
      title="Densities near the account"
      hint={
        open.length
          ? `${open.length} open position${open.length === 1 ? '' : 's'}`
          : 'nothing open · strongest within 1%'
      }
      actions={
        <Link to="/workspace" className="btn btn-xs">
          Terminal →
        </Link>
      }
    >
      {body}
    </Section>
  )
}
