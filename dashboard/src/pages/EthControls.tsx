import { lazy, Suspense, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router-dom'
import { api } from '../api/client'
import { useRisk } from '../api/queries'
import { Loading, Section, Time } from '../components/kit'
import { useNow } from '../lib/useNow'
import { ethLink, focusId } from '../lib/ethWorkspace'
import { willyContract } from '../../../shared/willyContracts'
import { fmtMoney, fmtPct, fmtPnlUsd } from '../lib/format'
import { belowHigh, lossUse } from '../lib/deskRibbon'
import '../styles/pages/ethControls.css'

const Logs = lazy(() => import('./Logs').then((m) => ({ default: m.Logs })))
function useDelivery(refresh = false) {
  // The ribbon owns one heartbeat poll. Diagnostics observes that same cache.
  const ops = useQuery({
    queryKey: ['ops'],
    queryFn: api.ops,
    refetchInterval: refresh
      ? (q) => {
          const a = q.state.data?.alerts
          if (q.state.status === 'error') return 10000
          return a?.configured || a?.relay?.state === 'ready' ? 10000 : 3000
        }
      : false,
    refetchOnWindowFocus: 'always',
    retry: 1,
  })
  const alerts = ops.isSuccess ? ops.data.alerts : undefined
  const relay = alerts?.relay
  const last = alerts?.configured ? alerts.lastSent : relay?.lastSent
  const state = !alerts
    ? 'Unknown'
    : alerts.configured
      ? 'Configured'
      : relay?.state === 'ready'
        ? 'Relay ready'
        : relay?.state === 'failed'
          ? 'Failed'
          : 'Offline'
  return { alerts, last, state: last?.delivered === false ? 'Failed' : state }
}

export function EthRiskRibbon({ tf }: { tf: string }) {
  const risk = useRisk()
  const data = risk.isSuccess ? risk.data : undefined
  const portfolio = data?.ethPortfolio
  const { state } = useDelivery(true)
  const [params] = useSearchParams()
  const now = useNow(5000)
  // One account snapshot feeds every figure here. Say when it was read, and say so when it is old.
  const old = risk.isError || (!!risk.dataUpdatedAt && now - risk.dataUpdatedAt > 30_000)
  const fromHigh = belowHigh(data?.equity, data?.peakEquity)
  const day = lossUse(data?.day)
  const week = lossUse(data?.week)
  return (
    <Link
      className="eth-ribbon"
      to={ethLink('operations', tf, focusId(params)) + '&tool=diagnostics'}
      aria-label="Account risk and readiness"
    >
      <span title={data ? `Equity with open positions: $${fmtMoney(data.equity)}` : undefined}>
        Wallet <b>{portfolio ? '$' + fmtMoney(portfolio.wallet) : '—'}</b>
      </span>
      <span>
        {portfolio?.independentSides ? (
          <>
            Long / short notional{' '}
            <b>
              ${portfolio.long.toFixed(2)} / ${portfolio.short.toFixed(2)}
            </b>
          </>
        ) : (
          <>
            ETH exposure <b>{portfolio ? '$' + portfolio.gross.toFixed(2) : '—'}</b>
          </>
        )}
      </span>
      <span>
        Margin · all frames <b>{portfolio ? '$' + portfolio.openMargin.toFixed(2) : '—'}</b>
      </span>
      {data?.drawdownLock ? (
        // The figure that can stop the desk: how far equity is below the lock's high, against its limit.
        <span title="Equity below the high since the drawdown lock was armed or last unlocked. Entries lock at the limit.">
          Drawdown lock{' '}
          <b
            className={
              data.drawdownLock.locked ||
              data.drawdownLock.drawdownPct >= (2 * data.drawdownLock.limitPct) / 3
                ? 'loss'
                : ''
            }
          >
            {data.drawdownLock.locked
              ? 'Locked'
              : `${fmtPct(data.drawdownLock.drawdownPct)} of ${fmtPct(data.drawdownLock.limitPct, 0)}`}
          </b>
        </span>
      ) : (
        <span title="Loss from the highest account value reached, not from the starting capital">
          Drawdown from peak{' '}
          <b className={data?.drawdownPct ? 'loss' : ''}>{data ? fmtPct(data.drawdownPct) : '—'}</b>
        </span>
      )}
      {data?.drawdownLock && fromHigh !== null && (
        // The lock's high restarts when it is armed or unlocked. This one never does.
        <span title={`Equity against the highest account value ever reached, $${fmtMoney(data.peakEquity)}`}>
          Below all-time high <b className={fromHigh > 0 ? 'loss' : ''}>{fmtPct(fromHigh)}</b>
        </span>
      )}
      {(day || week) && (
        <span title="Loss since the start of the UTC day and week, against the limit that pauses entries">
          Loss limits · day <b className={day?.warn ? 'loss' : ''}>{day?.text ?? '—'}</b> · week{' '}
          <b className={week?.warn ? 'loss' : ''}>{week?.text ?? '—'}</b>
        </span>
      )}
      <span>
        Alerts <b className={['Failed', 'Offline'].includes(state) ? 'loss' : ''}>{state}</b>
      </span>
      <span className={old ? 'loss' : ''} role={old ? 'status' : undefined}>
        {risk.dataUpdatedAt ? (
          <>
            Account as of <Time t={risk.dataUpdatedAt} />
            {old && ' · not updating'}
          </>
        ) : risk.isError ? (
          'Account unavailable'
        ) : (
          'Reading account…'
        )}
      </span>
      <span>
        Real trading <b>Locked ↗</b>
      </span>
    </Link>
  )
}
function Diagnostics() {
  const { alerts, last, state } = useDelivery()
  const checks = useQuery({
    queryKey: ['eth-paper', 'launch-checks'],
    queryFn: async () => {
      const v = (await api.learning()).golive
      if (!v?.checks?.length) throw Error('No checks returned')
      return v
    },
    staleTime: 60000,
    retry: false,
    refetchOnWindowFocus: false,
  })
  return (
    <Section variant="panel" title="Live engine diagnostics" hint="ETH Paper · production locked">
      <div className="eth-audit">
        <div>
          <b>Telegram · {state}</b>
          <span>
            {last?.at ? (
              <>
                {last.delivered ? 'Last delivery' : 'Last attempt'} <Time t={last.at} mode="datetime" />
              </>
            ) : (
              'No delivery confirmed'
            )}
          </span>
        </div>
        <div>
          <b>Active engine alerts</b>
          <span>{alerts?.active?.join(' · ') || (alerts?.active ? 'None' : 'Unknown')}</span>
        </div>
      </div>
      <h3>Go-live checks</h3>
      <p className="small muted">
        Current policy · 30-day lookback. These checks cannot enable trading. The loss simulation uses a fixed
        floor. Actual weekly limits reset on Monday UTC.
      </p>
      {checks.isPending ? (
        <p role="status" className="small muted">
          Evaluating the Paper journal. Checks can take a few seconds.
        </p>
      ) : checks.isError ? (
        <p role="alert">Checks unavailable. Production stays locked.</p>
      ) : (
        <div className="eth-audit">
          {checks.data.checks.map((c) => (
            <div key={c.key}>
              <span>{c.key === 'alerts' ? 'Native engine alert channel' : c.label}</span>
              <b className={c.ok ? 'gain' : 'loss'}>
                {c.ok ? 'Pass' : 'Hold'} · {c.value} <small> / {c.need}</small>
              </b>
            </div>
          ))}
        </div>
      )}
      <button
        type="button"
        className="btn btn-sm"
        disabled={checks.isFetching}
        onClick={() => void checks.refetch()}
      >
        Refresh checks
      </button>
    </Section>
  )
}
function Limits() {
  const q = useRisk(),
    r = q.isSuccess ? q.data : undefined
  return (
    <Section variant="panel" title="Paper account settings" hint="Read only · journal days use IST">
      <div className="eth-audit">
        {(['day', 'week'] as const).map((k) => (
          <div key={k}>
            <span>{k === 'day' ? 'Daily · 00:00 UTC' : 'Weekly · Monday 00:00 UTC'}</span>
            <b>
              {r?.[k]
                ? fmtPct(r[k].pnlPct) + ' P&L / ' + fmtPct(r[k].limitPct) + ' loss limit'
                : 'Unavailable'}
            </b>
          </div>
        ))}
        <div>
          <span>Entry status</span>
          <b>{r ? (r.halted ? r.haltReason || 'Paused' : 'Active') : 'Unknown'}</b>
        </div>
        <div>
          <span>Account profile</span>
          <Link to="/profile">Open profile ↗</Link>
        </div>
      </div>
    </Section>
  )
}
export function EthTools({ tf }: { tf: string }) {
  const [params] = useSearchParams()
  const scanner = focusId(params)
  const tool = params.get('tool')
  const link = (to: string) => ethLink('operations', tf, scanner) + (to ? '&tool=' + to : '')
  return (
    <>
      <nav className="eth-tools" aria-label="Account tools">
        {[
          [link(''), 'Overview', ''],
          [link('diagnostics'), 'Live engine diagnostics', 'diagnostics'],
          [ethLink('decisions', tf, scanner) + '&mode=gates', 'Entry gates', 'gates'],
          [ethLink('willy', tf, scanner), 'Scanner management', 'willy'],
          [link('calibration'), 'Scanner tuning', 'calibration'],
          [link('settings'), 'Account settings', 'settings'],
          [link('logs'), 'Logs', 'logs'],
        ].map(([url, name, id]) => (
          <Link key={id} aria-current={(tool || '') === id ? 'page' : undefined} to={url}>
            {name}
          </Link>
        ))}
      </nav>
      {tool === 'diagnostics' && <Diagnostics />}
      {tool === 'calibration' && <Calibration tf={tf} scanner={scanner} />}
      {tool === 'settings' && <Limits />}
      {tool === 'logs' && (
        <Suspense fallback={<Loading kind="cards" rows={2} label="Loading engine logs" />}>
          <Logs />
        </Suspense>
      )}
    </>
  )
}

const entryLabels: Record<string, string> = {
  locked: 'Training choice',
  native: 'Original entry',
  mcginley: 'McGinley 14',
  adx: 'ADX ≥ 25',
  supertrend: 'Supertrend 10 × 3',
  rsi: 'RSI 14 midline',
  width: 'Expanding Bollinger width',
  prior3m: 'No prior 3m opposition',
}
const exitLabels: Record<string, string> = {
  locked: 'Training choice',
  native: 'Original exits',
  '1m': '1m reversal',
  '3m': '3m reversal',
  '5m': '5m reversal',
  donchian: 'Donchian 20',
  atrClose: '1.5 ATR close',
}
function Calibration({ tf, scanner }: { tf: string; scanner?: string | null }) {
  const q = useQuery({
    queryKey: ['eth-paper', 'calibration'],
    queryFn: api.ethCalibration,
    staleTime: 60000,
    retry: false,
  })
  const [entry, setEntry] = useState('locked'),
    [exit, setExit] = useState('locked')
  const cells =
    q.data?.cells
      .filter((c) => c.tf === tf && (!scanner || scanner === c.scanner))
      .sort((a, b) => b.count - a.count) ?? []
  const n = cells.reduce((s, c) => s + c.count, 0)
  return (
    <Section variant="panel" title={'Scanner tuning · ' + tf} hint="Offline study · all changes held">
      {q.isPending ? (
        <p role="status">Loading study…</p>
      ) : !q.data || q.isError ? (
        <p role="alert">No verified study is available.</p>
      ) : (
        <>
          <p className="small muted">
            Validation from <Time t={q.data.cut} mode="datetime" /> through{' '}
            <Time t={q.data.through} mode="datetime" /> · {n} later closes ·{' '}
            {n ? fmtPnlUsd(cells.reduce((s, c) => s + c.actual, 0)) + ' net after fees' : 'No net result'}
          </p>
          <div className="eth-study-filters">
            {(
              [
                ['Entry', entryLabels, entry, setEntry],
                ['Exit', exitLabels, exit, setExit],
              ] as const
            ).map(([label, options, v, set]) => (
              <label key={label}>
                {label} comparison
                <select className="input" value={v} onChange={(e) => set(e.target.value)}>
                  {Object.entries(options)
                    .filter(([k]) => k !== 'native')
                    .map(([key, title]) => (
                      <option key={key} value={key}>
                        {title}
                      </option>
                    ))}
                </select>
              </label>
            ))}
          </div>
          <p className="small muted">
            Training choices use earlier trades only. Each change is compared separately with recorded net.
            Entry tests skip trades without replacing them. Exit stress adds 3 seconds and 5 basis points of
            adverse price movement. A replaced stop may still lose money.
          </p>
          {!cells.length && <p>No matching scanner in this snapshot.</p>}
          {scanner && (
            <Link to={ethLink('operations', tf) + '&tool=calibration'}>Show all {tf} scanners</Link>
          )}
          <div className="eth-study">
            {cells.map((c) => {
              const a = c.entries.find((x) => x.key === entry),
                b = c.exits.find((x) => x.key === exit)
              const inKey = entry === 'locked' ? c.entry : entry,
                outKey = exit === 'locked' ? c.exit : exit
              return (
                <article key={c.scanner + '/' + c.policy}>
                  <header>
                    <Link to={ethLink('decisions', tf, c.scanner)}>
                      {willyContract(c.scanner)?.name ?? c.scanner} ↗
                    </Link>
                    <b>{c.count ? fmtPnlUsd(c.actual) : '—'}</b>
                  </header>
                  <small>
                    {c.train} earlier · {c.count} later · {c.stops} stops · {c.days} entry days
                  </small>
                  {c.count ? (
                    <>
                      <div>
                        <span>Entry · {entryLabels[inKey] ?? inKey}</span>
                        <b>{a ? fmtPnlUsd(a.delta) : '—'}</b>
                      </div>
                      <small>
                        {a
                          ? a.available +
                            ' observed · ' +
                            a.skipped +
                            ' skipped · ' +
                            a.missed +
                            ' winners missed'
                          : 'No comparison'}
                      </small>
                      <div>
                        <span>Exit · {exitLabels[outKey] ?? outKey}</span>
                        <b>{b?.paired ? fmtPnlUsd(b.delta) : '—'}</b>
                      </div>
                      <small>
                        {b?.paired
                          ? b.paired +
                            ' paired · ' +
                            b.changed +
                            ' changed · ' +
                            b.stops +
                            ' stops replaced · ' +
                            b.cut +
                            ' winners cut'
                          : 'No paired fills'}
                      </small>
                      <div>
                        <span>Stressed exit change</span>
                        <b>{b?.paired ? fmtPnlUsd(b.stress) : '—'}</b>
                      </div>
                    </>
                  ) : (
                    <p>No later closes to evaluate.</p>
                  )}
                  <small>Policy {c.policy ?? 'unobserved'} · Hold</small>
                </article>
              )
            })}
          </div>
        </>
      )}
    </Section>
  )
}
