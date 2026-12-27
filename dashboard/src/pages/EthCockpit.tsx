import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { istDate } from '../../../shared/platformBook'
import { willyContract } from '../../../shared/willyContracts'
import { api } from '../api/client'
import {
  useClosePosition,
  useConfig,
  useEthAllocations,
  useHealth,
  usePositions,
  useRisk,
} from '../api/queries'
import type { Position } from '../api/types'
import { useCanTrade } from '../auth/AuthGate'
import { useChartTrade } from '../components/ChartTrade'
import DeskControl from '../components/DeskControl'
import { DrawdownLock } from '../components/DrawdownLock'
import { Loading, Pill, SidePill, Time } from '../components/kit'
import { frameEntryLine, frameEntryState } from '../lib/ethEntryState'
import { ethLink } from '../lib/ethWorkspace'
import { entryModel } from '../lib/fillSource'
import { fmtMoney, fmtPct, fmtPnlUsd, fmtRecordedPrice, isNum } from '../lib/format'
import { feedState, SHORTCUTS_KEY, shortcutsOn } from '../lib/connection'
import { buildLadder, distancePct } from '../lib/ladder'
import { rewardLabel } from '../lib/selectorNote'
import { contextNote, costly } from '../lib/signalContext'
import { ETH_SCALPING_FRAMES } from '../lib/timeframes'
import { useNow } from '../lib/useNow'
import { useLiveTick } from '../sse/prices'
import '../styles/pages/cockpit.css'

const Vela = lazy(() => import('./ChartPage').then((m) => ({ default: m.ChartPage })))
/** Ladder prices keep two decimals so the column does not shift between levels. */
const price2 = (v: number) =>
  v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const name = (id: string, fallback: string) => willyContract(id)?.name ?? fallback

/** The displayed order book as a price-centred ladder. Display only: the desk places no order from here. */
function Ladder() {
  const now = useNow(2000)
  const q = useQuery({
    queryKey: ['eth-paper', 'depth'],
    queryFn: api.ethDisplayDepth,
    refetchInterval: 2000,
    retry: false,
  })
  const book = q.data?.book
  const fresh = !!book && now - book.exchangeAt <= 15_000
  const ladder = fresh ? buildLadder(book) : null
  const row =
    (side: 'ask' | 'bid') => (r: { price: number; size: number; cumulative: number; share: number }) => (
      <li key={r.price} className={'ck-level ck-' + side}>
        <i style={{ width: `${Math.max(2, r.share * 100)}%` }} aria-hidden="true" />
        <span>{price2(r.price)}</span>
        <span>{r.size.toLocaleString('en-US')}</span>
      </li>
    )
  return (
    <section className="ck-panel ck-ladder" aria-label="Order book ladder">
      <header>
        <h2>Order book</h2>
        <small>
          {ladder ? 'Delta India · displayed size' : q.isError ? 'Unavailable' : 'Waiting for fresh depth'}
        </small>
      </header>
      {ladder ? (
        <>
          <ol aria-label="Asks">{ladder.asks.map(row('ask'))}</ol>
          <p className="ck-spread">
            <span>
              <b>{ladder.spreadBps.toFixed(2)} bps</b> spread
            </span>
            <span
              className={ladder.imbalance > 0 ? 'gain' : ladder.imbalance < 0 ? 'loss' : ''}
              title="Resting bid size minus ask size, over their sum, across the levels shown"
            >
              {ladder.imbalance > 0 ? '▲' : ladder.imbalance < 0 ? '▼' : '■'}{' '}
              {fmtPct(Math.abs(ladder.imbalance) * 100, 0)} {ladder.imbalance >= 0 ? 'bid' : 'ask'} heavy
            </span>
          </p>
          <ol aria-label="Bids">{ladder.bids.map(row('bid'))}</ol>
        </>
      ) : (
        <p className="ck-empty">No current book to show. A stale or crossed book is not drawn.</p>
      )}
    </section>
  )
}

/** The automated side of the desk: what may enter now, the guardrails, and the latest decisions. */
function BotDock({ tf, trade }: { tf: string; trade: ReactNode }) {
  const now = useNow(15_000)
  const config = useConfig().data
  const paper = config?.ethScannerPaper
  const entry = frameEntryState(useEthAllocations().data?.rows, tf)
  const risk = useRisk().data
  const free = risk?.ethPortfolio?.available
  const short = isNum(free) && isNum(paper?.minMarginUsd) && free + 1e-8 < paper.minMarginUsd
  const paused = !!risk?.halted
  const decisions = useQuery({
    queryKey: ['eth-paper', 'cockpit-decisions', tf, istDate(now)],
    queryFn: () => api.ethPaperDecisions({ date: istDate(now), tf, outcome: 'trades' }),
    refetchInterval: 10_000,
    retry: false,
  })
  const state =
    !risk || !entry
      ? 'Checking'
      : paused
        ? (risk.haltReason ?? 'Paused')
        : !entry.open
          ? 'No entries on this frame'
          : short
            ? 'Blocked by margin'
            : 'Scanners may enter'
  return (
    <section className="ck-panel ck-dock" aria-label="Automated desk">
      <header>
        <h2>Automated desk</h2>
        <Pill tone="accent">Paper</Pill>
      </header>
      <p
        className="ck-state"
        data-ok={state === 'Scanners may enter' ? 'yes' : state === 'Checking' ? 'wait' : 'no'}
      >
        <b>{state}</b>
        <span>{frameEntryLine(tf, entry, paper?.limitEntry)}</span>
      </p>
      <dl className="ck-facts">
        <div>
          <dt>Free margin</dt>
          <dd className={short ? 'loss' : ''}>
            {isNum(free) ? '$' + fmtMoney(free) : '–'}
            {isNum(paper?.minMarginUsd) && <small> · needs ${fmtMoney(paper.minMarginUsd)}</small>}
          </dd>
        </div>
        <div>
          <dt>Drawdown lock</dt>
          <dd>
            <DrawdownLock lock={risk?.drawdownLock} />
          </dd>
        </div>
      </dl>
      <div className="ck-controls">
        {risk && (
          <DeskControl
            desk="ETH"
            paused={paused}
            limited={!!(risk.day?.tripped || risk.week?.tripped || risk.drawdownLock?.locked)}
          />
        )}
        {trade}
      </div>
      <h3>Latest decisions · {tf}</h3>
      <ul className="ck-decisions">
        {(decisions.data?.rows ?? [])
          .filter((r) => r.kind === 'entry')
          .slice(0, 6)
          .map((r) => {
            const cut = r.action.indexOf(':')
            const outcome = cut < 0 ? r.action : r.action.slice(0, cut)
            return (
              <li key={r.id}>
                <span>
                  <Time t={r.at} /> <SidePill side={r.side} />
                </span>
                <b title={r.scannerName}>{name(r.scannerId, r.scannerName)}</b>
                <span
                  className={
                    'ck-outcome ck-' + (outcome === 'opened' || outcome === 'pending' ? 'taken' : 'refused')
                  }
                >
                  {outcome}
                  {r.kind === 'entry' && r.selector && <small> · {rewardLabel(r.selector)}</small>}
                </span>
                {cut >= 0 && <small className="ck-reason">{r.action.slice(cut + 1)}</small>}
                {contextNote(r.context, r.side) && (
                  <small className={'ck-reason' + (costly(r.context) ? ' loss' : '')}>
                    {contextNote(r.context, r.side)}
                  </small>
                )}
              </li>
            )
          })}
        {decisions.isSuccess && !decisions.data.rows.some((r) => r.kind === 'entry') && (
          <li className="ck-empty">No entry signal on {tf} today.</li>
        )}
        {decisions.isError && <li className="ck-empty">Decisions unavailable.</li>}
      </ul>
      <Link to={ethLink('decisions', tf)}>All decisions ↗</Link>
    </section>
  )
}

/** One open position: where it stands against its stop and liquidation, and a two-step exit. */
function PositionRow({ p, canTrade }: { p: Position; canTrade: boolean }) {
  const close = useClosePosition()
  const [armed, arm] = useState(false)
  useEffect(() => {
    if (!armed) return
    const t = setTimeout(() => arm(false), 4000)
    return () => clearTimeout(t)
  }, [armed])
  const toStop = distancePct(p.sl, p.markPrice)
  const toLiq = distancePct(p.liqPrice, p.markPrice)
  return (
    <tr>
      <td>{p.tf}</td>
      <td className="ck-name">
        <Link to={ethLink('overview', p.tf, p.scannerId)}>{name(p.scannerId, p.scannerName)}</Link>
      </td>
      <td>
        <SidePill side={p.side} />
      </td>
      <td className="num">{fmtRecordedPrice(p.entryPrice)}</td>
      <td className={'num ' + (p.unrealizedPnl > 0 ? 'gain' : p.unrealizedPnl < 0 ? 'loss' : '')}>
        {fmtPnlUsd(p.unrealizedPnl)}
      </td>
      <td className="num" title="Distance from the mark to the stop">
        {toStop == null ? '–' : fmtPct(Math.abs(toStop), 2)}
      </td>
      <td className="num" title="Distance from the mark to the modelled liquidation price">
        {toLiq == null ? '–' : fmtPct(Math.abs(toLiq), 1)}
      </td>
      <td className="num">{isNum(p.margin) ? '$' + fmtMoney(p.margin) : '–'}</td>
      <td>
        {canTrade && (
          <button
            type="button"
            className={'btn btn-sm' + (armed ? ' ck-armed' : '')}
            disabled={close.isPending}
            onClick={() => {
              if (!armed) return arm(true)
              arm(false)
              close.mutate(p.id)
            }}
          >
            {close.isPending ? 'Requested' : armed ? `Close ${p.side} ${p.qtyOpen} at market` : 'Exit'}
          </button>
        )}
        {close.isError && (
          <small role="alert" className="loss">
            {' '}
            Exit not confirmed: {close.error.message}
          </small>
        )}
      </td>
    </tr>
  )
}

function Telemetry({ tf }: { tf: string }) {
  const now = useNow(2000)
  const canTrade = useCanTrade()
  const positions = usePositions()
  const open = positions.data?.filter((p) => p.symbol === 'ETHUSD' && p.qtyOpen > 0)
  const fills = useQuery({
    queryKey: ['eth-paper', 'cockpit-fills', istDate(now)],
    queryFn: () => api.ethPaperFills({ date: istDate(now) }),
    refetchInterval: 15_000,
    retry: false,
  })
  const tick = useLiveTick('ETHUSD')
  const health = useHealth()
  const feed = feedState(health)
  const stale = positions.dataUpdatedAt > 0 && now - positions.dataUpdatedAt > 25_000
  return (
    <section className="ck-panel ck-telemetry" aria-label="Positions, fills and connection">
      <div className="ck-positions">
        <header>
          <h2>
            Open positions <b>{open?.length ?? '–'}</b>
          </h2>
          <small className={positions.isError || stale ? 'loss' : ''}>
            {positions.isError ? 'Unavailable' : stale ? 'Not updating' : 'All frames'}
          </small>
        </header>
        <div className="ck-scroll">
          <table>
            <caption className="sr-only">Open ETH Paper positions, the selected frame first</caption>
            <thead>
              <tr>
                {[
                  'Frame',
                  'Scanner',
                  'Side',
                  'Entry',
                  'Unrealized',
                  'To stop',
                  'To liquidation',
                  'Margin',
                  '',
                ].map((h) => (
                  <th key={h} scope="col">
                    {h || <span className="sr-only">Exit</span>}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {open
                ?.slice()
                .sort((a, b) => Number(b.tf === tf) - Number(a.tf === tf) || b.id - a.id)
                .map((p) => (
                  <PositionRow key={p.id} p={p} canTrade={canTrade} />
                ))}
              {open?.length === 0 && (
                <tr>
                  <td colSpan={9} className="ck-empty">
                    No open positions.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
      <div className="ck-fills">
        <header>
          <h2>Recent fills</h2>
          <Link to={ethLink('fills', tf)}>All fills ↗</Link>
        </header>
        <ul>
          {(fills.data?.rows ?? []).slice(0, 6).map((f) => (
            <li key={f.id}>
              <Time t={f.at} />
              <span>{f.tf}</span>
              <b className={f.side === 'buy' ? 'gain' : 'loss'}>{f.side.toUpperCase()}</b>
              <span className="num">{fmtRecordedPrice(f.price)}</span>
              <small>
                {f.reason} · {f.priceSource ? entryModel(f.priceSource) : 'Unrecorded'}
              </small>
            </li>
          ))}
          {fills.isSuccess && !fills.data.rows.length && <li className="ck-empty">No fills today.</li>}
          {fills.isError && <li className="ck-empty">Fills unavailable.</li>}
        </ul>
      </div>
      <dl className="ck-health" aria-label="Connection health">
        <div>
          <dt>Market feed</dt>
          <dd className={feed === 'connected' ? 'gain' : feed === 'disconnected' ? 'loss' : ''}>
            {feed === 'connected'
              ? '● Connected'
              : feed === 'disconnected'
                ? '▲ Disconnected'
                : feed === 'checking'
                  ? '○ Checking'
                  : '■ Unknown'}
          </dd>
        </div>
        <div>
          <dt>Last trade</dt>
          <dd className={tick.stale ? 'loss' : ''}>
            {tick.ageMs == null ? 'None yet' : `${(tick.ageMs / 1000).toFixed(1)} s ago`}
          </dd>
        </div>
        <div>
          <dt>Account read</dt>
          <dd className={stale ? 'loss' : ''}>
            {positions.dataUpdatedAt ? <Time t={positions.dataUpdatedAt} /> : '–'}
          </dd>
        </div>
      </dl>
    </section>
  )
}

const KEYS: [string, string][] = [
  ['1 – 7', 'Switch timeframe (1m to 4h)'],
  ['D', 'Go to the full desk'],
  ['J', 'Go to the trade journal'],
  ['?', 'Show or hide this list'],
  ['Esc', 'Hide this list'],
]

/**
 * One screen for watching and overriding the automated desk: chart, order-book ladder, the bot's
 * state and guardrails, and positions, fills and connection health along the bottom.
 */
export default function EthCockpit({ tf }: { tf: string }) {
  const [params, setParams] = useSearchParams()
  const [help, setHelp] = useState(false)
  const trade = useChartTrade(tf)
  const [keys, setKeys] = useState(() => shortcutsOn(window.localStorage))
  const go = useNavigate()
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null
      // Escape always closes the list, also from its own switch and with shortcuts off.
      if (e.key === 'Escape' && !el?.closest('dialog')) return setHelp(false)
      if (!keys) return
      // Never steal keys from a field, a select or a dialog, or from a shortcut with a modifier.
      if (
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        el?.closest('input, textarea, select, [contenteditable], dialog')
      )
        return
      const frame = ETH_SCALPING_FRAMES[Number(e.key) - 1]
      if (frame) {
        const next = new URLSearchParams(params)
        next.set('tf', frame)
        setParams(next)
      } else if (e.key === '?') setHelp((v) => !v)
      else if (e.key.toLowerCase() === 'd') go(ethLink('overview', tf))
      else if (e.key.toLowerCase() === 'j') go(ethLink('journal', tf))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [params, setParams, tf, go, keys])
  return (
    <div className="cockpit">
      <section className="ck-panel ck-chart desk-chart" aria-label="ETH price chart">
        <header>
          <h2>
            Vela <span>{tf}</span>
          </h2>
          <button type="button" className="btn btn-sm" aria-expanded={help} onClick={() => setHelp(!help)}>
            Keys ?
          </button>
          <Link to={ethLink('chart', tf)}>Full chart ↗</Link>
        </header>
        <Suspense fallback={<Loading kind="chart" height={345} label="Loading the Vela chart" />}>
          <Vela
            desk
            fixedSymbol="ETHUSD"
            key={tf}
            tradeLines={trade.lines}
            onTradeLineMove={trade.onMove}
            onPriceMenu={trade.onMenu}
          />
        </Suspense>
        {help && (
          <aside className="ck-keys" aria-label="Keyboard shortcuts">
            <h3>Keyboard</h3>
            <dl>
              {KEYS.map(([k, what]) => (
                <div key={k}>
                  <dt>
                    <kbd>{k}</kbd>
                  </dt>
                  <dd>{what}</dd>
                </div>
              ))}
            </dl>
            <label className="ck-keys-switch">
              <input
                type="checkbox"
                checked={keys}
                onChange={(e) => {
                  setKeys(e.target.checked)
                  window.localStorage.setItem(SHORTCUTS_KEY, e.target.checked ? 'on' : 'off')
                }}
              />{' '}
              Keyboard shortcuts on this page
            </label>
            <small>No key places, changes or closes an order.</small>
          </aside>
        )}
      </section>
      <Ladder />
      <BotDock tf={tf} trade={trade.panel} />
      <Telemetry tf={tf} />
    </div>
  )
}
