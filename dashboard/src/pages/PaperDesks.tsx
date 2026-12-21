import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import type { AgentBoard } from '../../../shared/ethAgents'
import type { DeskStudy, Ranked, SolanaView, SpotTrialView } from '../../../shared/paperDesks'
import { api } from '../api/client'
import { useRisk } from '../api/queries'
import { ethLink } from '../lib/ethWorkspace'
import { useNow } from '../lib/useNow'
import { willyContract } from '../../../shared/willyContracts'
import '../styles/pages/paperDesks.css'

import { fmtUsd as money, fmtNum as n } from '../lib/format'
const clock = (at: number) => new Date(at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata' })
const day = (at: number) =>
  new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }) +
  ' ' +
  clock(at).slice(0, 5)
const short = (id: string) => id.slice(0, 5) + '…' + id.slice(-4)
const tone = (net: number | null) => (!net ? '' : net > 0 ? 'pd-gain' : 'pd-loss')
function loading(error: boolean, busy: boolean) {
  return (
    <div className="pd-panel" role="status">
      {error
        ? 'Latest observations unavailable. Retrying…'
        : busy
          ? 'Connecting to the Paper desk…'
          : 'Snapshot expired. Waiting for a fresh reading…'}
    </div>
  )
}
function Stats({ items }: { items: [string, string | number][] }) {
  return (
    <div className="pd-stats">
      {items.map(([name, value]) => (
        <div key={name}>
          <small>{name}</small>
          <strong>{value}</strong>
        </div>
      ))}
    </div>
  )
}
function Wheel({ data }: { data: AgentBoard }) {
  const [role, set] = useState('CHIEF')
  const current = data.roles.find((r) => r.role === role) ?? data.roles[0]
  return (
    <section className="pd-panel">
      <div className="pd-title">
        <h2>Agent desk</h2>
        <span>{data.tf} · Observing</span>
      </div>
      <div className="pd-orbit">
        <svg viewBox="0 0 320 282" aria-hidden="true">
          {[62, 91, 117].map((r) => (
            <circle key={r} cx="160" cy="141" r={r} strokeDasharray={r === 91 ? '2 5' : undefined} />
          ))}
          {data.roles.map((r, i) => {
            const a = (i * Math.PI) / 5
            return (
              <line
                key={r.role}
                x1={160 + 62 * Math.sin(a)}
                y1={141 - 62 * Math.cos(a)}
                x2={160 + 117 * Math.sin(a)}
                y2={141 - 117 * Math.cos(a)}
                className={r.role === current.role ? 'pd-ray' : ''}
              />
            )
          })}
        </svg>
        {data.roles.map((r, i) => {
          const a = (i * Math.PI) / 5
          return (
            <button
              key={r.role}
              type="button"
              className={'pd-node pd-' + r.tone}
              aria-pressed={current.role === r.role}
              style={{ left: 50 + 36.56 * Math.sin(a) + '%', top: 50 - 41.49 * Math.cos(a) + '%' }}
              onClick={() => set(r.role)}
            >
              {r.role}
            </button>
          )
        })}
        <div className="pd-hub">
          <small>ETHUSD</small>
          <b>{current.role}</b>
          <span>{clock(current.at)}</span>
        </div>
      </div>
      <div className="pd-note" aria-live="polite">
        <strong>{current.call}</strong>
        <span>{current.detail}</span>
      </div>
    </section>
  )
}
function Study({ studies }: { studies: DeskStudy[] }) {
  const [period, setPeriod] = useState(Math.max(0, studies.length - 1))
  const [scope, setScope] = useState('All')
  const w = studies[period] ?? studies.at(-1),
    m = w?.groups.find((g) => g.group === scope) ?? w?.scanners.find((g) => g.group === scope) ?? w?.groups[0]
  if (!w || !m) return <section className="pd-panel">No independently checked replay available.</section>
  return (
    <section className="pd-panel">
      <div className="pd-title">
        <h2>Strategy comparison</h2>
        <span>Historical · Release held</span>
      </div>
      <div className="pd-controls">
        <select aria-label="Study window" value={period} onChange={(e) => setPeriod(Number(e.target.value))}>
          {studies.map((x, i) => (
            <option key={x.start} value={i}>
              {day(x.start)} – {day(x.through)} IST
            </option>
          ))}
        </select>
        <select
          aria-label="Study timeframe and scanner"
          value={m.group}
          onChange={(e) => setScope(e.target.value)}
        >
          {w.groups.map((x) => (
            <option key={x.group} value={x.group}>
              {x.group}
            </option>
          ))}
          <optgroup label="Scanner and timeframe">
            {w.scanners.map((x) => {
              const [id, tf] = x.group.split(' / ')
              return (
                <option key={x.group} value={x.group}>
                  {willyContract(id)?.name ?? id} · {tf} ({x.paired}/{x.total})
                </option>
              )
            })}
          </optgroup>
        </select>
      </div>
      <p>
        {m.paired} of {m.total} closes paired · {m.total - m.paired} excluded · {m.stopsAvoided} stops avoided
      </p>
      {m.paired > 0 && (
        <table>
          <thead>
            <tr>
              <th>Trial</th>
              <th>Wins</th>
              <th>WR</th>
              <th>Net</th>
              <th>Cut</th>
            </tr>
          </thead>
          <tbody>
            {(
              [
                ['actual', 'Scanner only'],
                ['entry', 'Entry'],
                ['exit', 'Exit'],
                ['joint', 'Combined'],
                ['stress', 'Stress'],
                ['reserve', 'Capital test'],
              ] as const
            ).map(([k, label]) => {
              const r = m[k]
              return (
                <tr key={k}>
                  <td>{label}</td>
                  <td>
                    {r.wins}/{r.closed}
                  </td>
                  <td>{r.wr === null ? '—' : n(r.wr, 1) + '%'}</td>
                  <td className={tone(r.net)}>{money(r.net)}</td>
                  <td>{r.cut}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
      <p>
        Net includes fees. Cut counts reduced or missed winners. The capital test sets aside {m.reserve.skips}{' '}
        entries with fewer than three supporting signals. Freed margin earns no assumed return.
      </p>
    </section>
  )
}
function Decision({ r }: { r: Ranked }) {
  const name = willyContract(r.scanner)?.name ?? r.scanner
  const fills = r.stage === 'unverified' ? [] : r.fills
  return (
    <details className="pd-row">
      <summary>
        <span className="pd-entity">
          <b>{name}</b>
          <small>
            {clock(r.at)} · {r.tf} · {r.side.toUpperCase()}
          </small>
        </span>
        <span>
          {r.verdict.points == null ? 'Unscored' : r.verdict.points + ' / 6'}
          <small>{r.verdict.regime}</small>
        </span>
        <span>
          {r.capacity ? 'Capacity' : r.stage}
          <small>{r.exitWatch ? 'Exit watch' : r.verdict.plan}</small>
        </span>
        <strong className={tone(r.net)}>{money(r.net)}</strong>
      </summary>
      <div className="pd-note">
        <strong>
          #{r.id} · {r.action}
        </strong>
        <span>
          Signal {n(r.price)} · Scanner stop {n(r.stop)} ·{' '}
          {r.observed ? 'Decision at ' + clock(r.observed) : 'No agent capture'}
        </span>
        <span>
          {r.verdict.reasons.join(' · ') || 'No supporting factors'} · Flow {n(r.flow)} · Depth {n(r.depth)}
        </span>
        {r.protection && <span>Exit monitor · {r.protection}</span>}
        {fills.map((f) => (
          <div key={f.id} className="pd-receipt">
            <b>
              {f.reason} #{f.id}
            </b>{' '}
            {clock(f.at)} · {f.qty} @ {n(f.price)} · fee {f.fee == null ? 'pending' : '$' + n(f.fee, 4)}{' '}
            {f.waived ? '· waived' : ''} · {f.source}
          </div>
        ))}
        {!fills.length && <span>No verified fill</span>}
        <div className="pd-links">
          <Link to={ethLink('chart', r.tf, r.scanner)}>Vela chart ↗</Link>
          <Link to={ethLink('agents', r.tf, r.scanner)}>Agent details ↗</Link>
          {r.position && (
            <Link to={ethLink('journal', r.tf, r.scanner) + '&status=all&trade=' + r.position}>
              Trade #{r.position} ↗
            </Link>
          )}
        </div>
      </div>
    </details>
  )
}
function Eth() {
  const [tf, setTf] = useState('1m')
  const [side, setSide] = useState('both')
  const [mode, setMode] = useState('recent')
  const now = useNow(1000)
  const risk = useRisk()
  const study = useQuery({
    queryKey: ['paper-desks', 'study'],
    queryFn: ({ signal }) => api.deskStudy(signal),
    staleTime: 300000,
    retry: false,
  })
  const q = useQuery({
    queryKey: ['paper-desks', 'eth'],
    queryFn: async ({ signal }) => {
      const start = Date.now(),
        d = await api.deskEth(signal)
      if (d.desk !== 'eth' || d.mode !== 'paper' || d.servedAt < d.at) throw Error('ETH desk unavailable')
      return { d, expires: start + 7000 - (d.servedAt - d.at) }
    },
    retry: false,
    refetchInterval: 3000,
  })
  const agents = useQuery({
    queryKey: ['paper-desks', 'roles', tf],
    queryFn: async ({ signal }) => {
      const start = Date.now(),
        d = await api.ethAgents(tf, undefined, signal)
      if (
        d.tf !== tf ||
        d.scanner !== null ||
        d.mode !== 'paper' ||
        d.symbol !== 'ETHUSD' ||
        !d.servedAt ||
        d.servedAt < d.at ||
        d.roles.length !== 10 ||
        new Set(d.roles.map((x) => x.role)).size !== 10
      )
        throw Error('Agent observations unavailable')
      return { d, expires: start + 5000 - (d.servedAt - d.at) }
    },
    retry: false,
    refetchInterval: 2000,
  })
  if (!q.isSuccess || !(Math.max(now, q.dataUpdatedAt) < q.data.expires))
    return loading(q.isError, q.isPending)
  const d = q.data.d,
    a = agents.isSuccess && Math.max(now, agents.dataUpdatedAt) < agents.data.expires ? agents.data.d : null
  const capital = risk.isSuccess && now - risk.dataUpdatedAt < 10000 ? risk.data.ethPortfolio : null
  const filtered = d.rows.filter(
    (r) =>
      r.tf === tf &&
      (side === 'both' || r.side === side) &&
      (mode === 'recent' ||
        (mode === 'positions' && ['open', 'exiting', 'pending'].includes(r.stage)) ||
        (mode === 'capacity' && r.capacity) ||
        (mode === 'fills' && r.fills.length && r.stage !== 'unverified')),
  )
  const last = d.rows
    .filter((x) => x.tf === tf && x.stage !== 'unverified')
    .flatMap((x) => x.fills)
    .sort((a, b) => b.at - a.at)[0]
  return (
    <>
      <div className="pd-title">
        <h1>ETHUSD scalping</h1>
        <span>Paper · Independent sides · {clock(d.at)} IST</span>
      </div>
      <Stats
        items={[
          ['Available', money(capital?.available)],
          ['Open margin', money(capital?.openMargin)],
          ['Reserved margin', money(capital?.pendingMargin)],
          ['Capacity rejects', d.capacity + ' / ' + d.total],
        ]}
      />
      <div className="pd-frames" aria-label="ETH timeframe">
        {['1m', '3m', '5m', '15m', '30m'].map((f) => {
          const x = a?.frames.find((r) => r.tf === f)
          return (
            <button key={f} type="button" aria-pressed={tf === f} onClick={() => setTf(f)}>
              <strong>{f}</strong>
              <small>{x ? x.live + '/' + x.assigned + ' live' : 'Checking'}</small>
            </button>
          )
        })}
      </div>
      <div className="pd-columns">
        {a ? <Wheel data={a} /> : loading(agents.isError, agents.isPending)}
        <section className="pd-panel">
          <div className="pd-title">
            <h2>Signal decisions · {tf}</h2>
            <Link to={ethLink('chart', tf)}>Vela chart ↗</Link>
          </div>
          <div className="pd-controls">
            <select aria-label="Decision type" value={mode} onChange={(e) => setMode(e.target.value)}>
              <option value="recent">Recent decisions</option>
              <option value="positions">Active positions</option>
              <option value="capacity">Capacity rejects</option>
              <option value="fills">With fills</option>
            </select>
            <select aria-label="Direction" value={side} onChange={(e) => setSide(e.target.value)}>
              <option value="both">Both sides</option>
              <option value="long">Long</option>
              <option value="short">Short</option>
            </select>
          </div>
          <p>
            Ranked within each bar close. The score counts six possible confirmations at entry. Plans are
            advisory.
          </p>
          {last && (
            <div className="pd-last">
              Latest {tf} fill · #{last.id} · {last.reason} · {last.qty} @ {n(last.price)} · {clock(last.at)}
            </div>
          )}
          {filtered.slice(0, 7).map((r) => (
            <Decision key={r.id} r={r} />
          ))}
          {!filtered.length && <p>No matching decision in the recent ledger.</p>}
          {filtered.length > 7 && (
            <details>
              <summary>Show {filtered.length - 7} more</summary>
              {filtered.slice(7).map((r) => (
                <Decision key={r.id} r={r} />
              ))}
            </details>
          )}
        </section>
      </div>
      <div className="pd-columns">
        <section className="pd-panel">
          <h2>Capital competition</h2>
          <p>All frames · {d.total} recent decisions</p>
          <div className="pd-track">
            <span style={{ width: (d.capacity ? (100 * d.overlap) / d.capacity : 0) + '%' }} />
          </div>
          <strong>
            {d.overlap} of {d.capacity} capacity rejects shared a candle close with a filled trade.
          </strong>
          <p>
            Sharing a close does not guarantee both orders could use the same margin. Long and short signals
            continue independently.
          </p>
          <div className="pd-links">
            <Link to={ethLink('decisions', tf)}>Decision history ↗</Link>
            <Link to={ethLink('fills', tf)}>All receipts ↗</Link>
          </div>
        </section>
        {study.isSuccess && Array.isArray(study.data) ? (
          <Study studies={study.data} />
        ) : (
          loading(study.isError, study.isPending)
        )}
      </div>
    </>
  )
}

function SpotReceipts({
  trial,
  rows,
  label,
}: {
  trial: SpotTrialView
  label: string
  rows: SolanaView['rows']
}) {
  return (
    <section className="pd-panel">
      <div className="pd-title">
        <h2>Simulated fills</h2>
        <span>{label}</span>
      </div>
      <p>
        Each fill uses a later confirmed pool observation. Fees include the pool charge and a modeled network
        cost.
      </p>
      {trial.receipts.map((r) => (
        <details key={r.slot} className="pd-row">
          <summary>
            <span>
              {rows.find((x) => x.id === r.id)?.name ?? short(r.mint)}
              <small>{clock(r.at)} IST</small>
            </span>
            <span>{r.side.toUpperCase()}</span>
            <span>
              {n(r.usdc / 1e6, 4)}
              <small>USDC</small>
            </span>
            <strong className={tone(r.net)}>{r.net == null ? '—' : n(r.net / 1e6, 4)}</strong>
          </summary>
          <div className="pd-note">
            <b>{r.reason}</b>
            <span>
              Slot {r.sourceSlot} → {r.slot} · {r.at - r.signal} ms
            </span>
            <span>
              {r.qty} token base units · Pool fee {r.poolFee} {r.side === 'buy' ? 'USDC' : 'token'} base units
              · Network {n(r.network / 1e6, 3)} USDC
            </span>
            <span>Observation {r.hash}</span>
          </div>
        </details>
      ))}
      {!trial.receipts.length && <p>Waiting for a qualifying signal and a later executable pool state.</p>}
    </section>
  )
}
function Solana() {
  const now = useNow(1000)
  const q = useQuery({
    queryKey: ['paper-desks', 'solana'],
    queryFn: async ({ signal }) => {
      const start = Date.now(),
        d = await api.deskSolana(signal)
      if (d.desk !== 'solana' || d.mode !== 'research' || d.servedAt < d.at)
        throw Error('Solana desk unavailable')
      return { d, expires: start + 45000 - (d.servedAt - d.at) }
    },
    retry: false,
    refetchInterval: 6000,
  })
  if (!q.isSuccess || !(Math.max(now, q.dataUpdatedAt) < q.data.expires))
    return loading(q.isError, q.isPending)
  const d = q.data.d,
    base = d.baseline,
    news = d.newPools
  return (
    <>
      <div className="pd-title">
        <h1>Solana spot</h1>
        <span>
          Research only · {clock(d.at)} IST · Slot {d.slot}
        </span>
      </div>
      <Stats
        items={[
          ['Pools discovered', d.discovered],
          ['Verified pool states', d.rows.length],
          ['Scanner cash', n(base.cash / 1e6, 3) + ' USDC'],
          ['Scanner realized', n(base.net / 1e6, 4) + ' USDC'],
        ]}
      />
      <div className="pd-columns">
        <section className="pd-panel">
          <div className="pd-title">
            <h2>Paper comparison</h2>
            <span>Execution held</span>
          </div>
          <p>
            Two isolated research simulations. Each starts with {d.terms.cash / 1e6} USDC and tests one{' '}
            {d.terms.ticket / 1e6} USDC position at a time. No wallet or signing access.
          </p>
          <table>
            <thead>
              <tr>
                <th>Model</th>
                <th>Wins</th>
                <th>WR</th>
                <th>Net USDC</th>
              </tr>
            </thead>
            <tbody>
              {(
                [
                  ['Scanner', base],
                  ['Screened', d.candidate],
                ] as const
              ).map(([name, t]) => (
                <tr key={name}>
                  <td>{name}</td>
                  <td>
                    {t.wins}/{t.closed}
                  </td>
                  <td>{t.closed ? n((100 * t.wins) / t.closed, 1) + '%' : '—'}</td>
                  <td className={tone(t.net)}>{t.closed ? n(t.net / 1e6, 4) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="pd-note">
            <b>Scanner · {base.pending ?? (base.exposure ? 'Holding' : 'Flat')}</b>
            <span>
              {base.exposure
                ? short(base.exposure) + ' · ' + base.residual + ' token base units'
                : 'No open inventory'}{' '}
              {base.unpriced ? '· Unpriced' : ''}
            </span>
            <span>
              Screened · {d.candidate.blocked} passed over ·{' '}
              {d.candidate.unpriced
                ? 'Unpriced'
                : (d.candidate.pending ?? (d.candidate.exposure ? 'Holding' : 'Flat'))}
            </span>
          </div>
          <p>
            Scanner uses reserve inflow. Screening also checks holder concentration, creator exposure, LP
            supply and distinct observed buyers. Unknown checks stay blocked.
          </p>
        </section>
        <div className="pd-trials">
          <SpotReceipts label="Scanner benchmark" trial={base} rows={d.rows} />
          {!!d.candidate.receipts.length && (
            <SpotReceipts label="Screened" trial={d.candidate} rows={d.rows} />
          )}
        </div>
      </div>
      <div className="pd-columns">
        <section className="pd-panel">
          <h2>New pools</h2>
          <p>
            Discovery only ·{' '}
            {news ? 'GeckoTerminal · ' + clock(news.at) + ' IST' : 'Waiting for pool listings'}
          </p>
          {news?.rows.slice(0, 10).map((x) => (
            <div key={x.id} className="pd-pool">
              <span>
                {x.name}
                <small>
                  {x.venue} · {clock(x.opened)} IST
                </small>
              </span>
              <a href={'https://explorer.solana.com/address/' + x.mint} target="_blank" rel="noreferrer">
                {short(x.mint)} ↗
              </a>
            </div>
          ))}
          {!news?.rows.length && <p>No fresh listings available.</p>}
        </section>
        <section className="pd-panel">
          <h2>Raydium · USDC pools</h2>
          <p>
            Classic SPL tokens only. Round trip is a size-specific quote estimate. Sampled holders can omit
            linked wallets.
          </p>
          {d.rows.map((r) => (
            <details key={r.id} className="pd-row">
              <summary>
                <span>
                  {r.name}
                  <small>{short(r.mint)}</small>
                </span>
                <span>
                  {n(Number(r.usd) / 1e6, 0)}
                  <small>USDC</small>
                </span>
                <span>
                  {n(r.inflow, 1)}
                  <small>Inflow</small>
                </span>
                <strong>{r.gate}</strong>
              </summary>
              <div className="pd-note">
                <b>
                  Round trip {r.mark == null ? 'unknown' : n(r.mark / 1e6, 4) + ' USDC'} · Pool fee{' '}
                  {n(r.fee / 10000, 2)}%
                </b>
                <span>
                  LP supply removed {n(r.lpBurn)}% · Observed buying signers {r.buyers} · Largest ten sampled
                  owners {r.check?.largestTenPct == null ? 'unknown' : n(r.check.largestTenPct) + '%'}
                </span>
                <span>
                  Creator in sample{' '}
                  {r.check?.creatorInSample == null ? 'unknown' : r.check.creatorInSample ? 'yes' : 'no'} ·
                  Recent swap {r.check?.flow ?? 'unknown'}
                </span>
                <div className="pd-links">
                  <a href={'https://explorer.solana.com/address/' + r.id} target="_blank" rel="noreferrer">
                    Pool ↗
                  </a>
                  <a
                    href={'https://explorer.solana.com/address/' + r.creator}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Creator ↗
                  </a>
                  {r.check?.signature && (
                    <a
                      href={'https://explorer.solana.com/tx/' + r.check.signature}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Transaction ↗
                    </a>
                  )}
                </div>
              </div>
            </details>
          ))}
          {d.excluded.map((x) => (
            <p key={x.id}>
              {x.name} · {x.reason}
            </p>
          ))}
        </section>
      </div>
    </>
  )
}
export default function PaperDesks({ solana }: { solana: boolean }) {
  return (
    <main className={'pd-root ' + (solana ? 'pd-sol' : 'pd-eth')}>
      <header>
        <div className="pd-title">
          <Link to="/eth-scalping" className="pd-brand">
            VN EDGE <small> / PAPER</small>
          </Link>
          <Link to="/eth-scalping">ETH workspace ↗</Link>
        </div>
        <nav aria-label="Trading desks">
          <Link aria-current={solana ? undefined : 'page'} to="/desks/eth">
            ETH Paper
          </Link>
          <Link aria-current={solana ? 'page' : undefined} to="/desks/solana">
            Solana Paper
          </Link>
        </nav>
      </header>
      {solana ? <Solana /> : <Eth />}
    </main>
  )
}
