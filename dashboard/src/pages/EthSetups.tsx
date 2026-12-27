import { useQuery } from '@tanstack/react-query'
import { setupFinished, setupSummary, type LiveSetup } from '../../../shared/ethSetups'
import { api } from '../api/client'
import { Loading, SidePill, Time } from '../components/kit'
import { fmtRecordedPrice } from '../lib/format'
import { useNow } from '../lib/useNow'
import '../styles/pages/setups.css'

const STALE_MS = 15 * 60_000
const signed = (v: number, d = 2) => (v > 0 ? '+' : '') + v.toFixed(d)
const tone = (v: number | undefined) => (v === undefined || v === 0 ? '' : v > 0 ? 'gain' : 'loss')

function Levels({ s }: { s: LiveSetup }) {
  return (
    <>
      <td className="num">{fmtRecordedPrice(s.entry)}</td>
      <td className="num">{fmtRecordedPrice(s.stop)}</td>
      <td className="num">{fmtRecordedPrice(s.target)}</td>
      <td className="num">{s.riskBps.toFixed(0)} bps</td>
    </>
  )
}
const head = (
  <>
    <th>Model</th>
    <th>Side</th>
    <th className="num">Entry</th>
    <th className="num">Stop</th>
    <th className="num">Target</th>
    <th className="num">Risk</th>
  </>
)

/**
 * Live setups (decision 387): levels the setup models would rest an order at, recorded as they appear
 * and followed on public candles. Record-only: no order is placed from here or because of this.
 */
export default function EthSetups() {
  const now = useNow(30_000)
  const q = useQuery({
    queryKey: ['eth-paper', 'setups'],
    queryFn: api.ethSetups,
    refetchInterval: 30_000,
    retry: false,
  })
  const ledger = q.data
  const sum = ledger ? setupSummary(ledger) : null
  const waiting = ledger?.setups.filter((s) => s.status === 'waiting') ?? []
  const open = ledger?.setups.filter((s) => s.status === 'open') ?? []
  const ended = (ledger?.setups.filter((s) => setupFinished(s) || s.status === 'missed') ?? [])
    .slice(-30)
    .reverse()
  const stale = !!ledger?.updatedAt && now - ledger.updatedAt * 1000 > STALE_MS
  return (
    <section className="setups" aria-label="Live setups">
      <header>
        <h2>Setups</h2>
        <span className="su-tag">Record-only · no order is placed</span>
        {ledger?.goLive && (
          <small>
            Watching since <Time t={ledger.goLive * 1000} mode="datetime" />
            {ledger.updatedAt && (
              <>
                {' '}
                · checked <Time t={ledger.updatedAt * 1000} />
              </>
            )}
          </small>
        )}
      </header>
      {q.isLoading && <Loading kind="cards" rows={2} label="Loading setups" />}
      {q.isError && (
        <p role="alert" className="loss">
          Setups are unavailable: {(q.error as Error).message}
        </p>
      )}
      {ledger && !ledger.goLive && <p className="su-empty">The setup watcher has not run yet.</p>}
      {(stale || ledger?.priceError) && (
        <p role="alert" className="su-warn">
          {stale ? 'The watcher has not checked for over 15 minutes. ' : ''}
          {ledger?.priceError ? `Its last price refresh failed (${ledger.priceError}).` : ''}
        </p>
      )}
      {ledger?.goLive && sum && (
        <>
          <dl className="su-tiles" aria-label="Since go-live">
            <div>
              <dt>Seen</dt>
              <dd>{sum.seen}</dd>
            </div>
            <div>
              <dt>Waiting at a level</dt>
              <dd>{sum.waiting}</dd>
            </div>
            <div>
              <dt>In a trade</dt>
              <dd>{sum.open}</dd>
            </div>
            <div>
              <dt>Missed</dt>
              <dd>{sum.missed}</dd>
            </div>
            <div>
              <dt>Finished</dt>
              <dd>
                {sum.finished}
                <small>
                  {' '}
                  · {sum.won} won · {sum.lost} lost
                </small>
              </dd>
            </div>
            <div>
              <dt>Total result</dt>
              <dd className={tone(sum.totalR)}>{sum.finished ? `${signed(sum.totalR)} R` : '–'}</dd>
            </div>
            <div>
              <dt>Average after fees</dt>
              <dd className={tone(sum.netBps)}>{sum.finished ? `${signed(sum.netBps, 1)} bps` : '–'}</dd>
            </div>
          </dl>
          <section aria-label="Waiting at a level">
            <h3>Waiting at a level</h3>
            <table>
              <thead>
                <tr>
                  {head}
                  <th>Lapses</th>
                </tr>
              </thead>
              <tbody>
                {waiting.map((s) => (
                  <tr key={s.id}>
                    <td>{s.title}</td>
                    <td>
                      <SidePill side={s.side} />
                    </td>
                    <Levels s={s} />
                    <td>
                      <Time t={(s.at + s.expireMin * 60) * 1000} />
                    </td>
                  </tr>
                ))}
                {!waiting.length && (
                  <tr>
                    <td colSpan={7} className="su-empty">
                      No setup is waiting.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </section>
          <section aria-label="In a trade">
            <h3>In a trade</h3>
            <table>
              <thead>
                <tr>
                  {head}
                  <th>Filled</th>
                </tr>
              </thead>
              <tbody>
                {open.map((s) => (
                  <tr key={s.id}>
                    <td>{s.title}</td>
                    <td>
                      <SidePill side={s.side} />
                    </td>
                    <Levels s={s} />
                    <td>{s.entryT ? <Time t={s.entryT * 1000} mode="datetime" /> : '–'}</td>
                  </tr>
                ))}
                {!open.length && (
                  <tr>
                    <td colSpan={7} className="su-empty">
                      No setup is in a trade.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </section>
          <section aria-label="Ended">
            <h3>Ended · latest 30</h3>
            <table>
              <thead>
                <tr>
                  {head}
                  <th>Seen</th>
                  <th>Outcome</th>
                  <th className="num">Result</th>
                  <th className="num">After fees</th>
                </tr>
              </thead>
              <tbody>
                {ended.map((s) => (
                  <tr key={s.id}>
                    <td>{s.title}</td>
                    <td>
                      <SidePill side={s.side} />
                    </td>
                    <Levels s={s} />
                    <td>
                      <Time t={s.at * 1000} mode="datetime" />
                    </td>
                    <td>
                      {s.status === 'won'
                        ? 'Target'
                        : s.status === 'lost'
                          ? 'Stop'
                          : s.status === 'timed'
                            ? 'Time limit'
                            : `Missed: ${s.reason ?? 'no fill'}`}
                    </td>
                    <td className={'num ' + tone(s.r)}>{s.r === undefined ? '–' : `${signed(s.r)} R`}</td>
                    <td className={'num ' + tone(s.netBps)}>
                      {s.netBps === undefined ? '–' : `${signed(s.netBps, 1)} bps`}
                    </td>
                  </tr>
                ))}
                {!ended.length && (
                  <tr>
                    <td colSpan={10} className="su-empty">
                      Nothing has ended yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </section>
        </>
      )}
    </section>
  )
}
