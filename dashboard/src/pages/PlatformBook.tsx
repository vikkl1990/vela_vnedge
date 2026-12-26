import { useEffect } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { combined, deskName, useBook } from '../lib/platformBook'
import {
  Callout,
  DataTable,
  Pill,
  QueryState,
  Section,
  SidePill,
  Stat,
  StatGrid,
  Time,
} from '../components/kit'
import { fmtMoney, fmtPct, fmtPnlUsd, fmtRecordedPrice } from '../lib/format'
import { useNow } from '../lib/useNow'
import {
  BOOK_DESKS,
  istDate,
  type BookDesk,
  type BookTrade,
  type PlatformBook as Book,
} from '../../../shared/platformBook'
import '../styles/pages/platformBook.css'

const DAY = 86_400_000
const deskHome: Record<BookDesk, string> = {
  eth: '/eth-scalping',
  meme: '/desks/meme',
  solana: '/desks/solana',
  trend: '/desks/trend',
}
const periods = [
  ['today', 'Today'],
  ['yesterday', 'Yesterday'],
  ['7d', 'Last 7 days'],
  ['30d', 'Last 30 days'],
  ['custom', 'Custom dates'],
] as const
type Period = (typeof periods)[number][0]

/** All dates are IST calendar days, the same boundary every desk closes its day on. */
function range(params: URLSearchParams, now: number) {
  const today = istDate(now)
  const known = periods.find(([k]) => k === params.get('period'))?.[0]
  const period: Period = known ?? (params.get('from') ? 'custom' : 'today')
  const back = (days: number) => istDate(now - days * DAY)
  if (period === 'yesterday') return { period, from: back(1), to: back(1) }
  if (period === '7d') return { period, from: back(6), to: today }
  if (period === '30d') return { period, from: back(29), to: today }
  if (period === 'custom') {
    const from = params.get('from') || today
    const to = params.get('to') || from
    return { period, from, to: to < from ? from : to }
  }
  return { period, from: today, to: today }
}

function tradeLink(t: BookTrade) {
  if (t.desk !== 'eth') return deskHome[t.desk]
  return (
    '/eth-scalping/journal?' +
    new URLSearchParams({ book: 'paper', status: 'all', ...(t.tf ? { tf: t.tf } : {}), trade: t.id })
  )
}

function Filters({ view, strategies }: { view: 'journal' | 'performance'; strategies: string[] }) {
  const [params, setParams] = useSearchParams()
  const now = useNow(60_000)
  const { period, from, to } = range(params, now)
  const set = (values: Record<string, string>) => {
    const next = new URLSearchParams(params)
    for (const [k, v] of Object.entries(values)) {
      if (v) next.set(k, v)
      else next.delete(k)
    }
    setParams(next, { replace: true })
  }
  return (
    <div className="pb-filters">
      <label>
        Period
        <select
          className="select"
          aria-label="Period"
          value={period}
          onChange={(e) =>
            set(
              e.target.value === 'custom'
                ? { period: 'custom', from, to }
                : { period: e.target.value, from: '', to: '' },
            )
          }
        >
          {periods.map(([k, label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {period === 'custom' && (
        <>
          <label>
            From
            <input
              className="input"
              type="date"
              aria-label="From date"
              value={from}
              max={istDate(now)}
              onChange={(e) => set({ from: e.target.value })}
            />
          </label>
          <label>
            To
            <input
              className="input"
              type="date"
              aria-label="To date"
              value={to}
              min={from}
              max={istDate(now)}
              onChange={(e) => set({ to: e.target.value })}
            />
          </label>
        </>
      )}
      <label>
        Desk
        <select
          className="select"
          aria-label="Desk"
          value={params.get('desk') ?? ''}
          onChange={(e) => set({ desk: e.target.value, strategy: '' })}
        >
          <option value="">All desks</option>
          {BOOK_DESKS.map((d) => (
            <option key={d} value={d}>
              {deskName[d]}
            </option>
          ))}
        </select>
      </label>
      {view === 'journal' && (
        <label>
          Strategy
          <select
            className="select"
            aria-label="Strategy"
            value={params.get('strategy') ?? ''}
            onChange={(e) => set({ strategy: e.target.value })}
          >
            <option value="">All strategies</option>
            {strategies.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
      )}
      <span className="small muted">
        {from === to ? from : from + ' to ' + to} · IST days · USDC counted as USD
      </span>
    </div>
  )
}

function Totals({ book }: { book: Book }) {
  const all = combined(book.desks)
  return (
    <>
      <StatGrid min={150}>
        <Stat
          label={'Net after fees' + (book.desks.length > 1 ? ' · all desks' : '')}
          value={fmtPnlUsd(all.net)}
          sub={all.missing.length ? 'Without ' + all.missing.join(', ') : undefined}
        />
        <Stat
          label="Closed trades"
          value={all.closed}
          sub={`${all.wins} won · ${all.closed - all.wins} not`}
        />
        <Stat label="Win rate" value={all.winRate === null ? '—' : fmtPct(all.winRate)} />
        <Stat label="Fees" value={'$' + fmtMoney(all.fees, 4)} sub="Solana: network fees only" />
      </StatGrid>
      <div className="pb-desks">
        {book.desks.map((d) => (
          <Link key={d.desk} to={deskHome[d.desk]} className={d.ok ? '' : 'is-missing'}>
            <b>{deskName[d.desk]}</b>
            {d.ok ? (
              <>
                <span className={d.net > 0 ? 'gain' : d.net < 0 ? 'loss' : ''}>{fmtPnlUsd(d.net)}</span>
                <small>
                  {d.closed} closed · {d.wins} won{d.currency === 'USDC' ? ' · USDC' : ''}
                  {d.pending ? ` · ${d.pending} awaiting accounting` : ''}
                </small>
                <small>as of {d.at ? <Time t={d.at} /> : '—'}</small>
              </>
            ) : (
              <small>Unavailable · not in the totals</small>
            )}
          </Link>
        ))}
      </div>
      {all.missing.length > 0 && (
        <Callout tone="warn">
          {all.missing.join(' and ')} could not be read. The totals above leave{' '}
          {all.missing.length > 1 ? 'them' : 'it'} out; they are not zero.
        </Callout>
      )}
    </>
  )
}

function Journal({ book, from }: { book: Book; from: string }) {
  const short = book.desks.filter((d) => d.ok && d.tradesFrom !== null && istDate(d.tradesFrom) > from)
  return (
    <Section title="Closed trades" hint="Newest first · times in IST">
      {short.map((d) => (
        <Callout key={d.desk} tone="info">
          {deskName[d.desk]} trades are listed from {istDate(d.tradesFrom!)}. Its day totals above cover the
          whole period.
        </Callout>
      ))}
      {book.total > book.trades.length && (
        <Callout tone="info">
          Showing the latest {book.trades.length} of {book.total} trades. Narrow the period, desk or strategy
          to see the rest.
        </Callout>
      )}
      <DataTable
        rows={book.trades}
        rowKey={(t) => t.desk + '/' + t.id}
        filterKey={book.from + book.to + book.total}
        pageSize={25}
        cardBreakpoint={920}
        emptyLabel="No closed trades in this period."
        columns={[
          { key: 'desk', header: 'Desk', render: (t) => <Pill tone="neutral">{deskName[t.desk]}</Pill> },
          {
            key: 'market',
            header: 'Market · strategy',
            render: (t) => (
              <>
                <b>{t.market}</b>
                <div className="small muted">
                  {t.strategy}
                  {t.tf ? ' · ' + t.tf : ''}
                </div>
              </>
            ),
          },
          { key: 'side', header: 'Side', render: (t) => <SidePill side={t.side} /> },
          {
            key: 'entry',
            header: 'Entry',
            render: (t) => (
              <>
                <Time t={t.entryAt} mode="datetime" />
                <div className="small muted">
                  {t.entryPrice === null ? '—' : fmtRecordedPrice(t.entryPrice)}
                </div>
              </>
            ),
          },
          {
            key: 'exit',
            header: 'Exit',
            render: (t) => (
              <>
                <Time t={t.exitAt} mode="datetime" />
                <div className="small muted">
                  {t.exitPrice === null ? '' : fmtRecordedPrice(t.exitPrice) + ' · '}
                  {t.reason || '—'}
                </div>
              </>
            ),
          },
          {
            key: 'fees',
            header: 'Fees',
            align: 'right',
            render: (t) => (t.fees === null ? '—' : '$' + fmtMoney(t.fees, 4)),
          },
          {
            key: 'net',
            header: 'Net',
            align: 'right',
            render: (t) => (
              <span className={t.net > 0 ? 'gain' : t.net < 0 ? 'loss' : ''}>{fmtPnlUsd(t.net)}</span>
            ),
          },
          {
            key: 'r',
            header: 'R',
            align: 'right',
            render: (t) => (t.r === null ? '—' : (t.r > 0 ? '+' : '') + t.r.toFixed(2)),
          },
          {
            key: 'open',
            header: '',
            render: (t) => <Link to={tradeLink(t)}>{t.desk === 'eth' ? 'Trade #' + t.id : 'Desk'} ↗</Link>,
          },
        ]}
      />
    </Section>
  )
}

function Performance({ book }: { book: Book }) {
  const dates = [...new Set(book.days.map((d) => d.date))].sort().reverse()
  const cell = (date: string, desk: BookDesk) => book.days.find((d) => d.date === date && d.desk === desk)
  const shown = book.desks.map((d) => d.desk)
  const ranked = [...book.strategies].sort((a, b) => b.net - a.net)
  return (
    <>
      <Section
        title="By day"
        hint="Net after fees · closed trades · a trade counts on the day its last leg closed"
      >
        <div className="table-wrap">
          <table className="pb-grid">
            <thead>
              <tr>
                <th>IST day</th>
                {shown.map((d) => (
                  <th key={d}>{deskName[d]}</th>
                ))}
                {shown.length > 1 && <th>All desks</th>}
              </tr>
            </thead>
            <tbody>
              {dates.map((date) => {
                const cells = shown.map((d) => cell(date, d))
                const net = cells.reduce((n, c) => n + (c?.net ?? 0), 0)
                const closed = cells.reduce((n, c) => n + (c?.closed ?? 0), 0)
                return (
                  <tr key={date}>
                    <th scope="row">{date}</th>
                    {cells.map((c, i) => (
                      <td key={shown[i]}>
                        {c ? (
                          <>
                            <span className={c.net > 0 ? 'gain' : c.net < 0 ? 'loss' : ''}>
                              {fmtPnlUsd(c.net)}
                            </span>
                            <small>{c.closed} closed</small>
                          </>
                        ) : book.desks[i].ok ? (
                          <small>No closed trades</small>
                        ) : (
                          <small>Unavailable</small>
                        )}
                      </td>
                    ))}
                    {shown.length > 1 && (
                      <td>
                        <span className={net > 0 ? 'gain' : net < 0 ? 'loss' : ''}>{fmtPnlUsd(net)}</span>
                        <small>{closed} closed</small>
                      </td>
                    )}
                  </tr>
                )
              })}
              {!dates.length && (
                <tr>
                  <td colSpan={shown.length + 2}>No closed trades in this period.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Section>
      <Section title="By strategy" hint="Every desk, best to worst by net after fees">
        <DataTable
          rows={ranked}
          rowKey={(s) => [s.desk, s.strategy, s.tf].join('/')}
          filterKey={book.from + book.to}
          pageSize={25}
          cardBreakpoint={760}
          emptyLabel="No closed trades in this period."
          columns={[
            { key: 'desk', header: 'Desk', render: (s) => <Pill tone="neutral">{deskName[s.desk]}</Pill> },
            {
              key: 'strategy',
              header: 'Strategy',
              render: (s) => (
                <Link
                  to={
                    '/book/journal?' +
                    new URLSearchParams({
                      period: 'custom',
                      from: book.from,
                      to: book.to,
                      desk: s.desk,
                      strategy: s.strategy,
                    })
                  }
                >
                  {s.strategy}
                </Link>
              ),
            },
            { key: 'tf', header: 'Frame', render: (s) => s.tf ?? '—' },
            { key: 'closed', header: 'Closed', align: 'right', render: (s) => s.closed },
            {
              key: 'wr',
              header: 'Win rate',
              align: 'right',
              render: (s) => fmtPct((100 * s.wins) / s.closed),
            },
            {
              key: 'net',
              header: 'Net',
              align: 'right',
              render: (s) => (
                <span className={s.net > 0 ? 'gain' : s.net < 0 ? 'loss' : ''}>{fmtPnlUsd(s.net)}</span>
              ),
            },
            { key: 'fees', header: 'Fees', align: 'right', render: (s) => '$' + fmtMoney(s.fees, 4) },
            {
              key: 'r',
              header: 'Sum R',
              align: 'right',
              render: (s) => (s.sumR === null ? '—' : (s.sumR > 0 ? '+' : '') + s.sumR.toFixed(2)),
            },
          ]}
        />
      </Section>
    </>
  )
}

export default function PlatformBook({ view }: { view: 'journal' | 'performance' }) {
  const [params] = useSearchParams()
  const now = useNow(60_000)
  const { from, to } = range(params, now)
  const desk = params.get('desk') || undefined
  const strategy = (view === 'journal' && params.get('strategy')) || undefined
  const q = useBook({ from, to, desk, strategy, limit: 500 })
  const title = view === 'journal' ? 'Trade journal' : 'Performance'
  useEffect(() => {
    document.title = title + ' · all desks · VN EDGE'
  }, [title])
  const strategies = [...new Set((q.data?.strategies ?? []).map((s) => s.strategy))].sort()
  if (strategy && !strategies.includes(strategy)) strategies.unshift(strategy)
  return (
    <main className="pb eth-only-main">
      <div className="pb-body">
        <div className="pb-head">
          <div>
            <h1>{title}</h1>
            <p>
              One book for the ETH, Meme, Solana and Trend Paper desks. Read-only; each desk keeps its own
              account.
            </p>
          </div>
          <nav aria-label="Book views">
            <Link to={'/book/journal?' + params} aria-current={view === 'journal' ? 'page' : undefined}>
              Journal
            </Link>
            <Link
              to={'/book/performance?' + params}
              aria-current={view === 'performance' ? 'page' : undefined}
            >
              Performance
            </Link>
          </nav>
        </div>
        <Filters view={view} strategies={strategies} />
        <QueryState {...q} data={q.data} onRetry={() => q.refetch()}>
          {(book) => (
            <div className="stack">
              <Totals book={book} />
              {view === 'journal' ? <Journal book={book} from={from} /> : <Performance book={book} />}
            </div>
          )}
        </QueryState>
      </div>
    </main>
  )
}
