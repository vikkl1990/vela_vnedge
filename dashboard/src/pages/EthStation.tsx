import { useNow } from '../lib/useNow'
import { istDate } from '../../../shared/platformBook'
import { useEffect, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { willyContract } from '../../../shared/willyContracts'
import { usePositions } from '../api/queries'
import { ToggleGroup } from '../components/kit'
import { dailyJournalLink, ethLink, focusId } from '../lib/ethWorkspace'
import { fmtRecordedPrice } from '../lib/format'
import { ETH_SCALPING_FRAMES } from '../lib/timeframes'
import { useLiveTick } from '../sse/prices'
import { EthSignalStrip } from './EthSignalsPage'
import { EthRiskRibbon } from './EthControls'
import { EthContext } from './EthContext'

/** Five sections; the pages inside the open section are listed below them. Every page keeps its own address. */
const sections = [
  [
    'Desk',
    'Desk',
    'M3 4h18v16H3z M3 9h18 M15 9v11',
    [
      ['overview', 'Paper desk', 'Desk', 'M3 4h18v16H3z M3 9h18 M15 9v11'],
      ['cockpit', 'Cockpit', 'Cockpit', 'M3 4h12v10H3z M17 4h4v10h-4z M3 16h18v4H3z'],
      ['account', 'Account', 'Account', 'M3 6h18v13H3z M3 10h18 M16 14.5h2'],
    ],
  ],
  [
    'Chart',
    'Chart',
    'M5 4v4m0 9v3M3 8h4v9H3zM12 2v3m0 7v4M10 5h4v7h-4zM19 8v4m0 7v3M17 12h4v7h-4z',
    [
      [
        'chart',
        'Vela chart',
        'Chart',
        'M5 4v4m0 9v3M3 8h4v9H3zM12 2v3m0 7v4M10 5h4v7h-4zM19 8v4m0 7v3M17 12h4v7h-4z',
      ],
      ['market', 'Market scanner', 'Market', 'M12 12l7-7M20.7 9a9 9 0 1 1-6-5.6M16.9 11a5 5 0 1 1-6-4'],
    ],
  ],
  [
    'Trades',
    'Trades',
    'M5 18V5a2 2 0 0 1 2-2h12v18H7a2 2 0 0 1 0-4h12M9 7h6m-6 4h4',
    [
      ['journal', 'Trade journal', 'Journal', 'M5 18V5a2 2 0 0 1 2-2h12v18H7a2 2 0 0 1 0-4h12M9 7h6m-6 4h4'],
      ['fills', 'Orders & fills', 'Fills', 'M3 8h17l-4-4M21 16H4l4 4'],
      ['decisions', 'Decisions', 'Decisions', 'M4 6h2m3 0h11M4 12h2m3 0h7M4 18h2m3 0h11'],
      ['performance', 'Daily P&L', 'P&L', 'M4 4v16h17M9 16v-4m5 4V6m5 10V9'],
    ],
  ],
  [
    'Scanners',
    'Scans',
    'M3 4h7v7H3z M14 4h7v7h-7z M3 15h7v6H3z M14 15h7v6h-7z',
    [
      ['scanners', 'All scanners', 'Scans', 'M3 4h7v7H3z M14 4h7v7h-7z M3 15h7v6H3z M14 15h7v6h-7z'],
      ['families', 'Scanner chart', 'Families', 'M3 5h5v4H3z M10 5h5v4h-5z M17 5h4v4h-4z M3 12h18v7H3z'],
      ['funnel', 'Signal funnel', 'Funnel', 'M3 4h18l-7 8v6l-4 2v-8z'],
      ['setups', 'Setups', 'Setups', 'M4 6h16M4 12h10M4 18h16M18 9l3 3-3 3'],
      ['willy', 'Willy Algo', 'Willy', 'M3 12h4l3-8 4 16 3-8h4'],
      [
        'agents',
        'Agents',
        'Agents',
        'M10 2h4v4h-4z M12 6v5M4 15v-4h16v4M12 11v4 M2 15h4v5H2z M10 15h4v5h-4z M18 15h4v5h-4z',
      ],
    ],
  ],
  [
    'Operations',
    'Ops',
    'M4 6h5m4 0h7M4 12h10m4 0h2M4 18h3m4 0h9M9 4v4h4V4zM14 10v4h4v-4zM7 16v4h4v-4z',
    [
      [
        'operations',
        'Operations',
        'Ops',
        'M4 6h5m4 0h7M4 12h10m4 0h2M4 18h3m4 0h9M9 4v4h4V4zM14 10v4h4v-4zM7 16v4h4v-4z',
      ],
    ],
  ],
] as const
const labels = new Map<string, string>([
  ['lifecycle', 'Signal lifecycle'],
  ...sections.flatMap(([, , , pages]) => pages.map(([id, name]) => [id, name] as const)),
])

const icon = (path: string) => (
  <svg
    width="19"
    height="19"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.65"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d={path} />
  </svg>
)

function FramePositions({ tf }: { tf: string }) {
  const query = usePositions()
  const rows = query.isSuccess ? query.data.filter((p) => p.symbol === 'ETHUSD') : undefined
  return (
    <section className="station-frames" aria-label="ETH positions by frame">
      <h2>
        Open positions <b>{rows?.length ?? '—'}</b>
      </h2>
      {ETH_SCALPING_FRAMES.map((frame) => {
        const count = rows?.filter((p) => p.tf === frame).length
        return (
          <Link
            key={frame}
            to={ethLink('overview', frame)}
            className={frame === tf ? 'is-frame' : ''}
            title={'All scanners on ' + frame}
          >
            <span>{frame}</span>
            <i>
              <i style={{ width: (rows?.length ? (100 * (count ?? 0)) / rows.length : 0) + '%' }} />
            </i>
            <span>{count ?? '—'}</span>
          </Link>
        )
      })}
    </section>
  )
}

function Instrument() {
  const tick = useLiveTick('ETHUSD')
  return (
    <div className="station-instrument">
      <svg viewBox="0 0 28 42" width="20" height="31" fill="currentColor" aria-hidden="true">
        <path d="M14 0 1 22l13-6zM1 24l13 17V31z" />
        <path d="m14 0 13 22-13-6zM27 24 14 41V31z" opacity=".57" />
        <path d="M14 16 1 22l13 7 13-7z" opacity=".75" />
      </svg>
      <span>
        <strong>ETHUSD</strong>
        <small>Delta India</small>
      </span>
      <span className="station-price">
        <strong>{tick.price == null ? '—' : '$' + fmtRecordedPrice(tick.price)}</strong>
        <small>
          {tick.price == null ? 'Awaiting tick' : tick.stale ? 'Last known price' : 'Latest trade'}
        </small>
      </span>
    </div>
  )
}

export function EthStation({ view, tf, children }: { view: string; tf: string; children: ReactNode }) {
  const [params, setParams] = useSearchParams()
  const scanner = focusId(params)
  const name = labels.get(view)
  const report = view === 'fills' || view === 'performance'
  const aggregate = report && params.get('frames') !== 'selected'
  const context = view === 'willy' || view === 'chart'
  // The Account view picks its frame from its own per-frame activity row.
  const canChange = !['account', 'scanners', 'chart', 'journal', 'market', 'agents'].includes(view)
  const now = useNow(60_000)
  function href(id: string) {
    if (id === 'journal' && (view === 'performance' || (report && params.get('date')))) {
      const date = params.get('date') || istDate(now)
      return dailyJournalLink({ date, tf: aggregate ? undefined : tf, scanner })
    }
    if (id === 'journal' && view === 'decisions' && params.get('date'))
      return dailyJournalLink({ date: params.get('date')!, tf, scanner })
    const link = ethLink(id, tf, id === 'scanners' ? undefined : scanner, params.get('date'))
    if (id === 'fills' || id === 'performance') {
      if (aggregate) return link.replace('&frames=selected', '')
      if (!scanner) return link + '&frames=selected'
    }
    return link
  }
  const current = sections.find(
    ([section, , , pages]) =>
      pages.some(([id]) => id === view) || (view === 'lifecycle' && section === 'Scanners'),
  )
  useEffect(() => {
    document.title = name + ' · ETHUSD ' + (view === 'scanners' ? 'All frames' : tf) + ' · VN EDGE'
  }, [name, tf, view])
  return (
    <div className="eth-workspace eth-focused eth-station">
      <aside className="station-side">
        <nav aria-label="ETH workspace">
          <div>
            {sections.map(([section, short, path, pages]) => {
              const open =
                pages.some(([id]) => id === view) || (view === 'lifecycle' && section === 'Scanners')
              return (
                <Link
                  key={section}
                  aria-label={section}
                  title={section}
                  aria-current={open ? (pages.length === 1 ? 'page' : 'true') : undefined}
                  // With a scanner in focus, Scanners opens that scanner's own page, not the directory.
                  to={href(section === 'Scanners' && scanner ? 'willy' : pages[0][0])}
                >
                  {icon(path)}
                  <span>{section}</span>
                  <small>{short}</small>
                </Link>
              )
            })}
          </div>
          {current && current[3].length > 1 && (
            <div className="station-pages">
              <h2>{current[0]}</h2>
              {current[3].map(([id, label, short, path]) => (
                <Link
                  key={id}
                  aria-label={label}
                  title={label}
                  aria-current={view === id ? 'page' : undefined}
                  to={href(id)}
                >
                  {icon(path)}
                  <span>{label}</span>
                  <small>{short}</small>
                </Link>
              ))}
            </div>
          )}
        </nav>
        <FramePositions tf={tf} />
      </aside>
      <div className="station-content">
        <header className="station-head">
          <h1>{name}</h1>
          <Instrument />
          {view !== 'overview' && !context && scanner && (
            <Link
              className="station-focus"
              title="Return to the focused desk"
              to={ethLink('overview', tf, scanner)}
            >
              ↖ {willyContract(scanner)?.name ?? scanner} · {tf}
            </Link>
          )}
          {canChange && (
            <div className="station-interval">
              {aggregate && <small>All frames</small>}
              <ToggleGroup
                options={ETH_SCALPING_FRAMES}
                value={aggregate ? '' : tf}
                ariaLabel="Scalping timeframe"
                onChange={(frame) => {
                  const next = new URLSearchParams(params)
                  next.set('tf', frame)
                  if (report) next.set('frames', 'selected')
                  next.delete('page')
                  setParams(next)
                }}
              />
            </div>
          )}
        </header>
        <EthRiskRibbon tf={tf} />
        <EthSignalStrip tf={tf} view={view} scanner={scanner} />
        {context && <EthContext tf={tf} view={view} />}
        {children}
      </div>
    </div>
  )
}
