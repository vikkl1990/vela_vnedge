import { useQuery } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { WILLY_CONTRACTS, willyContract, willyScannerCandidates } from '../../../shared/willyContracts'
import { api } from '../api/client'
import { useConfig, useScannerIndex } from '../api/queries'
import type { Config } from '../api/types/config'
import type { ScannerIndexEntry } from '../api/types/scanner'
import { ethLink } from '../lib/ethWorkspace'
import { ruleSummary } from '../lib/scannerRules'
import { ETH_SCALPING_FRAMES as frames } from '../lib/timeframes'
import studies from '../lib/zeiiermanPublic.json'
import '../styles/pages/ethDirectory.css'

const groups = ['All', 'Paper', 'Installed', 'Willy Algo', 'Zeiierman', 'AlgoAlpha', 'Held'] as const
type Group = (typeof groups)[number]
const zeiierman = new Map(studies.map((s) => [s.id, s]))
const unavailable = new Map([
  ['ZoccxbOB', 'Restricted'],
  ['CeUI4gJs', 'Restricted'],
  ['mAqEoupb', 'Removed'],
])

// Entry and exit rules in plain words, fetched when a row is opened.
function Rules({ id, recordOnly }: { id: string; recordOnly: boolean }) {
  const q = useQuery({
    queryKey: ['scanner-contract', id],
    queryFn: () => api.scannerContract(id),
    staleTime: 600_000,
  })
  if (q.isPending) return <p className="ed-rules">Loading rules…</p>
  if (q.error || !q.data) return <p className="ed-rules">Rules are not available for this scanner.</p>
  const r = ruleSummary(q.data, recordOnly)
  const context = q.data.summary.role === 'context'
  const list = (items: string[]) =>
    items.length ? (
      <ul>
        {items.map((t) => (
          <li key={t}>{t}</li>
        ))}
      </ul>
    ) : (
      <p>
        {context ? 'None: this script marks context or levels and gives no entry signal.' : 'None recorded.'}
      </p>
    )
  return (
    <div className="ed-rules" role="region" aria-label="Entry and exit rules">
      {r.idea && <p>{r.idea}</p>}
      <dl>
        <dt>Long entry</dt>
        <dd>{list(r.long)}</dd>
        <dt>Short entry</dt>
        <dd>{list(r.short)}</dd>
        <dt>Script stop</dt>
        <dd>{r.stop}</dd>
        <dt>Script target</dt>
        <dd>{r.target}</dd>
        <dt>Script exit</dt>
        <dd>{r.exit}</dd>
        <dt>Desk exit</dt>
        <dd>{r.desk}</dd>
      </dl>
    </div>
  )
}

// Keep each reader's own assignments. Several scripts have more than one executable reader.
function directory(cfg: Config, index: ScannerIndexEntry[]) {
  const registry = new Map(index.map((s) => [s.id, s]))
  const ids = new Set(registry.keys())
  for (const [id, c] of Object.entries(cfg.scanners)) if (c.enabled) ids.add(id)
  for (const c of WILLY_CONTRACTS)
    if (!willyScannerCandidates(c).some((id) => ids.has(id))) ids.add(c.scannerIds[0])
  for (const s of studies) ids.add(s.id)
  const paper = cfg.execution?.mode === 'paper'
  const rows = [...ids]
    .map((id) => {
      const reader = registry.get(id)
      const c = cfg.scanners[id]
      const w = willyContract(id)
      const z = zeiierman.get(id)
      const author = w ? 'Willy Algo' : z ? 'Zeiierman' : reader?.author || 'Library'
      const restricted = w
        ? unavailable.get(w.publication)
        : z && ['Removed', 'Restricted'].includes(z.state)
          ? z.state
          : undefined
      const held =
        (!c?.enabled && (id.startsWith('machine-learning-rsi') || z?.state === 'Held')) ||
        (reader?.enabled && reader.active === false && reader.status === 'ok')
      const hidden = c?.hidden || reader?.hidden
      const assigned = frames.filter(
        (tf) =>
          paper &&
          c?.enabled &&
          (Array.isArray(c.pairs)
            ? c.pairs.some((p) => p.symbol === 'ETHUSD' && p.tf === tf)
            : (c.symbols ?? cfg.resolvedSymbols ?? cfg.symbols)?.includes('ETHUSD') &&
              (c.timeframes ?? cfg.timeframes)?.includes(tf)),
      )
      const name = w?.name || z?.name || reader?.name || id
      const status = held
        ? 'Held'
        : hidden
          ? 'Hidden'
          : !reader
            ? (restricted ?? (c?.enabled ? 'Missing reader' : 'Not installed'))
            : reader.status !== 'ok'
              ? reader.status === 'incompatible'
                ? 'Incompatible'
                : 'Unavailable'
              : assigned.length
                ? !reader.enabled
                  ? 'Check status'
                  : reader.lastRunError
                    ? 'Run error'
                    : reader.active
                      ? 'Scheduled'
                      : 'Assigned'
                : c?.enabled
                  ? 'Other scope'
                  : 'Chart only'
      return {
        id,
        name,
        author,
        // Recorded and never traded (decision 377).
        recordOnly: c?.enabled === true && c.recordOnly === true,
        assigned,
        status,
        reader,
        w,
        z,
        url: w?.url ?? z?.url,
        chart: reader?.status === 'ok' && !hidden && !held && !restricted,
      }
    })
    .sort(
      (a, b) =>
        Number(!!b.assigned.length) - Number(!!a.assigned.length) ||
        Number(!!b.reader) - Number(!!a.reader) ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id),
    )
  // The author tab counts publications once. All and Paper retain distinct reader IDs.
  const seen = new Set<string>()
  return {
    All: rows,
    Paper: rows.filter((r) => r.assigned.length),
    Installed: rows.filter((r) => r.reader),
    'Willy Algo': rows.filter((r) => {
      if (!r.w || seen.has(r.w.publication)) return false
      seen.add(r.w.publication)
      return true
    }),
    Zeiierman: rows.filter((r) => r.z),
    AlgoAlpha: rows.filter((r) => r.author === 'AlgoAlpha'),
    Held: rows.filter((r) => r.status === 'Held'),
  }
}

export default function EthScannerDirectory({ tf }: { tf: string }) {
  const cfg = useConfig()
  const registry = useScannerIndex({ refetchInterval: 60000 })
  const data = useMemo(
    () => (cfg.data && registry.data ? directory(cfg.data, registry.data) : null),
    [cfg.data, registry.data],
  )
  const [group, setGroup] = useState<Group>('All')
  const [frame, setFrame] = useState('')
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState<string | null>(null)
  const [limit, setLimit] = useState(40)
  if (!data || registry.isError || cfg.isError)
    return registry.isError || cfg.isError ? (
      <div className="eth-directory" role="alert">
        Scanner directory unavailable.{' '}
        <button
          onClick={() => {
            void cfg.refetch()
            void registry.refetch()
          }}
        >
          Retry
        </button>
      </div>
    ) : (
      <p role="status">Loading scanner assignments…</p>
    )
  const terms = query.trim().toLowerCase().split(/\s+/)
  const rows = data[group].filter((r) => {
    if (frame && !r.assigned.includes(frame)) return false
    const text = [
      r.name,
      r.id,
      r.reader?.name,
      r.author,
      r.status,
      r.w?.name,
      r.w?.role,
      r.id.startsWith('machine-learning-rsi') ? 'ML RSI' : '',
    ]
      .join(' ')
      .toLowerCase()
    return terms.every((word) => text.includes(word))
  })
  const visible = rows.slice(0, Math.max(limit, data.Paper.length))
  return (
    <section className="eth-directory" aria-label="Scanner directory">
      <div className="ed-summary">
        <div>
          <h2>
            {data.Paper.length} Paper scanners · {data.Paper.reduce((n, r) => n + r.assigned.length, 0)}{' '}
            assignments
          </h2>
          <p>Choose a timeframe to open that scanner on the ETH desk. Assignments include quiet scanners.</p>
        </div>
        <div className="ed-frames" role="group" aria-label="Filter Paper assignments">
          {frames.map((f) => (
            <button
              key={f}
              aria-pressed={frame === f}
              onClick={() => {
                setGroup('Paper')
                setFrame(frame === f ? '' : f)
                setLimit(40)
              }}
            >
              {f} <strong>{data.Paper.filter((r) => r.assigned.includes(f)).length}</strong>
            </button>
          ))}
        </div>
      </div>
      <div className="ed-tools">
        <div role="group" aria-label="Scanner lists">
          {groups.map((g) => (
            <button
              key={g}
              aria-pressed={group === g && !frame}
              onClick={() => {
                setGroup(g)
                setFrame('')
                setLimit(40)
              }}
            >
              {g} <strong>{data[g].length}</strong>
            </button>
          ))}
        </div>
        <input
          aria-label="Find a scanner"
          type="search"
          placeholder="Search scanner, ID or status"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setLimit(40)
          }}
        />
      </div>
      <div className="ed-info">
        <span role="status">
          {visible.length} of {rows.length} · {group}
          {frame && ' · ' + frame}
        </span>
        <span>Paper lists each reader. Author lists include studies and unavailable publications.</span>
        {(query || frame || group !== 'All') && (
          <button
            onClick={() => {
              setQuery('')
              setFrame('')
              setGroup('All')
              setLimit(40)
            }}
          >
            Reset filters
          </button>
        )}
      </div>
      <div className="ed-row ed-head" aria-hidden="true">
        <span>Scanner / reader</span>
        <span>Status</span>
        <span>ETHUSD · Paper</span>
        <span>Inspect</span>
      </div>
      {visible.map((r) => {
        const selected = frame || (r.assigned.includes(tf) ? tf : (r.assigned[0] ?? tf))
        return (
          <article className="ed-row" key={r.id} data-reader={r.id}>
            <div>
              <strong>{r.name}</strong>
              <small>
                {r.author}
                {r.w && ' · ' + r.w.role}
                {r.recordOnly && ' · record only'}
              </small>
              {r.reader && <code>{r.id}</code>}
            </div>
            <span
              className="ed-status"
              data-kind={
                ['Scheduled', 'Assigned'].includes(r.status)
                  ? 'on'
                  : ['Held', 'Check status', 'Run error', 'Missing reader'].includes(r.status)
                    ? 'warn'
                    : ''
              }
            >
              {r.status}
            </span>
            <div className="ed-assignments">
              {r.assigned.length ? (
                frames.map((f) =>
                  (!frame || frame === f) && r.assigned.includes(f) ? (
                    <Link key={f} aria-label={r.name + ' · ' + f} to={ethLink('overview', f, r.id)}>
                      {f}
                    </Link>
                  ) : (
                    <span key={f} aria-hidden="true">
                      —
                    </span>
                  ),
                )
              ) : (
                <small>No ETH assignment</small>
              )}
            </div>
            <div className="ed-links">
              {r.chart && <Link to={ethLink('chart', selected, r.id)}>Chart</Link>}
              {r.reader && (
                <button
                  className="ed-rules-toggle"
                  aria-expanded={open === r.id}
                  onClick={() => setOpen(open === r.id ? null : r.id)}
                >
                  Entry / exit
                </button>
              )}
              {r.w && <Link to={ethLink('willy', selected, r.id)}>Rules</Link>}
              {r.url && (
                <a href={r.url} target="_blank" rel="noopener noreferrer">
                  Source ↗
                </a>
              )}
            </div>
            {open === r.id && <Rules id={r.id} recordOnly={r.recordOnly} />}
          </article>
        )
      })}
      {!rows.length && <p>No matching scanners. Try All or clear your search.</p>}
      {visible.length < rows.length && (
        <button className="ed-more" onClick={() => setLimit(visible.length + 80)}>
          Show more · {rows.length - visible.length} remaining
        </button>
      )}
    </section>
  )
}
