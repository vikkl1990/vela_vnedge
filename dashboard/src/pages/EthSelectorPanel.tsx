import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { SelectorBand } from '../../../shared/ethSelector'
import { api } from '../api/client'
import { DataTable, QueryState, Section, Time } from '../components/kit'
import { fmtPct, fmtPnlUsd } from '../lib/format'

const columns = [
  { key: 'label', header: 'Signals where', render: (b: SelectorBand) => b.label, mobile: 'primary' as const },
  { key: 'signals', header: 'Signals', numeric: true, render: (b: SelectorBand) => b.signals },
  { key: 'opened', header: 'Taken', numeric: true, render: (b: SelectorBand) => b.opened },
  {
    key: 'closed',
    header: 'Closed',
    numeric: true,
    render: (b: SelectorBand) => b.closed,
    mobile: 'detail' as const,
  },
  {
    key: 'win',
    header: 'Win rate',
    numeric: true,
    mobile: 'detail' as const,
    render: (b: SelectorBand) => (b.closed ? fmtPct((100 * b.wins) / b.closed, 0) : '–'),
  },
  {
    key: 'net',
    header: 'Net after fees',
    numeric: true,
    render: (b: SelectorBand) => (b.closed ? fmtPnlUsd(b.net) : '–'),
  },
  {
    key: 'skipped',
    header: 'Not taken: target / stop',
    numeric: true,
    mobile: 'detail' as const,
    render: (b: SelectorBand) => (b.skipped.resolved ? `${b.skipped.targets} / ${b.skipped.stops}` : '–'),
  },
  {
    key: 'skippedR',
    header: 'Not taken: average',
    numeric: true,
    mobile: 'detail' as const,
    render: (b: SelectorBand) =>
      b.skipped.resolved ? `${(b.skipped.sumR / b.skipped.resolved).toFixed(2)}R` : '–',
  },
  {
    key: 'per',
    header: 'Per trade',
    numeric: true,
    mobile: 'detail' as const,
    render: (b: SelectorBand) => (b.closed ? fmtPnlUsd(b.net / b.closed) : '–'),
  },
]

/**
 * The record-only selector (decision 372): how the desk's own trades went, grouped by the score each
 * signal had when it arrived. Nothing is admitted or refused on these scores.
 */
export function EthSelectorPanel() {
  const [days, setDays] = useState(7)
  const q = useQuery({
    queryKey: ['eth-paper', 'selector', days],
    queryFn: () => api.ethSelector(days),
    refetchInterval: 60_000,
    retry: false,
  })
  return (
    <Section
      variant="panel"
      title="Selector · record only"
      hint="Each entry signal is scored when it arrives. The desk does not act on the score."
      actions={
        <label className="field-inline">
          <span className="chips-label">Period</span>
          <select
            className="select"
            aria-label="Selector period"
            value={days}
            onChange={(e) => setDays(+e.target.value)}
          >
            <option value={1}>Last 24 hours</option>
            <option value={7}>Last 7 days</option>
            <option value={30}>Last 30 days</option>
          </select>
        </label>
      }
    >
      <QueryState {...q} data={q.data} onRetry={() => q.refetch()}>
        {(r) => (
          <div className="stack">
            <p className="muted small">
              {r.since ? (
                <>
                  Recording since <Time t={r.since} mode="datetime" />.
                </>
              ) : (
                'No signal has been scored yet.'
              )}{' '}
              "Taken" counts signals the desk turned into a position; net and win rate cover those that have
              closed. The "not taken" columns follow refused signals for up to four hours from the signal's
              own price to its stop or first target, in units of risk after fees. They are a reference: a
              refused order was never filled.
            </p>
            <h3 className="eth-selector-title">Candidate rule under forward test</h3>
            <DataTable
              rows={[r.candidate]}
              rowKey={(b) => b.key}
              pageSize={0}
              caption="Candidate rule under forward test"
              columns={columns}
            />
            <h3 className="eth-selector-title">By agreement among other scanners in the last 15 minutes</h3>
            <DataTable
              rows={r.agreement}
              rowKey={(b) => b.key}
              pageSize={0}
              caption="By agreement among other scanners in the last 15 minutes"
              columns={columns}
            />
            <h3 className="eth-selector-title">By alignment with the hourly trend</h3>
            <DataTable
              rows={r.trend}
              rowKey={(b) => b.key}
              pageSize={0}
              caption="By alignment with the hourly trend"
              columns={columns}
            />
            <h3 className="eth-selector-title">By reward to the first target after costs</h3>
            <DataTable
              rows={r.reward}
              rowKey={(b) => b.key}
              pageSize={0}
              caption="By reward to the first target after costs"
              columns={columns}
            />
          </div>
        )}
      </QueryState>
    </Section>
  )
}
