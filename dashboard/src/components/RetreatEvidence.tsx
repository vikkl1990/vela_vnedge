import { fmtPnlUsd } from '../lib/format'
import { useQuery } from '@tanstack/react-query'
import { api } from '../api/client'
import { QueryState } from './kit'
import { useState } from 'react'
import type { RetreatEvidenceView } from '../api/tradeMonitor'
import { DataTable, Section, Toolbar } from './kit'
const r = (n: number) => `${n >= 0 ? '+' : ''}${n.toFixed(2)}R`
export function RetreatEvidencePanel() {
  const [search, setSearch] = useState(''),
    [query, setQuery] = useState(''),
    [book, setBook] = useState('all'),
    [tf, setTf] = useState('all'),
    [page, setPage] = useState(1)
  const params = new URLSearchParams({
    page: String(page),
    pageSize: '10',
    ...(query ? { search: query } : {}),
    ...(book !== 'all' ? { book } : {}),
    ...(tf !== 'all' ? { tf } : {}),
  })
  const q = useQuery({
    queryKey: ['retreat-evidence', params.toString()],
    queryFn: () => api.retreatEvidence(params),
    refetchInterval: 30000,
  })
  return (
    <QueryState {...q} data={q.data} onRetry={() => q.refetch()}>
      {(report) => (
        <RetreatEvidence
          report={report}
          search={search}
          setSearch={setSearch}
          book={book}
          setBook={(v) => {
            setBook(v)
            setPage(1)
          }}
          tf={tf}
          setTf={(v) => {
            setTf(v)
            setPage(1)
          }}
          page={page}
          setPage={setPage}
          apply={() => {
            setQuery(search)
            setPage(1)
          }}
        />
      )}
    </QueryState>
  )
}
export function RetreatEvidence({
  report,
  search,
  setSearch,
  book,
  setBook,
  tf,
  setTf,
  page,
  setPage,
  apply,
}: {
  report: RetreatEvidenceView
  search: string
  setSearch: (s: string) => void
  book: string
  setBook: (s: string) => void
  tf: string
  setTf: (s: string) => void
  page: number
  setPage: (n: number) => void
  apply: () => void
}) {
  const rows = report.groups
  return (
    <Section
      title="Retreat guard evidence"
      hint="Scanner × timeframe × market × frozen policy · no automatic trading changes"
    >
      <p className="small muted">{report.note}</p>
      <Toolbar>
        <label>
          Find scanner or pair{' '}
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Scanner or pair" />
        </label>
        <button type="button" onClick={apply}>
          Search evidence
        </button>
        <label>
          Control book{' '}
          <select aria-label="Control book" value={book} onChange={(e) => setBook(e.target.value)}>
            <option value="all">All books</option>
            <option value="0">Paper</option>
            <option value="2">Shadow</option>
          </select>
        </label>
        <label>
          Timeframe{' '}
          <select aria-label="Timeframe" value={tf} onChange={(e) => setTf(e.target.value)}>
            <option value="all">All timeframes</option>
            {['1m', '5m', '15m', '30m', '1h', '4h', '1d'].map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </label>
      </Toolbar>
      {report.truncated && (
        <p role="alert">A cohort exceeded the report limit. Its review screen remains blocked.</p>
      )}
      <DataTable
        rows={rows}
        rowKey={(g) => g.key}
        caption="Retreat guard by scanner and timeframe"
        pageSize={10}
        filterKey={`${search}:${book}:${tf}`}
        emptyLabel="Waiting for prospective controls. Existing positions and missed market observations are not backfilled."
        columns={[
          {
            key: 'cell',
            header: 'Scanner / pair / TF',
            render: (g) => (
              <>
                <b>{g.scanner}</b>
                <div>
                  {g.symbol} · {g.tf} · {g.book === 0 ? 'paper' : 'shadow'}
                </div>
                <small title={`${g.rule}\n${g.policyId}`}>
                  {g.rule.includes('scanner-profit-retreat-guard-35-')
                    ? 'Retreat +0.35R net'
                    : g.rule.includes('scanner-profit-retreat-guard-25-')
                      ? 'Retreat +0.25R net'
                      : g.rule.includes('scanner-profit-retreat-guard-v')
                        ? 'Retreat +0.15R net'
                        : g.rule.split(':')[0]}{' '}
                  · {g.policyId.slice(0, 8)}
                </small>
              </>
            ),
          },
          {
            key: 'coverage',
            header: 'Verified / closed',
            render: (g) =>
              `${g.assessment.controls} / ${g.closed} (${(g.assessment.coverage * 100).toFixed(0)}%)`,
          },
          {
            key: 'profit',
            header: 'Verified Δ profit / stress',
            render: (g) =>
              g.assessment.controls
                ? g.book === 0
                  ? `${fmtPnlUsd(g.assessment.candidateNet - g.assessment.actualNet)} / ${fmtPnlUsd(g.assessment.stressNet - g.assessment.actualNet)}`
                  : `${r(g.assessment.deltaR)} / ${r(g.assessment.stressDeltaR)}`
                : 'Unavailable',
          },
          {
            key: 'sl',
            header: 'Verified SLs before → after',
            render: (g) =>
              g.assessment.controls
                ? `${g.assessment.stopsBefore} → ${g.assessment.stopsAfter}`
                : 'Unavailable',
          },
          {
            key: 'winners',
            header: 'Winners cut / turned red',
            render: (g) =>
              g.assessment.controls
                ? `${g.assessment.winnersCut} / ${g.assessment.winnersLost}`
                : 'Unavailable',
          },
          {
            key: 'discovery',
            header: 'Historical discovery Δ R',
            render: (g) =>
              g.discovery.controls ? (
                <>
                  {r(g.discovery.deltaR)}
                  <div className="small muted">{g.discovery.controls} controls · not activation evidence</div>
                </>
              ) : (
                'Unavailable'
              ),
          },
          {
            key: 'review',
            header: 'Paper decision / blockers',
            render: (g) => (
              <>
                <b>Keep current exits</b>
                <div>
                  {g.assessment.reviewReady
                    ? 'Research screen passed; independent review still required'
                    : g.assessment.blockers.join('; ')}
                </div>
                <details>
                  <summary>Collection gaps</summary>
                  {Object.entries(g.gaps).map(([reason, n]) => (
                    <div key={reason}>
                      {reason}: {n}
                    </div>
                  ))}
                </details>
              </>
            ),
          },
        ]}
      />
      <nav aria-label="Retreat evidence pages">
        <button type="button" disabled={page <= 1} onClick={() => setPage(page - 1)}>
          Previous evidence page
        </button>
        <span>
          Page {page} · {report.totalGroups} cohorts
        </span>
        <button
          type="button"
          disabled={page * report.pageSize >= report.totalGroups}
          onClick={() => setPage(page + 1)}
        >
          Next evidence page
        </button>
      </nav>
      <p className="small muted">
        Review screen: at least {report.criteria.minControls} controls, {report.criteria.minTriggers} paired
        triggers, 90% coverage and 14 entry days; positive stressed results in both periods and without the
        best day, fewer SLs, no winners cut short. Existing risk and evidence gates still apply. This panel
        cannot enable paper or live exits.
      </p>
    </Section>
  )
}
