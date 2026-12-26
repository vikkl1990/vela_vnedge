import { useEffect } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { TrendRow, TrendView } from '../../../shared/trend'
import { api } from '../api/client'
import { DataTable, Pill, Section, Stat, StatGrid, Time } from '../components/kit'
import { fmtPct, fmtPnlUsd, fmtUsd } from '../lib/format'
import { useNow } from '../lib/useNow'
import { trendDistance, trendState } from '../lib/trendDesk'
import '../styles/pages/trendDesk.css'

/** Prices span five orders of magnitude across the ten coins, so show significant digits. */
const price = (v: number | null | undefined) =>
  v == null
    ? '–'
    : v >= 100
      ? v.toLocaleString('en-US', { maximumFractionDigits: 2 })
      : String(+v.toPrecision(5))
const day = (ms: number) => new Date(ms + 19_800_000).toISOString().slice(0, 16).replace('T', ' ') + ' IST'

/** The daily breakout Paper desk. Read-only: the desk runs as its own service and takes no commands from here. */
export default function TrendDesk() {
  useEffect(() => {
    document.title = 'Trend Paper · VN EDGE'
  }, [])
  const q = useQuery({
    queryKey: ['trend-paper'],
    queryFn: ({ signal }) => api.deskTrend(signal),
    refetchInterval: 5000,
    retry: false,
  })
  const v = q.data
  const now = useNow(5000)
  const stale = q.isError || (!!v && now - v.at > 30_000)
  return (
    <main className="main eth-only-main trend-desk">
      <header className="trend-head">
        <div>
          <h1>Trend Paper</h1>
          <p>
            Daily breakout on ten Delta India perpetuals. Buys a break of the 55-day high, sells a break of
            the 55-day low, exits on the opposite 20-day level or a stop two daily ranges away. One position
            per coin, a tenth of the balance each, no leverage.
          </p>
        </div>
        <Pill tone={stale ? 'warn' : 'ok'}>
          {q.isPending ? 'Loading' : stale ? 'Service not reporting' : 'Paper · running'}
        </Pill>
      </header>
      {q.isError && !v && (
        <p role="alert" className="trend-note">
          The Trend Paper service is not reporting. Nothing is shown until it publishes a current view.
        </p>
      )}
      {v && <Desk v={v} />}
    </main>
  )
}

function Desk({ v }: { v: TrendView }) {
  const open = v.positions.length
  return (
    <>
      <StatGrid min={170}>
        <Stat label="Balance" value={fmtUsd(v.balance)} sub={`Started at ${fmtUsd(v.initialEquity)}`} />
        <Stat
          label="Equity at the quote"
          value={v.equity == null ? '–' : fmtUsd(v.equity)}
          sub={v.equity == null ? 'A quote is missing' : `${open} open`}
        />
        <Stat label="Closed trades" value={v.closed} sub={v.closed ? `${v.wins} won` : 'None yet'} />
        <Stat label="Net after fees and funding" value={fmtPnlUsd(v.net)} />
      </StatGrid>
      <p className="trend-note">
        Evidence so far is a backtest, not a track record: on daily candles from February 2024 to December
        2026 this rule was positive after costs on 8 of 10 coins, but the result is not statistically proven.
        This desk exists to collect live Paper evidence. Updated <Time t={v.at} />.
        {v.errors.length > 0 && <> Data retries: {v.errors.join(' · ')}.</>}
      </p>
      <Section
        variant="panel"
        pad={false}
        title="Coins"
        hint="Levels from closed UTC days · quote from Delta India"
      >
        <DataTable<TrendRow>
          rows={v.rows}
          rowKey={(r) => r.symbol}
          pageSize={0}
          cardBreakpoint={900}
          columns={[
            { key: 'symbol', header: 'Coin', render: (r) => <b>{r.symbol}</b>, mobile: 'primary' },
            {
              key: 'bid',
              header: 'Bid / ask',
              numeric: true,
              render: (r) => `${price(r.bid)} / ${price(r.ask)}`,
            },
            {
              key: 'entry',
              header: '55-day low / high',
              numeric: true,
              mobile: 'detail',
              render: (r) => (r.levels ? `${price(r.levels.entryLow)} / ${price(r.levels.entryHigh)}` : '–'),
            },
            {
              key: 'exit',
              header: '20-day low / high',
              numeric: true,
              mobile: 'detail',
              render: (r) => (r.levels ? `${price(r.levels.exitLow)} / ${price(r.levels.exitHigh)}` : '–'),
            },
            {
              key: 'n',
              header: 'Daily range (N)',
              numeric: true,
              mobile: 'detail',
              render: (r) => price(r.levels?.n),
            },
            {
              key: 'distance',
              header: 'To nearest breakout',
              numeric: true,
              render: (r) => {
                const d = trendDistance(r)
                return d ? `${fmtPct(d.pct, 1)} ${d.side === 'long' ? 'up' : 'down'}` : '–'
              },
            },
            {
              key: 'state',
              header: 'State',
              mobile: 'primary',
              render: (r) => {
                const s = trendState(r, v.positions)
                return <Pill tone={s.tone}>{s.label}</Pill>
              },
            },
          ]}
        />
      </Section>
      <Section
        variant="panel"
        pad={false}
        title="Open positions"
        hint="Marked at the side an exit would fill"
      >
        <DataTable
          rows={v.positions}
          rowKey={(p) => String(p.id)}
          pageSize={0}
          emptyLabel="No open positions. Every coin is inside its 55-day range."
          columns={[
            { key: 'symbol', header: 'Coin', render: (p) => <b>{p.symbol}</b>, mobile: 'primary' },
            {
              key: 'side',
              header: 'Side',
              render: (p) => <Pill tone={p.side === 'long' ? 'ok' : 'danger'}>{p.side}</Pill>,
              mobile: 'primary',
            },
            { key: 'entry', header: 'Entry', numeric: true, render: (p) => price(p.entryPrice) },
            { key: 'at', header: 'Opened', render: (p) => day(p.entryAt), mobile: 'detail' },
            { key: 'stop', header: 'Stop', numeric: true, render: (p) => price(p.stop) },
            { key: 'mark', header: 'Mark', numeric: true, render: (p) => price(p.mark) },
            {
              key: 'notional',
              header: 'Notional',
              numeric: true,
              mobile: 'detail',
              render: (p) => fmtUsd(p.qty * p.contractValue * p.entryPrice),
            },
            {
              key: 'costs',
              header: 'Fees / funding',
              numeric: true,
              mobile: 'detail',
              render: (p) => `${fmtUsd(p.fees, 3)} / ${fmtUsd(p.funding, 3)}`,
            },
            { key: 'pnl', header: 'Unrealized', numeric: true, render: (p) => fmtPnlUsd(p.unrealized) },
          ]}
        />
      </Section>
      <Section
        variant="panel"
        pad={false}
        title="Closed trades"
        hint={`Latest ${v.trades.length} of ${v.closed}`}
      >
        <DataTable
          rows={v.trades}
          rowKey={(t) => String(t.id)}
          pageSize={20}
          emptyLabel="No closed trades yet. Trades on daily levels are rare: expect a handful per coin per year."
          columns={[
            { key: 'symbol', header: 'Coin', render: (t) => <b>{t.symbol}</b>, mobile: 'primary' },
            { key: 'side', header: 'Side', render: (t) => t.side },
            {
              key: 'in',
              header: 'Entry',
              numeric: true,
              render: (t) => price(t.entryPrice),
              mobile: 'detail',
            },
            {
              key: 'out',
              header: 'Exit',
              numeric: true,
              render: (t) => price(t.exitPrice),
              mobile: 'detail',
            },
            { key: 'opened', header: 'Opened', render: (t) => day(t.entryAt), mobile: 'detail' },
            { key: 'closed', header: 'Closed', render: (t) => day(t.exitAt) },
            {
              key: 'reason',
              header: 'Exit rule',
              render: (t) => (t.reason === 'stop' ? 'Stop (2N)' : '20-day level'),
            },
            {
              key: 'costs',
              header: 'Fees / funding',
              numeric: true,
              mobile: 'detail',
              render: (t) => `${fmtUsd(t.fees, 3)} / ${fmtUsd(t.funding, 3)}`,
            },
            { key: 'net', header: 'Net', numeric: true, render: (t) => fmtPnlUsd(t.net), mobile: 'primary' },
          ]}
        />
      </Section>
    </>
  )
}
