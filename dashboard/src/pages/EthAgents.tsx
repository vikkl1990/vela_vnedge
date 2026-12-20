import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import type {
  AgentBoard,
  AgentDecision,
  AgentReading,
  AgentRole,
  TradeIndicators,
} from '../../../shared/ethAgents'
import { useConfig, usePositions } from '../api/queries'
import { api } from '../api/client'
import { Time } from '../components/kit'
import { ethLink, focusId } from '../lib/ethWorkspace'
import { fmtFractionPct, fmtPnlUsd, fmtRecordedPrice } from '../lib/format'
import { useNow } from '../lib/useNow'
import '../styles/pages/ethAgents.css'

const titles: Record<AgentRole, string> = {
  SCOUT: 'Setups',
  SIGNAL: 'Closed bars',
  WHALE: 'Executed flow',
  RUG: 'Liquidity',
  SHILL: 'Book vs trades',
  SNIPER: 'Entry plan',
  RISK: 'Engine decision',
  CHIEF: 'Signal outcome',
  EXIT: 'Open exposure',
  JOURNAL: 'Latest fill',
}

function Role({ r }: { r: AgentReading }) {
  return (
    <article className={'agent-role agent-' + r.tone} aria-label={r.role}>
      <header>
        <b>{r.role}</b>
        <small>{titles[r.role]}</small>
      </header>
      <strong>{r.call}</strong>
      <span>{r.detail}</span>
      <small>
        <Time t={r.at} />
      </small>
    </article>
  )
}

function traceLink(d: AgentDecision) {
  return ethLink('journal', d.tf, d.scanner) + '&status=all&trade=' + d.position
}

const armNames: Record<string, string> = {
  combined: 'Agents + indicator history',
  history: 'Similar past trades',
  indicators: 'Strict setups only',
  continuation: 'Trend continuation only',
  reversal: 'VWAP reversal only',
  entry: 'CHIEF + SNIPER',
  chief: 'CHIEF',
  sniper: 'SNIPER',
  exit: 'Profit protection only',
  whale: 'Flow only',
  rug: 'Depth withdrawal only',
  shill: 'Book and flow agreement',
}

function Indicators({ value: i }: { value: TradeIndicators | null }) {
  if (!i) return <div>Indicators · Missing closed bars for this decision</div>
  const h = i.history
  return (
    <div className="agent-indicators">
      <div className="agent-caption">
        <b>
          {i.setup === 'wait'
            ? 'No technical trigger'
            : i.setup === 'continuation'
              ? 'Continuation'
              : 'Reversal'}{' '}
          · {i.reason}
        </b>
        <small>Closed bars{i.signal.seeded || i.context.seeded ? ' · warming up' : ''}</small>
      </div>
      <div className="agent-pair">
        {[i.signal, i.context].map((f, idx) => (
          <div key={f.tf}>
            <div className="agent-caption">
              <strong>
                {f.tf} {idx ? 'context' : 'signal'} · <Time t={f.closedAt} />
              </strong>
              <span>
                {f.ema8 > f.ema21 ? 'EMA 8 above 21' : f.ema8 < f.ema21 ? 'EMA 8 below 21' : 'Flat EMAs'}
              </span>
            </div>
            <div>
              EMA 8 / 21 · {fmtRecordedPrice(f.ema8)} / {fmtRecordedPrice(f.ema21)}
            </div>
            <div>
              Close {fmtRecordedPrice(f.close)} · VWAP {fmtRecordedPrice(f.vwap)}
            </div>
            <div>
              RSI {f.previousRsi.toFixed(1)} → {f.rsi.toFixed(1)} · Volume {f.relativeVolume.toFixed(2)}×
            </div>
          </div>
        ))}
      </div>
      <small>
        {h ? (
          <>
            {h.wins} wins in {h.count} similar {i.signal.tf} trades · {h.days} UTC days · mean{' '}
            {h.meanR > 0 ? '+' : ''}
            {h.meanR.toFixed(2)}R after fees · {h.weak ? 'Weak history' : 'No strong negative reading'}
          </>
        ) : (
          'Fewer than 24 comparable periods · no history vote'
        )}
      </small>
    </div>
  )
}
function Call({ d }: { d: AgentDecision }) {
  const v = d.review
  if (!v) return null
  return (
    <div className="agent-call">
      <div className="agent-caption">
        <strong>
          Before entry · #{d.id} ·{' '}
          {v.opposed || v.sniper || v.weakHistory ? 'Wait for a new signal' : 'Keep scanner decision'}
        </strong>
        <small>
          {v.eligible ? 'Released for Paper' : 'Observation only'} · <Time t={v.at} />
        </small>
      </div>
      <div>
        CHIEF · {v.support} aligned · {v.against} opposed{' '}
        {v.frames.length > 0 ? '(' + v.frames.join(', ') + ')' : ''}{' '}
        {v.sideIds.length > 0 ? ' · ' + v.sideIds.map((id) => '#' + id).join(' ') : ''}
      </div>
      <div>
        SNIPER ·{' '}
        {v.flow === null
          ? 'Market evidence unavailable'
          : (v.sniper ? 'Adverse pressure' : 'No adverse confirmation') +
            ' · flow ' +
            fmtFractionPct(v.flow) +
            ' · book ' +
            fmtFractionPct(v.depth) +
            ' · supporting depth change ' +
            fmtFractionPct(v.drop === null ? null : -v.drop)}
      </div>
      {v.indicators !== undefined && <Indicators value={v.indicators} />}
      {v.exitAt && (
        <div>
          EXIT ·{' '}
          {v.exitReason === 'protect' ? 'Profit protection confirmed twice' : 'Two adverse books confirmed'} ·{' '}
          <Time t={v.exitAt} /> · check fills for the actual exit
        </div>
      )}
    </div>
  )
}

function Comparison({ board }: { board: AgentBoard }) {
  const [arm, setArm] = useState('combined')
  const [period, setPeriod] = useState<'all' | 'later'>('later')
  const study = board.study
  const row = study?.[period].find((r) => r.arm === arm)
  if (!study || !row) return null
  const retained = row.paired - row.skipped
  const inputs =
    arm === 'combined'
      ? 'full market and history inputs'
      : arm === 'history'
        ? 'similar trade history'
        : ['continuation', 'indicators', 'reversal'].includes(arm)
          ? 'closed-bar indicators'
          : 'entry market evidence'
  const stats = [
    ['Scanner net', fmtPnlUsd(row.actual)],
    ['Agent test', fmtPnlUsd(row.candidate)],
    ['Change', fmtPnlUsd(row.candidate - row.actual)],
    ['Stressed change', fmtPnlUsd(row.stressDelta)],
    ['Trades retained', retained + ' / ' + row.paired],
    ['Net per retained trade', retained ? fmtPnlUsd(row.candidate / retained) : '—'],
  ]
  return (
    <section className="panel agent-controls agent-compare" aria-label="Agent comparison">
      <div className="agent-caption">
        <h2>Scanner vs agents</h2>
        <small>Exploratory replay · Execution unchanged · {board.tf}</small>
      </div>
      <div className="agent-caption">
        <label>
          Test
          <select aria-label="Agent test" value={arm} onChange={(e) => setArm(e.target.value)}>
            {Object.entries(armNames).map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <div className="agent-options">
          {(['later', 'all'] as const).map((p) => (
            <button type="button" key={p} aria-pressed={period === p} onClick={() => setPeriod(p)}>
              {p === 'later' ? 'Later sample' : 'Full sample'}
            </button>
          ))}
        </div>
      </div>
      <small>
        {period === 'later' && <>Entries from {new Date(study.cut).toISOString().slice(0, 10)} UTC · </>}
        Through {new Date(study.through).toISOString().slice(0, 16).replace('T', ' ')} UTC · {row.paired}/
        {row.total} paired trades
      </small>
      {!row.paired ? (
        <p>No matched closed trades for this selection.</p>
      ) : (
        <>
          <div className="agent-scores">
            {stats.map(([label, value]) => (
              <div key={label}>
                <small>{label}</small>
                <strong>{value}</strong>
              </div>
            ))}
          </div>
          <p>
            {row.skipped} entries skipped · {row.early} earlier exits · {row.avoided} stops avoided ·{' '}
            {row.green} losing stops turned positive · {row.cut} winners reduced ({row.lost} lost)
          </p>
          <small>
            Net after fees · {row.available}/{row.paired} had {inputs}. Missing inputs leave that check
            inactive. Stress adds 3s and 5 bps to alternative exits. No replacement trades.
          </small>
        </>
      )}
    </section>
  )
}

function History({ board }: { board: AgentBoard }) {
  const [mode, setMode] = useState('decisions')
  const [expanded, setExpanded] = useState(false)
  const name = (key: string) => board.scanners.find((s) => s.id === key)?.name ?? key
  const decisions = board.decisions.filter(
    (d) => mode === 'decisions' || (mode === 'fills' ? d.fills.length > 0 : d.stage === 'blocked'),
  )
  const count = mode === 'changes' ? board.changes.length : decisions.length
  const limit = expanded ? count : 6
  return (
    <section className="panel agent-log" aria-label="Decision history">
      <div className="agent-log-head">
        <h2>Decision history</h2>
        <div className="agent-options">
          {Object.entries({
            decisions: 'All',
            fills: 'With fills',
            blocked: 'Blocked',
            changes: 'Agent changes',
          }).map(([k, v]) => (
            <button
              type="button"
              key={k}
              aria-pressed={mode === k}
              onClick={() => {
                setMode(k)
                setExpanded(false)
              }}
            >
              {v}
            </button>
          ))}
        </div>
      </div>
      <p>
        {mode === 'changes' ? (
          'Last 30 changes since the monitor started or reconnected.'
        ) : (
          <>
            Up to 24 recent decisions plus active positions and the latest fill. Filters apply to this list.{' '}
            <Link to={ethLink('decisions', board.tf, board.scanner ?? undefined)}>Browse by date</Link>
            {' · '}
            <Link to={ethLink('journal', board.tf, board.scanner ?? undefined) + '&status=all'}>
              Full Paper journal
            </Link>
          </>
        )}
      </p>
      {mode === 'changes'
        ? board.changes.slice(0, limit).map((r, i) => (
            <div className="agent-line" key={r.role + r.at + i}>
              <small>
                <Time t={r.at} />
              </small>
              <b>{r.role}</b>
              <strong>{r.call}</strong>
              <span>{r.detail}</span>
            </div>
          ))
        : decisions.slice(0, limit).map((d) => (
            <details key={d.id}>
              <summary>
                <small>
                  <Time t={d.at} /> · #{d.id}
                </small>
                <b>{name(d.scanner)}</b>
                <strong className={d.stage === 'blocked' ? 'loss' : ''}>
                  {d.side} · {d.stage}
                </strong>
                <span>
                  {d.stage === 'blocked'
                    ? d.action.replace(/^(ignored|rejected|blocked|gated):\s*/i, '')
                    : d.fills.length
                      ? d.fills.length +
                        (d.fills.length === 1 ? ' fill · ' : ' fills · ') +
                        (d.stage === 'unverified'
                          ? 'incomplete evidence'
                          : d.net === null
                            ? d.stage === 'closed'
                              ? 'accounting pending'
                              : (d.open ?? '—') + ' remaining'
                            : 'net ' + fmtPnlUsd(d.net, 4))
                      : d.action}
                </span>
              </summary>
              <div className="agent-trace">
                <Call d={d} />
                <div>
                  Signal {fmtRecordedPrice(d.price)} · original stop {fmtRecordedPrice(d.stop)} · {d.action}
                </div>
                {d.context && (
                  <div>
                    Earlier 5m signal #{d.context.id} · {d.context.side} · <Time t={d.context.at} />
                  </div>
                )}
                {d.fills.map((f) => (
                  <div key={f.id} className="agent-receipt">
                    <Time t={f.at} />
                    <b>
                      #{f.id} · {f.reason}
                    </b>
                    <span>
                      {f.qty} @ ${fmtRecordedPrice(f.price)}
                    </span>
                    <span>
                      {f.source} ·{' '}
                      {f.fee === null
                        ? 'fee pending'
                        : f.waived && f.fee === 0
                          ? 'fee waived'
                          : 'fee $' + f.fee.toFixed(6)}
                    </span>
                  </div>
                ))}
                {d.stage === 'unverified' && <div>Execution evidence incomplete. See the order report.</div>}
                <div className="agent-links">
                  <Link to={ethLink('agents', d.tf, d.scanner)}>Focus scanner</Link>
                  <Link to={ethLink('chart', d.tf, d.scanner)}>Vela chart</Link>
                  <Link to={ethLink('lifecycle', d.tf, d.scanner)}>Lifecycle</Link>
                  {d.position != null && <Link to={traceLink(d)}>Position #{d.position}</Link>}
                </div>
              </div>
            </details>
          ))}
      {!count && <p>No matching observations in this window.</p>}
      {count > 6 && (
        <button type="button" className="agent-more" onClick={() => setExpanded((v) => !v)}>
          {expanded ? 'Show fewer' : 'Show ' + count + ' recent'}
        </button>
      )}
    </section>
  )
}

function Board({ data }: { data: AgentBoard }) {
  const go = useNavigate()
  const config = useConfig()
  const positions = usePositions()
  const latest = data.latestFill
  const last = data.decisions[0]
  const blocker = last?.stage === 'blocked' && last.action?.match(/open (?:long|short) #(\d+)/i)
  const owner = blocker && positions.data?.find((p) => p.symbol === 'ETHUSD' && p.id === Number(blocker[1]))
  const pairs = data.scanner ? config.data?.scanners?.[data.scanner]?.pairs : undefined
  const assigned = (tf: string) =>
    !data.scanner || !pairs || pairs.some((p) => p.symbol === 'ETHUSD' && p.tf === tf)
  const focus = (id: string) => data.scanners.find((s) => s.id === id)?.name ?? id
  return (
    <div className="agent-workspace">
      <section className="panel agent-controls" aria-label="Agent scope">
        <div>
          <h2>
            ETH Paper <small>· Read only</small>
          </h2>
          <small>
            Snapshot <Time t={data.at} /> ·{' '}
            {data.tickAt ? (
              <>
                Trade <Time t={data.tickAt} />
              </>
            ) : (
              'Waiting for a fresh tick'
            )}
          </small>
        </div>
        <label>
          Scanner
          <select
            aria-label="Agent scanner"
            value={data.scanner ?? ''}
            onChange={(e) => go(ethLink('agents', data.tf, e.target.value))}
          >
            <option value="">All assigned · {data.tf}</option>
            {data.scanners.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
                {s.crossed ? ' · crossed' : !s.live ? ' · awaiting close' : ''}
              </option>
            ))}
          </select>
        </label>
      </section>
      <nav className="agent-frames" aria-label="All scanner timeframes">
        {data.frames.map((f) => (
          <Link
            key={f.tf}
            to={ethLink('agents', f.tf, assigned(f.tf) ? (data.scanner ?? undefined) : undefined)}
            aria-current={f.tf === data.tf ? 'page' : undefined}
          >
            <b>{f.tf}</b>
            <span>
              {f.live}/{f.assigned} live
            </span>
            <small>{assigned(f.tf) ? f.crossed + ' crossed' : 'All · unassigned'}</small>
          </Link>
        ))}
      </nav>
      <section aria-label="Execution decisions" className="decision-focus">
        <div className="agent-caption">
          <h2>Paper execution</h2>
          {last && (
            <small>
              {focus(last.scanner)} · {data.tf} · #{last.id} · <Time t={last.at} />
            </small>
          )}
        </div>
        <div className="agent-grid decision-grid">
          {data.roles
            .filter((r) => ['SNIPER', 'RISK', 'CHIEF'].includes(r.role))
            .map((r) => (
              <Role key={r.role} r={r} />
            ))}
        </div>
        {last && <Call d={last} />}
        {last && (
          <div className="agent-links decision-path">
            {last.stage === 'blocked' ? (
              <b>No order · #{last.id} blocked</b>
            ) : last.stage === 'unverified' ? (
              <b>Evidence incomplete</b>
            ) : last.fills.length ? (
              <b>
                {last.fills
                  .map((f) => f.reason + ' #' + f.id + ' · ' + f.qty + ' @ $' + fmtRecordedPrice(f.price))
                  .join(' → ')}
                {last.net != null && ' · net ' + fmtPnlUsd(last.net)}
              </b>
            ) : (
              <b>No matched fill · {last.stage}</b>
            )}
            {owner && (
              <Link to={ethLink('journal', owner.tf, owner.scannerId) + '&status=all&trade=' + owner.id}>
                Blocking position #{owner.id} · {owner.tf} ↗
              </Link>
            )}
            {last.position != null && <Link to={traceLink(last)}>Position #{last.position} ↗</Link>}
            <Link to={ethLink('chart', data.tf, last.scanner)}>Inspect chart ↗</Link>
          </div>
        )}
      </section>
      <section aria-label="Portfolio activity">
        <div className="agent-caption">
          <h2>{data.tf} exposure and fills</h2>
          <small>{data.scanner ? focus(data.scanner) : 'All assigned scanners'}</small>
        </div>
        <div className="agent-grid portfolio-grid">
          {data.roles
            .filter((r) => ['EXIT', 'JOURNAL'].includes(r.role))
            .map((r) => (
              <Role key={r.role} r={r} />
            ))}
        </div>
        {latest && (
          <div className="agent-last">
            <b>
              {latest.signal === last?.id ? 'Matched fill' : 'Separate signal'} #{latest.signal}
            </b>
            <span>
              {focus(latest.scanner)} · {latest.tf} · {latest.fill.reason} · {latest.fill.qty} @ $
              {fmtRecordedPrice(latest.fill.price)}
            </span>
            <Link to={ethLink('journal', latest.tf, latest.scanner) + '&status=all&trade=' + latest.position}>
              Position #{latest.position} ↗
            </Link>
          </div>
        )}
      </section>
      <Comparison board={data} />
      <History key={data.tf + '/' + data.scanner} board={data} />
      <section aria-label="Market observations">
        <div className="agent-caption">
          <h2>Live observations</h2>
          <small>Crossings are provisional · Flow and depth cover ETHUSD</small>
        </div>
        <div className="agent-grid">
          {data.roles.slice(0, 5).map((r) => (
            <Role key={r.role} r={r} />
          ))}
        </div>
      </section>
    </div>
  )
}

export default function EthAgents({ tf }: { tf: string }) {
  const [params] = useSearchParams()
  const scanner = focusId(params)
  const now = useNow(1000)
  const query = useQuery({
    queryKey: ['eth-paper', 'agents', tf, scanner],
    queryFn: async ({ signal }) => {
      const start = Date.now()
      const data = await api.ethAgents(tf, scanner, signal)
      if (
        data.symbol !== 'ETHUSD' ||
        data.mode !== 'paper' ||
        data.tf !== tf ||
        data.scanner !== (scanner ?? null) ||
        data.roles.length !== 10 ||
        new Set(data.roles.map((r) => r.role)).size !== 10 ||
        !Number.isSafeInteger(data.at) ||
        data.decisions.some((d) => d.tf !== tf || (scanner && d.scanner !== scanner)) ||
        (data.latestFill &&
          (data.latestFill.tf !== tf || (scanner && data.latestFill.scanner !== scanner))) ||
        !data.servedAt ||
        !Number.isSafeInteger(data.servedAt) ||
        data.servedAt < data.at
      )
        throw Error('Invalid ETH agent snapshot')
      return { data, expires: start + 5000 - (data.servedAt - data.at) }
    },
    retry: false,
    refetchInterval: 2000,
    gcTime: 30000,
    staleTime: 0,
  })
  if (query.isSuccess && query.data.expires > Math.max(query.dataUpdatedAt, now))
    return <Board data={query.data.data} />
  return (
    <section className="panel agent-controls" role="status">
      <span>
        {query.isError
          ? query.error.message
          : query.isLoading
            ? 'Connecting ETH agents…'
            : 'Snapshot expired · waiting for the next observation'}
      </span>
      {scanner && <Link to={ethLink('agents', tf)}>All assigned scanners</Link>}
    </section>
  )
}
