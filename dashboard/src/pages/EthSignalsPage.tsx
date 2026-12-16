import { useQuery } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router-dom'
import { willyContract } from '../../../shared/willyContracts'
import { api } from '../api/client'
import { useConfig } from '../api/queries'
import { useEthLiveBoard } from '../api/useEthLiveBoard'
import { Time } from '../components/kit'
import { stratId, currentSetup } from '../lib/ethSetup'
import { ethLink, focusId } from '../lib/ethWorkspace'
import { fmtMs } from '../lib/format'
import { tfMs } from '../lib/timeframes'
import { EthSetupWatch } from './EthSetupWatch'
import { EthLifecycle } from './EthLifecycle'

const states = new Map([
  [1, 'Flat'],
  [2, 'Entry pending'],
  [3, 'Long open'],
  [4, 'Short open'],
  [5, 'Unmatched · blocked'],
])

export function EthSignalStrip({ tf, view, scanner }: { tf: string; view: string; scanner?: string }) {
  const { current } = useEthLiveBoard(tf, ['overview', 'willy', 'lifecycle'].includes(view))
  const cell = current?.rows.find((r) => r.scannerId === stratId)
  const setup = current && currentSetup(cell, current.closeAt, tfMs(tf))
  const cfg = useConfig().data?.scanners?.[stratId]
  const mode = cfg?.inputs?.entryModeInput
  return (
    <div className="life-strip">
      {view === 'lifecycle' ? (
        <Link to={ethLink('overview', tf, scanner)}>← Paper desk</Link>
      ) : (
        <Link to={ethLink('lifecycle', tf, scanner)}>Signal lifecycle ↗</Link>
      )}
      {current && (
        <span>
          {tf} · {current.rows.filter((r) => r.source === 'live').length}/{current.rows.length} live scans
        </span>
      )}
      {mode && <span>STRAT · {mode}</span>}
      {setup && (
        <strong className={setup.long ? 'gain' : 'loss'}>{setup.long ? 'Long' : 'Short'} armed</strong>
      )}
      {current && (
        <span>
          Close <Time t={current.closeAt} />
        </span>
      )}
    </div>
  )
}

function FrameTiming({ tf, scanner }: { tf: string; scanner?: string }) {
  const timing = useQuery({
    queryKey: ['eth-paper', 'frame-timing'],
    queryFn: ({ signal }) => api.ethFrameTiming(signal),
    retry: false,
    refetchInterval: ({ state }) => {
      const data = state.data
      if (!data || state.error) return 10000
      // A single read for all five frames. Check for late receipts only near the close.
      const phase = data.at % 60000
      if (phase < 15000 && data.frames.some((f) => f.timed < f.assigned)) return 2000
      return Math.min(30000, 60500 - phase)
    },
  })
  const data = timing.isSuccess ? timing.data : undefined
  const overlap = data?.overlap
  return (
    <section className="panel life-sync" aria-label="Timeframe activity">
      <header className="station-row">
        <h2>
          Timeframe activity{' '}
          {data && (
            <span>
              as of <Time t={data.at} />
            </span>
          )}
        </h2>
        {overlap && overlap.peak > 1 && (
          <strong className="gain">
            {overlap.peak} frames ran in parallel at <Time t={overlap.closeAt} />
          </strong>
        )}
      </header>
      {data ? (
        <>
          <div className="life-frames">
            {data.frames.map((f) => (
              <Link
                key={f.tf}
                aria-current={tf === f.tf ? 'page' : undefined}
                to={ethLink('lifecycle', f.tf, scanner)}
              >
                <span>
                  <b>{f.tf}</b> <Time t={f.closeAt} />
                </span>
                <span>{f.assigned ? f.timed + '/' + f.assigned + ' timed' : 'Unassigned'}</span>
                <span>
                  First start <b>{f.firstStartMs === null ? '–' : '+' + fmtMs(f.firstStartMs)}</b>
                </span>
                <span>
                  Max queue <b>{fmtMs(f.maxQueueMs)}</b>
                </span>
              </Link>
            ))}
          </div>
          <div className="life-quiet">
            Each frame runs at its candle close. Counts include live scans with matched timings. Selecting a
            frame changes the view only.
          </div>
        </>
      ) : (
        <div className="life-quiet">{timing.isError ? 'Timing unavailable' : 'Loading scan timings…'}</div>
      )}
    </section>
  )
}

export function EthSignalsPage({ tf }: { tf: string }) {
  const [params] = useSearchParams()
  const scanner = focusId(params)
  const { current } = useEthLiveBoard(tf, true)
  const rows = current?.rows ?? []
  const strat = rows.find((c) => c.scannerId === stratId)
  const close = current?.closeAt
  const proof = useQuery({
    queryKey: ['eth-strat-sync', tf, close, strat?.completedAt],
    enabled: (!scanner || scanner === stratId) && strat?.source === 'live' && !!close,
    queryFn: () => api.chartReceipt(stratId, 'ETHUSD', tf),
    retry: false,
    staleTime: 15000,
    gcTime: 60000,
  })
  const receipt = proof.isSuccess ? proof.data : null
  const inputs =
    receipt &&
    receipt.tf === tf &&
    receipt.symbol === 'ETHUSD' &&
    receipt.scannerId === stratId &&
    close &&
    receipt.barTime === close - tfMs(tf) &&
    receipt.at >= close &&
    strat?.source === 'live' &&
    strat.completedAt &&
    receipt.at <= strat.completedAt
      ? receipt.inputs
      : undefined
  const state = states.get(Number(inputs?.vnPaperState))
  const reason =
    strat?.source !== 'live'
      ? 'Waiting for a live STRAT close'
      : inputs
        ? 'Waiting for the first synchronized scan'
        : 'Awaiting matching scan receipt'
  return (
    <>
      <EthSetupWatch tf={tf} scanner={scanner} />
      <FrameTiming tf={tf} scanner={scanner} />
      {(!scanner || scanner === stratId) && (
        <section className="panel life-sync" aria-label="STRAT Paper sync">
          <header className="station-row">
            <h2>
              STRAT Paper sync <span>{tf}</span>
            </h2>
            <Link to={ethLink('chart', tf, stratId)}>Open in Vela ↗</Link>
          </header>
          <div className="life-armed">
            <strong>{state ? 'At scan · ' + state : reason}</strong>
            {inputs?.entryModeInput === 'Both' && (
              <span>Both mode · Trap first, then pattern if the trap fails</span>
            )}
            {strat?.completedAt && <Time t={strat.completedAt} />}
          </div>
        </section>
      )}
      <section className="panel life-sync" aria-label="Willy scanner coverage">
        <header className="station-row">
          <h2>
            Willy scanners{' '}
            <span>
              {tf} · {current ? rows.length : '—'} assigned
            </span>
          </h2>
          <Link to={ethLink('willy', tf, scanner)}>Willy Algo ↗</Link>
        </header>
        <div className="life-select">
          <Link aria-current={!scanner ? 'true' : undefined} to={ethLink('lifecycle', tf)}>
            All scanners
          </Link>
          {rows.map((r) => (
            <Link
              key={r.scannerId}
              aria-current={scanner === r.scannerId ? 'true' : undefined}
              to={ethLink('lifecycle', tf, r.scannerId)}
            >
              <i className={r.source === 'live' ? 'gain' : 'muted'} aria-label={r.source ?? 'waiting'}>
                ●
              </i>{' '}
              {willyContract(r.scannerId)?.name ?? r.scannerId}
              {r.source !== 'live' && ' · ' + (r.source ?? 'waiting')}
            </Link>
          ))}
        </div>
        {scanner && current && !rows.some((r) => r.scannerId === scanner) && (
          <div className="life-quiet">
            {willyContract(scanner)?.name ?? scanner} has no assignment on {tf}. Only earlier records may
            appear.
          </div>
        )}
      </section>
      <EthLifecycle key={tf + '/' + (scanner ?? '')} tf={tf} scanner={scanner} full />
    </>
  )
}
