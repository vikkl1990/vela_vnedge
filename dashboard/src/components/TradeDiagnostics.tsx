import { useState } from 'react'
import { istDate } from '../../../shared/platformBook'
import { useQuery } from '@tanstack/react-query'
import type { TradeDiagnostics } from '../../../shared/tradeDiagnostics'
import { api } from '../api/client'
import { DataTable, QueryState, Section, Toolbar } from './kit'
import { fmtPnlUsd } from '../lib/format'

export function TradeDiagnosticsPanel() {
  const [date, setDate] = useState(() => istDate(Date.now()))
  const from = Date.parse(date + 'T00:00:00+05:30')
  const q = useQuery({
    queryKey: ['trade-diagnostics', date],
    queryFn: () => api.tradeDiagnostics(from, from + 86400000),
    enabled: Number.isFinite(from),
    refetchInterval: 60000,
  })
  return (
    <Section
      title="Why trades lost"
      hint="Paper account · exits on the selected IST day. Each policy is kept separate."
    >
      <Toolbar>
        <label>
          Trading day (IST){' '}
          <input
            type="date"
            value={date}
            onChange={(e) => {
              if (e.target.value) setDate(e.target.value)
            }}
          />
        </label>
      </Toolbar>
      <QueryState {...q} data={q.data} onRetry={() => q.refetch()}>
        {(report) => <TradeDiagnosticsTable report={report} />}
      </QueryState>
    </Section>
  )
}

export function TradeDiagnosticsTable({ report }: { report: TradeDiagnostics }) {
  return (
    <>
      {report.truncated && (
        <p role="alert">Report capped at 5,000 closes. Narrow the interval before comparing results.</p>
      )}
      <DataTable
        rows={report.groups}
        rowKey={(g) => g.key}
        pageSize={10}
        cardBreakpoint={1050}
        caption="Loss causes by scanner and timeframe"
        emptyLabel="No closed paper trades in this interval."
        columns={[
          {
            key: 'cell',
            header: 'Scanner / market / timeframe',
            render: (g) => (
              <>
                <b>{g.scanner}</b>
                <div className="small muted">
                  {g.symbol} · {g.tf} · policy {g.policyId?.slice(0, 10) ?? 'unknown'}
                </div>
              </>
            ),
          },
          { key: 'net', header: 'Closes / net', render: (g) => `${g.closed} / ${fmtPnlUsd(g.net)}` },
          {
            key: 'stops',
            header: 'SLs / below +0.5R / never green',
            render: (g) => `${g.stops} / ${g.stopBelowHalfR} / ${g.stopsNeverGreen}`,
          },
          {
            key: 'execution',
            header: 'Beyond recorded stop',
            render: (g) =>
              g.stopExecutionMeasured ? (
                <>
                  {fmtPnlUsd(g.stopExecutionCost)}
                  <div className="small muted">
                    {g.stopExecutionMeasured} measured · positive = extra loss
                  </div>
                  <details>
                    <summary>Execution breakdown</summary>
                    <p>
                      Past stop at trigger: {fmtPnlUsd(g.stopTriggerOvershoot)}; trigger to fill:{' '}
                      {fmtPnlUsd(g.stopAfterTriggerCost)}.
                    </p>
                  </details>
                </>
              ) : (
                'Unavailable'
              ),
          },
          {
            key: 'entry',
            header: 'Entry concerns',
            render: (g) => (
              <>
                {g.entriesOverFiveMinutes} filled after 5 min
                <div>{g.modeledMakerEntries} modeled maker fills</div>
              </>
            ),
          },
          {
            key: 'review',
            header: 'Prospective entry checks',
            render: (g) => (
              <>
                {g.reviews} recorded
                <details>
                  <summary>Compare wait and invalidation hypotheses</summary>
                  {[
                    ...g.waits.map((w) => ({ ...w, label: `Wait ≤ ${w.seconds / 60} min` })),
                    { ...g.invalidation, label: 'Signal extreme held on minute closes' },
                  ].map((w) => (
                    <p key={w.label}>
                      {w.label}: {w.controls} controls; {w.losersAvoided} losers avoided / {w.winnersBlocked}{' '}
                      winners blocked; discovery Δ {fmtPnlUsd(w.discoveryDelta)}
                    </p>
                  ))}
                </details>
              </>
            ),
          },
        ]}
      />
      <p className="small muted">
        Peak R uses recorded price movement, before full closing costs. Missing peaks are unknown. Stop cost
        compares full stop exits with the recorded stop; it includes price movement and spread/depth, not just
        delay. Entry comparisons are discovery only: skipped trades use zero P&amp;L and freed capital is not
        simulated. Modeled maker fills do not prove executable profit. These observations cannot enable a
        strategy.
      </p>
    </>
  )
}
