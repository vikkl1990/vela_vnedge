import { useQuery } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import { api } from '../api/client'
import { useConfig } from '../api/queries'
import { Loading, Time } from '../components/kit'
import { funnelSteps, sniperNote, stoppedAt, takeRate } from '../lib/funnel'
import { fmtPct } from '../lib/format'
import { ETH_SCALPING_FRAMES } from '../lib/timeframes'
import '../styles/pages/funnel.css'

const WINDOWS = [6, 24, 72]
const n = (v: number) => v.toLocaleString('en-US')

/**
 * The signal funnel (decision 386): everything the scanners produced in the window, what was
 * eligible to trade, what stopped each signal, and what opened. A report; it decides nothing.
 */
export default function EthFunnel() {
  const [params, setParams] = useSearchParams()
  const asked = Number(params.get('hours'))
  const hours = WINDOWS.includes(asked) ? asked : 24
  const config = useConfig().data
  const q = useQuery({
    queryKey: ['eth-paper', 'funnel', hours],
    queryFn: () => api.ethFunnel(hours),
    refetchInterval: 30_000,
    retry: false,
  })
  const r = q.data
  return (
    <section className="funnel" aria-label="Signal funnel">
      <header>
        <h2>Signal funnel</h2>
        <div className="fn-windows" role="group" aria-label="Window">
          {WINDOWS.map((h) => (
            <button
              key={h}
              type="button"
              className={'btn btn-sm' + (h === hours ? ' on' : '')}
              aria-pressed={h === hours}
              onClick={() => {
                const next = new URLSearchParams(params)
                next.set('hours', String(h))
                setParams(next, { replace: true })
              }}
            >
              {h} h
            </button>
          ))}
        </div>
        {r && (
          <small>
            As of <Time t={r.at} /> · {n(r.scanners)} scanners
          </small>
        )}
      </header>
      {q.isLoading && <Loading kind="cards" rows={2} label="Loading the funnel" />}
      {q.isError && (
        <p role="alert" className="loss">
          The funnel is unavailable: {(q.error as Error).message}
        </p>
      )}
      {r && (
        <>
          <ol className="fn-steps" aria-label="Funnel steps">
            {funnelSteps(r).map((s) => (
              <li key={s.label}>
                <span>{s.label}</span>
                <b>{n(s.signals)}</b>
                <i aria-hidden="true" style={{ width: `${Math.max(0.5, s.share * 100)}%` }} />
                <small>{fmtPct(s.share * 100, s.share < 0.1 ? 1 : 0)} of collected</small>
              </li>
            ))}
          </ol>
          <p className="fn-line">
            The desk took <b>{takeRate(r)}</b> eligible signals.{' '}
            {sniperNote(config?.ethScannerPaper?.limitEntry, ETH_SCALPING_FRAMES)}
          </p>
          <div className="fn-grid">
            <section aria-label="Where eligible signals stopped">
              <h3>Where eligible signals stopped</h3>
              <table>
                <thead>
                  <tr>
                    <th>Stage</th>
                    <th className="num">Signals</th>
                    <th className="num">Of eligible</th>
                  </tr>
                </thead>
                <tbody>
                  {stoppedAt(r).map((s) => (
                    <tr key={s.stage}>
                      <td>{s.label}</td>
                      <td className="num">{n(s.signals)}</td>
                      <td className="num">{fmtPct(s.share * 100, 0)}</td>
                    </tr>
                  ))}
                  <tr className="fn-opened">
                    <td>Opened</td>
                    <td className="num">{n(r.stages.opened)}</td>
                    <td className="num">
                      {fmtPct(r.eligible ? (r.stages.opened / r.eligible) * 100 : 0, 0)}
                    </td>
                  </tr>
                </tbody>
              </table>
              <p className="fn-entries">
                Entries filled: <b>{n(r.entries.resting)}</b> resting at a limit ·{' '}
                <b>{n(r.entries.market)}</b> at market
                {r.entries.unknown > 0 && <> · {n(r.entries.unknown)} not yet recorded</>}
              </p>
            </section>
            <section aria-label="By timeframe">
              <h3>By timeframe</h3>
              <table>
                <thead>
                  <tr>
                    <th>Frame</th>
                    <th className="num">Collected</th>
                    <th className="num">Eligible</th>
                    <th className="num">Opened</th>
                  </tr>
                </thead>
                <tbody>
                  {r.frames.map((f) => (
                    <tr key={f.tf}>
                      <td>{f.tf}</td>
                      <td className="num">{n(f.collected)}</td>
                      <td className="num">{n(f.eligible)}</td>
                      <td className="num">{n(f.opened)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
            <section aria-label="Commonest reasons">
              <h3>Commonest reasons a signal was not taken</h3>
              <ul className="fn-reasons">
                {r.reasons.map((x) => (
                  <li key={x.reason}>
                    <b>{n(x.signals)}</b> {x.reason}
                  </li>
                ))}
                {!r.reasons.length && (
                  <li className="muted">No eligible signal was refused in this window.</li>
                )}
              </ul>
            </section>
          </div>
        </>
      )}
    </section>
  )
}
