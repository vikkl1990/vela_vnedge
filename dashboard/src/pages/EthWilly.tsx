import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { WILLY_CONTRACTS, willyContract, willyNativeReady } from '../../../shared/willyContracts'
import { api } from '../api/client'
import { useScannerIndex } from '../api/queries'
import { BookChip, Callout, EmptyState, Loading, Pill, Section } from '../components/kit'
import { ETH_SCALPING_FRAMES } from '../lib/timeframes'

const symbol = 'ETHUSD'
const initialScanner = 'liquidity-trail-matrix-atr-maker'
const ordered = [...WILLY_CONTRACTS].sort((a, b) => a.name.localeCompare(b.name))

export default function EthWilly({ tf }: { tf: string }) {
  const [params, setParams] = useSearchParams()
  const scanner = params.get('scanner') || initialScanner
  const [search, setSearch] = useState('')
  const library = useScannerIndex()
  const cohorts = useQuery({
    queryKey: ['chart-cohorts', symbol, tf],
    queryFn: () => api.chartCohorts(symbol, tf),
    staleTime: 30_000,
  })
  const selected = willyContract(scanner)
  const entries = library.data ?? []
  const selectedEntry = entries.find((entry) => entry.id === scanner)
  // Context and manual scripts pass the adapter check but report no trade lifecycle.
  const passive = selected?.role === 'Context' || selected?.role === 'Manual / restricted'
  const lifecycleReady = !!selected && !passive && willyNativeReady(scanner)
  const eligible = (cohorts.data ?? []).filter(
    (cohort) =>
      cohort.symbol === symbol && cohort.tf === tf && willyContract(cohort.sourceScannerId) === selected,
  )
  const matches = ordered.filter((entry) =>
    `${entry.name} ${entry.role}`.toLowerCase().includes(search.trim().toLowerCase()),
  )
  const select = (id: string) => {
    const next = new URLSearchParams(params)
    next.set('scanner', id)
    setParams(next, { replace: true })
  }
  const chart = (filters: Record<string, string>) =>
    '/eth-scalping/chart?' + new URLSearchParams({ tf, family: 'willy', ...filters }).toString()
  const versions = selected
    ? [
        ...new Set<string>([
          ...selected.scannerIds,
          ...entries.filter((entry) => willyContract(entry.id) === selected).map((entry) => entry.id),
        ]),
      ]
    : []
  return (
    <div className="eth-willy">
      <Section
        variant="panel"
        title="Willy Algo scanners"
        hint={`${matches.length} of ${ordered.length} scripts`}
      >
        <label className="field">
          <span className="field-label">Find a script</span>
          <input
            className="input"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            type="search"
          />
        </label>
        {library.isError && (
          <Callout tone="warn" title="Scanner registry unavailable">
            Scripts are listed from their contracts; executable sources cannot be checked.
          </Callout>
        )}
        {matches.length ? (
          <ul className="eth-script-list" aria-label="Willy Algo scripts">
            {matches.map((contract) => {
              const source =
                contract.scannerIds.find((id) =>
                  entries.some((entry) => entry.id === id && entry.status === 'ok'),
                ) ?? contract.scannerIds[0]
              return (
                <li key={contract.publication}>
                  <button
                    type="button"
                    className={`btn ${contract === selected ? 'btn-on' : ''}`}
                    aria-pressed={contract === selected}
                    onClick={() => select(source)}
                  >
                    <span>{contract.name}</span>
                    <Pill tone="muted">{contract.role}</Pill>
                  </button>
                </li>
              )
            })}
          </ul>
        ) : (
          <EmptyState title="No scripts match that search." />
        )}
      </Section>
      {selected ? (
        <div className="stack">
          <Section
            variant="panel"
            title={selected.name}
            hint={selected.role}
            actions={
              <Pill
                tone={passive ? 'muted' : lifecycleReady ? 'ok' : 'neutral'}
                title="How the bot reads this script"
              >
                {passive
                  ? selected.role
                  : willyNativeReady(scanner)
                    ? 'Author adapter available'
                    : 'Configured scanner reading'}
              </Pill>
            }
          >
            <div className="stack">
              <dl className="eth-facts">
                <dt>Entry</dt>
                <dd>{selected.entry}</dd>
                <dt>Exit</dt>
                <dd>{selected.exits}</dd>
                <dt>Timing</dt>
                <dd>{selected.timing}</dd>
              </dl>
              <label className="field-inline">
                <span className="chips-label">Source version</span>
                <select className="select" value={scanner} onChange={(event) => select(event.target.value)}>
                  {versions.map((id) => (
                    <option key={id} value={id}>
                      {entries.find((entry) => entry.id === id)?.name ?? id}
                    </option>
                  ))}
                </select>
              </label>
              {selectedEntry?.status === 'ok' ? (
                <div className="cluster">
                  <Link className="btn btn-primary" to={chart({ add: scanner })}>
                    Open scanner on Vela
                  </Link>
                  {lifecycleReady && (
                    <span className="cluster" role="group" aria-label="Open on a scalping frame">
                      <span className="chips-label">Open on</span>
                      {ETH_SCALPING_FRAMES.map((frame) => (
                        <Link
                          key={frame}
                          className="btn btn-sm"
                          aria-label={`Open on ${frame}`}
                          to={
                            '/eth-scalping/chart?' +
                            new URLSearchParams({ tf: frame, family: 'willy', add: scanner }).toString()
                          }
                        >
                          {frame}
                        </Link>
                      ))}
                    </span>
                  )}
                </div>
              ) : library.isPending ? (
                <div role="status" aria-label="Checking executable source">
                  <Loading rows={1} />
                </div>
              ) : (
                <Callout tone="warn">Executable source unavailable in the registry.</Callout>
              )}
              {selectedEntry?.status === 'ok' && lifecycleReady && (
                <p className="muted small eth-note">
                  Each frame draws the script-reported entry, stop, targets and exit. These are not bot fills.
                </p>
              )}
            </div>
          </Section>
          <Section
            variant="panel"
            title="ETHUSD shadow cohorts"
            hint={`Frozen reader cohorts on ${tf}`}
            actions={<BookChip book="shadow" />}
          >
            {cohorts.isError ? (
              <Callout tone="warn">Cohort lookup failed.</Callout>
            ) : cohorts.isPending ? (
              <Loading rows={2} />
            ) : eligible.length ? (
              <ul className="eth-list">
                {eligible.map((cohort) => (
                  <li key={cohort.id}>
                    <Link to={chart({ cohort: cohort.id })}>
                      {cohort.label} · v{cohort.revision}
                    </Link>
                    <span className="muted small">
                      {cohort.role} · <span className="mono">{cohort.signature.slice(0, 12)}</span>
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <EmptyState title={`No frozen reader cohorts for this script on ${tf}.`} />
            )}
          </Section>
        </div>
      ) : (
        <EmptyState
          title="Choose a Willy Algo scanner to inspect."
          hint="The script in this link is not a Willy Algo contract."
        />
      )}
    </div>
  )
}
