import { lazy, Suspense } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router-dom'
import { ETH_FAMILIES, ETH_FAMILY_NAME, type EthFamily } from '../../../shared/ethFamilies'
import { willyContract } from '../../../shared/willyContracts'
import { api } from '../api/client'
import { Loading, Time } from '../components/kit'
import { ethLink } from '../lib/ethWorkspace'
import { familyTotals, moveMark, moveOutcome, orderScanners, scoreText } from '../lib/families'
import { ETH_SCALPING_FRAMES } from '../lib/timeframes'
import '../styles/pages/families.css'

const Vela = lazy(() => import('./ChartPage').then((m) => ({ default: m.ChartPage })))
const isFamily = (v: string | null): v is EthFamily => ETH_FAMILIES.includes(v as EthFamily)

/**
 * The scanner chart: one tab per script family. Each tab lists every scanner of that family on every
 * timeframe it runs on, with its latest recorded move; selecting a cell puts that scanner on the chart.
 */
export default function EthFamilies({ tf }: { tf: string }) {
  const [params, setParams] = useSearchParams()
  const tab: EthFamily = isFamily(params.get('tab')) ? (params.get('tab') as EthFamily) : 'willy'
  const selected = params.get('add') ?? ''
  const q = useQuery({
    queryKey: ['eth-paper', 'families', 24],
    queryFn: () => api.ethFamilies(24),
    refetchInterval: 30_000,
    retry: false,
  })
  const card = useQuery({
    queryKey: ['eth-paper', 'scorecard'],
    queryFn: api.ethScorecard,
    refetchInterval: 60_000,
    retry: false,
  })
  const scores = new Map((card.data?.scores ?? []).map((s) => [s.scannerId, s]))
  const byScore = params.get('sort') === 'score'
  const list = q.data ? orderScanners(q.data.families[tab] ?? [], scores, byScore) : undefined
  const totals = familyTotals(list)
  const go = (next: Record<string, string | null>) => {
    const p = new URLSearchParams(params)
    for (const [k, v] of Object.entries(next)) {
      if (v === null) p.delete(k)
      else p.set(k, v)
    }
    setParams(p)
  }
  const select = (scanner: string, frame: string) =>
    go({ add: scanner, tf: frame, family: willyContract(scanner) ? 'willy' : null })
  return (
    <div className="families">
      <div className="fam-tabs" role="tablist" aria-label="Script families">
        {ETH_FAMILIES.map((f) => {
          const t = familyTotals(q.data?.families[f])
          return (
            <button
              key={f}
              type="button"
              role="tab"
              aria-selected={tab === f}
              className={tab === f ? 'on' : ''}
              onClick={() => go({ tab: f, add: null, family: null })}
            >
              {ETH_FAMILY_NAME[f]}
              <small>{q.isSuccess ? `${t.scanners} scanners` : '…'}</small>
            </button>
          )
        })}
      </div>
      <section className="fam-chart desk-chart" aria-label="Scanner chart">
        <header>
          <h2>
            {selected ? (list?.find((s) => s.id === selected)?.name ?? selected) : 'Vela'} <span>{tf}</span>
          </h2>
          <small>
            {selected
              ? 'Signals of this scanner on this timeframe'
              : 'Select a cell below to put a scanner on the chart'}
          </small>
          <Link to={ethLink('chart', tf, selected || undefined)}>Full chart ↗</Link>
        </header>
        <Suspense fallback={<Loading kind="chart" height={345} label="Loading the Vela chart" />}>
          <Vela desk fixedSymbol="ETHUSD" key={tf + '|' + selected} />
        </Suspense>
      </section>
      <section className="fam-board" role="tabpanel" aria-label={ETH_FAMILY_NAME[tab] + ' scanners'}>
        <header>
          <h2>{ETH_FAMILY_NAME[tab]} · last 24 hours</h2>
          <small>
            {q.isError
              ? 'Unavailable'
              : q.isSuccess
                ? `${totals.active} of ${totals.scanners} scanners signalled · ${totals.entries} entry signals · ${totals.taken} taken`
                : 'Loading'}
            {q.dataUpdatedAt > 0 && (
              <>
                {' '}
                · as of <Time t={q.dataUpdatedAt} />
              </>
            )}
          </small>
        </header>
        {q.isSuccess && !list?.length ? (
          <p className="fam-empty">No {ETH_FAMILY_NAME[tab]} scanner is assigned to the ETH desk yet.</p>
        ) : (
          <div className="fam-scroll">
            <table>
              <caption className="sr-only">
                {ETH_FAMILY_NAME[tab]} scanners by timeframe: latest move and entry signals in the last 24
                hours
              </caption>
              <thead>
                <tr>
                  <th scope="col">Scanner</th>
                  <th
                    scope="col"
                    title={
                      card.data
                        ? `Average move in the signal's direction over the next ${card.data.horizonMin} minutes, less a ${card.data.costBps} bps round trip, for entries in the last ${card.data.hours} hours. Direction only: no stop or target.`
                        : 'Scorecard unavailable'
                    }
                  >
                    <button
                      type="button"
                      aria-pressed={byScore}
                      onClick={() => go({ sort: byScore ? null : 'score' })}
                    >
                      {card.data ? `${card.data.horizonMin} min after costs` : 'Score'} {byScore ? '▼' : ''}
                    </button>
                  </th>
                  {ETH_SCALPING_FRAMES.map((f) => (
                    <th key={f} scope="col" className={f === tf ? 'on' : ''}>
                      {f}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {(list ?? []).map((s) => (
                  <tr key={s.id}>
                    <th scope="row">
                      {s.name}
                      {s.recordOnly && (
                        <small title="Signals are recorded and never traded"> · record only</small>
                      )}
                    </th>
                    {(() => {
                      const sc = scoreText(scores.get(s.id))
                      return (
                        <td className="fam-score" title={sc.title}>
                          <b className={sc.tone}>{sc.text}</b>
                        </td>
                      )
                    })()}
                    {ETH_SCALPING_FRAMES.map((f) => {
                      const cell = s.cells[f]
                      if (!s.frames.includes(f))
                        return (
                          <td key={f} className="off" title="Not assigned to this timeframe">
                            –
                          </td>
                        )
                      if (s.blocked[f])
                        return (
                          <td
                            key={f}
                            className="off"
                            title={`This script cannot run on ${f}: ${s.blocked[f]}`}
                          >
                            n/a
                          </td>
                        )
                      const mark = moveMark(cell)
                      const on = selected === s.id && tf === f
                      return (
                        <td key={f} className={on ? 'on' : ''}>
                          <button
                            type="button"
                            aria-pressed={on}
                            aria-label={`${s.name} on ${f}: ${mark.text === '·' ? 'no move' : mark.text}, ${cell?.entries ?? 0} entry signals`}
                            title={moveOutcome(cell)}
                            onClick={() => select(s.id, f)}
                          >
                            <b className={mark.tone}>{mark.text}</b>
                            <span>
                              {cell?.last ? <Time t={cell.last.at} /> : 'no move'}
                              {cell && cell.entries > 0 && <> · {cell.entries}</>}
                            </span>
                          </button>
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  )
}
