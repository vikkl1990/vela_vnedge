import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { WILLY_CONTRACTS, willyContract, willyNativeReady } from '../../../shared/willyContracts'
import { api } from '../api/client'
import { useScannerIndex } from '../api/queries'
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
  const lifecycleReady =
    !!selected &&
    selected.role !== 'Context' &&
    selected.role !== 'Manual / restricted' &&
    willyNativeReady(scanner)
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
  return (
    <div className="eth-grid eth-willy">
      <section>
        <h2>Willy Algo scanners</h2>
        <label>
          Find a script{' '}
          <input value={search} onChange={(event) => setSearch(event.target.value)} type="search" />
        </label>
        {library.isError && <p role="status">Scanner registry unavailable.</p>}
        <ul className="eth-script-list">
          {matches.map((contract) => {
            const source =
              contract.scannerIds.find((id) =>
                entries.some((entry) => entry.id === id && entry.status === 'ok'),
              ) ?? contract.scannerIds[0]
            return (
              <li key={contract.publication}>
                <button
                  type="button"
                  className="btn"
                  aria-pressed={contract === selected}
                  onClick={() => select(source)}
                >
                  {contract.name}
                  <small>{contract.role}</small>
                </button>
              </li>
            )
          })}
        </ul>
        {!matches.length && <p>No scripts match that search.</p>}
      </section>
      <section>
        {selected ? (
          <>
            <h2>{selected.name}</h2>
            <label>
              Source version{' '}
              <select value={scanner} onChange={(event) => select(event.target.value)}>
                {[
                  ...new Set<string>([
                    ...selected.scannerIds,
                    ...entries
                      .filter((entry) => willyContract(entry.id) === selected)
                      .map((entry) => entry.id),
                  ]),
                ].map((id) => (
                  <option key={id} value={id}>
                    {entries.find((entry) => entry.id === id)?.name ?? id}
                  </option>
                ))}
              </select>
            </label>
            <dl>
              <dt>Entry</dt>
              <dd>{selected.entry}</dd>
              <dt>Exit</dt>
              <dd>{selected.exits}</dd>
              <dt>Timing</dt>
              <dd>{selected.timing}</dd>
              <dt>Reader</dt>
              <dd>
                {selected.role === 'Context' || selected.role === 'Manual / restricted'
                  ? selected.role
                  : willyNativeReady(scanner)
                    ? 'Author adapter available'
                    : 'Configured scanner reading'}
              </dd>
            </dl>
            {selectedEntry?.status === 'ok' ? (
              <>
                <Link className="btn" to={chart({ add: scanner })}>
                  Open scanner on Vela
                </Link>
                {lifecycleReady && (
                  <p className="eth-frame-links">
                    Open on{' '}
                    {ETH_SCALPING_FRAMES.map((frame, i) => (
                      <span key={frame}>
                        {i > 0 && ' · '}
                        <Link
                          aria-label={`Open on ${frame}`}
                          to={
                            '/eth-scalping/chart?' +
                            new URLSearchParams({ tf: frame, family: 'willy', add: scanner }).toString()
                          }
                        >
                          {frame}
                        </Link>
                      </span>
                    ))}
                    <br />
                    <small>Each frame draws the script-reported entry, stop, targets and exit.</small>
                  </p>
                )}
              </>
            ) : (
              <p>
                {library.isPending
                  ? 'Checking executable source…'
                  : 'Executable source unavailable in the registry.'}
              </p>
            )}
            <h2>
              ETHUSD shadow cohorts <small>{tf}</small>
            </h2>
            {cohorts.isError && <p role="status">Cohort lookup failed.</p>}
            {cohorts.isSuccess && !eligible.length && (
              <p>No frozen reader cohorts for this script on {tf}.</p>
            )}
            <ul className="eth-cohorts">
              {eligible.map((cohort) => (
                <li key={cohort.id}>
                  <Link to={chart({ cohort: cohort.id })}>
                    {cohort.label} · v{cohort.revision}
                  </Link>
                  <small>
                    {cohort.role} · {cohort.signature.slice(0, 12)}
                  </small>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p>Choose a Willy Algo scanner to inspect.</p>
        )}
      </section>
    </div>
  )
}
