import { ethLink } from '../lib/ethWorkspace'
import { Link, useSearchParams } from 'react-router-dom'
import type { JournalQuery, JournalRow } from '../api/journal'
import { useJournal, useMarkets, useScannerIndex } from '../api/queries'
import { useBook } from '../lib/bookScope'
import { fmtR, fmtRecordedMoney as money, fmtRecordedPrice as price } from '../lib/format'
import { ASSET_GROUPS, ASSET_SECTORS, matchesClass } from '../../../shared/assetClass'
import { AssetChip } from './AssetChip'
import { useClassOf } from '../lib/assetClass'
import { DataTable, type Column } from './DataTable'
import { JournalDetailPanel } from './JournalDetail'
import { JournalExport } from './JournalExport'
import { SourceTag } from './SourceTag'
import {
  Callout,
  EmptyState,
  Pill,
  Pnl,
  QueryState,
  Section,
  Stat,
  StatGrid,
  TabPanel,
  Tabs,
  Time,
  Toolbar,
} from './kit'

import '../styles/pages/trades.css'

import {
  JOURNAL_PERIODS,
  journalFilters,
  shownJournalBook,
  updateJournalFilters,
} from '../lib/journalFilters'
import { DELTA_TIMEFRAMES, ETH_SCALPING_FRAMES } from '../lib/timeframes'
import { useNow } from '../lib/useNow'

const JOURNAL_PAGE_SIZE = 10

type JournalBook = Extract<import('../lib/books').Book, 'paper' | 'shadow'>

function entryModel(source: string | null) {
  switch (source) {
    case 'limit-candle-model':
    case 'candle-model':
      return 'Candle model · tick/queue unverified'
    case 'limit-tick-depth-model':
      return 'Tick/depth model · queue unverified'
    case 'limit-tape-model':
    case 'tape-limit-model':
      return 'Tape model · queue unverified'
    case 'depth':
      return 'Depth model'
    case 'quote':
      return 'Quote model'
    case 'slippage':
      return 'Slippage model'
    case 'exchange':
      return 'Exchange receipt'
    default:
      return source ? `Recorded source: ${source}` : 'Fill source unknown'
  }
}

/**
 * The journal: a book switch, filters, the totals for every match, and the rows. `exportOpen` is owned by the page
 * so its header can open it. `defaultBook` pins an embedded journal to one book whatever the dashboard's book scope
 * is; the journal's own book tabs still switch it.
 */
export function TradeJournal({
  exportOpen = false,
  onExportClose,
  fixedSymbol,
  defaultBook,
  paperOnly = false,
}: {
  fixedSymbol?: string
  defaultBook?: JournalBook
  paperOnly?: boolean
  exportOpen?: boolean
  onExportClose?: () => void
}) {
  const [urlParams, setParams] = useSearchParams()
  const { scope: bookScope } = useBook()
  const params = new URLSearchParams(urlParams)
  if (fixedSymbol) {
    params.set('symbol', fixedSymbol)
    params.delete('group')
    params.delete('sector')
  }
  if (paperOnly) params.set('book', 'paper')
  else if (defaultBook) params.set('book', shownJournalBook(params, bookScope, defaultBook))
  else if (bookScope === 'paper' || bookScope === 'shadow') params.set('book', bookScope)
  const zone = fixedSymbol === 'ETHUSD' ? 'IST' : 'UTC'
  const f = journalFilters(params, useNow(60_000), JOURNAL_PAGE_SIZE, zone)
  const book = params.get('book') ?? 'paper',
    status = params.get('status') ?? 'closed',
    scope = params.get('scope') ?? 'all'
  const listParam = params.get('list')
  const list = listParam === 'own' || listParam === 'copy' || listParam === 'unknown' ? listParam : 'all'
  const history = params.get('history') ?? 'current'
  const dateBy = params.get('dateBy') ?? (['open', 'pending', 'all'].includes(status) ? 'entry' : 'exit'),
    sort = params.get('sort') ?? 'newest'
  const query: JournalQuery = {
    ...f.query,
    book,
    status,
    scope,
    history,
    dateBy,
    sort,
    list: book === 'paper' ? list : 'all',
  }
  const q = useJournal(query, !f.error),
    scanners = useScannerIndex(),
    markets = useMarkets()
  const update = (values: Record<string, string>) => {
    const next = updateJournalFilters(params, values)
    next.delete('trade')
    if (values.book) next.set('bookScope', values.book)
    setParams(next)
  }
  const selected = Number(params.get('trade')),
    id = Number.isSafeInteger(selected) && selected > 0 ? selected : null
  const show = (r: JournalRow) => {
    const next = new URLSearchParams(params)
    next.set('trade', String(r.id))
    setParams(next)
  }
  const classOf = useClassOf()
  // the market list narrows to the chosen asset class or sector, so "Meme" offers only meme coins
  const symbols = [
    ...new Set([
      ...(markets.data ?? []).map((m) => m.symbol),
      ...(q.data?.rows ?? []).map((r) => r.symbol),
      ...(f.symbol ? [f.symbol] : []),
    ]),
  ]
    .filter((s) => s === f.symbol || matchesClass(classOf(s), f.group, f.sector))
    .sort()
  const cols: Column<JournalRow>[] = [
    {
      key: 'id',
      header: 'Trade',
      render: (r) => (
        <button className="btn btn-xs" onClick={() => show(r)}>
          #{r.id} · detail
        </button>
      ),
    },
    {
      key: 'symbol',
      header: 'Market / scanner',
      render: (r) => (
        <span>
          <b>
            {r.symbol} · {r.tf}
          </b>{' '}
          <AssetChip symbol={r.symbol} withSector />
          <div className="small muted">
            {r.scannerName}{' '}
            {fixedSymbol === 'ETHUSD' && book === 'paper' && r.scannerId && (
              <Link to={ethLink('chart', r.tf, r.scannerId)}>Chart ↗</Link>
            )}
          </div>
          <SourceTag source={r.fleetSource} scale={r.entrySizeScale} />{' '}
          <span className="small">{r.evidenceScope}</span>
        </span>
      ),
    },
    {
      key: 'status',
      header: 'Status / side',
      render: (r) => (
        <span>
          <Pill>{r.status}</Pill>
          {r.archived && <Pill tone="warn">archived</Pill>}
          <div>{r.side ?? 'Unknown'}</div>
        </span>
      ),
    },
    {
      key: 'entry',
      header: 'Entry / placement',
      render: (r) =>
        r.entryAt === null ? (
          'Unknown'
        ) : (
          <span>
            <Time t={r.entryAt} mode="datetime" />
            <div>{price(r.entryPrice)}</div>
            {r.qty !== null && r.qty > 0 && <div className="small muted">{entryModel(r.source)}</div>}
          </span>
        ),
    },
    {
      key: 'exit',
      header: 'Exit / cancellation',
      render: (r) =>
        r.exitAt === null ? (
          '—'
        ) : (
          <span>
            <Time t={r.exitAt} mode="datetime" />
            <div>{price(r.exitPrice)}</div>
          </span>
        ),
    },
    {
      key: 'risk',
      header: 'Risk / margin · USD',
      numeric: true,
      render: (r) => (
        <span>
          {money(r.risk)}
          <div className="small muted">{money(r.margin)}</div>
        </span>
      ),
    },
    {
      key: 'sl',
      header: 'Original SL / targets',
      render: (r) => (
        <span>
          {price(r.slOriginal)}
          <div className="small muted">
            {r.targets?.length ? r.targets.map(price).join(' / ') : 'No targets recorded'}
          </div>
        </span>
      ),
    },
    {
      key: 'net',
      header: 'Closed net · USD',
      numeric: true,
      render: (r) => (
        <span>
          {r.net === null ? '—' : <Pnl value={r.net} />}{' '}
          {r.accountingPending && <Pill tone="warn">provisional</Pill>}
        </span>
      ),
    },
    {
      key: 'cost',
      header: 'Commission / funding',
      numeric: true,
      render: (r) => (
        <span>
          {money(r.commission)}
          <div className="small muted">{money(r.funding)}</div>
        </span>
      ),
    },
    {
      key: 'r',
      header: 'Net R / sampled net high',
      numeric: true,
      render: (r) => (
        <span>
          {r.r === null ? '—' : fmtR(r.r)}
          <div
            className="small muted"
            title="Sampled marked-net high; sparse marks are not an executable peak. Closing costs enter at the actual exit."
          >
            {r.peakCapture?.peakR == null ? 'Unverified high' : fmtR(r.peakCapture.peakR)}
          </div>
        </span>
      ),
    },
    {
      key: 'exitReason',
      header: 'Exit / ML',
      render: (r) => (
        <span>
          {r.exitReason ?? '—'}
          <div className="small muted">
            ML {r.mlProbability === null ? 'not recorded' : `${(r.mlProbability * 100).toFixed(1)}%`}
          </div>
        </span>
      ),
    },
  ]
  const advancedActive =
    !!f.reason ||
    scope !== 'all' ||
    list !== 'all' ||
    dateBy !== (['open', 'pending', 'all'].includes(status) ? 'entry' : 'exit')
  const filtersActive = [...params.keys()].some(
    (k) => !['book', 'trade'].includes(k) && !(fixedSymbol && k === 'symbol'),
  )
  const bookItems: Array<{ id: JournalBook; label: string }> = [
    { id: 'paper', label: 'Paper journal' },
    { id: 'shadow', label: 'Shadow journal' },
  ]
  const bookId: JournalBook = book === 'shadow' ? 'shadow' : 'paper'
  return (
    <>
      <Tabs
        value={bookId}
        onChange={(b) => update({ book: b })}
        items={paperOnly ? bookItems.slice(0, 1) : bookItems}
        label="Journal books"
        idPrefix="journal"
      />
      <TabPanel id={bookId} value={bookId} idPrefix="journal">
        <div className="stack">
          {exportOpen && (
            <div className="journal-export-wrap">
              <JournalExport
                fixedSymbol={fixedSymbol}
                key={book}
                query={query}
                total={q.data?.total}
                filterError={f.error}
              />
              {onExportClose && (
                <button className="btn btn-sm journal-export-close" onClick={onExportClose}>
                  Close export
                </button>
              )}
            </div>
          )}
          <Section
            variant="panel"
            className="trade-journal"
            title={`${book === 'shadow' ? 'Shadow' : 'Paper'} journal`}
            pad={false}
            actions={
              <div className="page-actions">
                <button
                  className="btn btn-sm"
                  onClick={() => update({ period: 'today', status: 'closed', reason: 'sl', dateBy: 'exit' })}
                >
                  Today's stops
                </button>
                <button className="btn btn-sm" onClick={() => setParams({ book })} disabled={!filtersActive}>
                  Clear filters
                </button>
              </div>
            }
          >
            <div className="jf">
              <Toolbar>
                <label>
                  History scope
                  <select
                    className="select"
                    aria-label="Journal history"
                    value={history}
                    onChange={(e) => update({ history: e.target.value })}
                  >
                    <option value="current">Current account period</option>
                    <option value="archived">Before account resets</option>
                    <option value="all">Current + archived</option>
                  </select>
                </label>
                <label>
                  Status
                  <select
                    className="select"
                    aria-label="Journal status"
                    value={status}
                    onChange={(e) =>
                      update({
                        status: e.target.value,
                        dateBy: ['open', 'pending', 'all'].includes(e.target.value) ? 'entry' : 'exit',
                      })
                    }
                  >
                    {['closed', 'all', 'open', 'pending', 'cancelled', 'voided'].map((s) => (
                      <option key={s}>{s}</option>
                    ))}
                  </select>
                </label>
                {!fixedSymbol && (
                  <>
                    <label>
                      Asset class
                      <select
                        className="select"
                        aria-label="Journal asset class"
                        value={f.group}
                        onChange={(e) => update({ group: e.target.value })}
                      >
                        <option value="">All classes</option>
                        {ASSET_GROUPS.map((g) => (
                          <option key={g.key} value={g.key} title={g.hint}>
                            {g.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Sector
                      <select
                        className="select"
                        aria-label="Journal sector"
                        value={f.sector}
                        onChange={(e) => update({ sector: e.target.value })}
                      >
                        <option value="">All sectors</option>
                        {ASSET_SECTORS.filter((s) => s.key !== 'other').map((s) => (
                          <option key={s.key} value={s.key}>
                            {s.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </>
                )}
                <label>
                  Market
                  <select
                    className="select"
                    aria-label="Journal market"
                    value={f.symbol}
                    disabled={!!fixedSymbol}
                    onChange={(e) => update({ symbol: e.target.value })}
                  >
                    {!fixedSymbol && <option value="">All markets</option>}
                    {(fixedSymbol ? [fixedSymbol] : symbols).map((s) => (
                      <option key={s}>{s}</option>
                    ))}
                  </select>
                </label>
                <label>
                  Timeframe
                  <select
                    className="select"
                    aria-label="Journal timeframe"
                    value={f.tf}
                    onChange={(e) => update({ tf: e.target.value })}
                  >
                    <option value="">All timeframes</option>
                    {(fixedSymbol === 'ETHUSD'
                      ? ETH_SCALPING_FRAMES
                      : [...new Set([...DELTA_TIMEFRAMES, ...(f.tf ? [f.tf] : [])])]
                    ).map((s) => (
                      <option key={s}>{s}</option>
                    ))}
                  </select>
                </label>
                <label>
                  Direction
                  <select
                    className="select"
                    aria-label="Journal direction"
                    value={f.side}
                    onChange={(e) => update({ side: e.target.value })}
                  >
                    <option value="">All directions</option>
                    <option value="long">Long</option>
                    <option value="short">Short</option>
                  </select>
                </label>
                <label>
                  Period
                  <select
                    className="select"
                    aria-label="Closing period"
                    value={f.period}
                    onChange={(e) => update({ period: e.target.value })}
                  >
                    {JOURNAL_PERIODS.map(([v, l]) => (
                      <option key={v} value={v}>
                        {l.replace('UTC', zone)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Sort all matches
                  <select
                    className="select"
                    aria-label="Journal sort"
                    value={sort}
                    onChange={(e) => update({ sort: e.target.value })}
                  >
                    <option value="newest">Newest first</option>
                    <option value="oldest">Oldest first</option>
                    <option value="worst">Largest losses first</option>
                    <option value="best">Largest profits first</option>
                  </select>
                </label>
                <label className="jf-wide">
                  Scanner
                  {fixedSymbol === 'ETHUSD' ? (
                    // The filter matches an exact ID and is the workspace focus: choose, never type.
                    <select
                      className="select"
                      aria-label="Journal scanner"
                      value={f.scanner}
                      onChange={(e) => update({ scanner: e.target.value })}
                    >
                      <option value="">All scanners</option>
                      {f.scanner && !scanners.data?.some((s) => s.id === f.scanner) && (
                        <option value={f.scanner}>{f.scanner}</option>
                      )}
                      {[...(scanners.data ?? [])]
                        .sort((a, b) => a.name.localeCompare(b.name))
                        .map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                          </option>
                        ))}
                    </select>
                  ) : (
                    <>
                      <input
                        className="input"
                        aria-label="Journal scanner"
                        list="journal-scanners"
                        value={f.scanner}
                        onChange={(e) => update({ scanner: e.target.value })}
                        placeholder="All scanners; pick a name or enter an exact ID"
                      />
                      <datalist id="journal-scanners">
                        {scanners.data?.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                          </option>
                        ))}
                      </datalist>
                    </>
                  )}
                </label>
                {f.period === 'custom' && (
                  <>
                    <label>
                      From ({zone})
                      <input
                        className="input"
                        type="date"
                        value={f.start}
                        onChange={(e) => update({ start: e.target.value })}
                      />
                    </label>
                    <label>
                      Through ({zone})
                      <input
                        className="input"
                        type="date"
                        value={f.end}
                        onChange={(e) => update({ end: e.target.value })}
                      />
                    </label>
                  </>
                )}
              </Toolbar>
              <details className="jf-more" open={advancedActive || undefined}>
                <summary>More filters{advancedActive ? ' (in use)' : ''}</summary>
                <Toolbar>
                  <label>
                    Exit reason
                    <select
                      className="select"
                      aria-label="Journal exit reason"
                      value={f.reason}
                      onChange={(e) => update({ reason: e.target.value })}
                    >
                      <option value="">All reasons</option>
                      {[
                        ...new Set([
                          'sl',
                          'trail',
                          'be',
                          'tp1',
                          'tp2',
                          'tp3',
                          'script_exit',
                          'script_flip',
                          'reversal',
                          'manual',
                          'liquidation',
                          'funding',
                          ...(f.reason ? [f.reason] : []),
                        ]),
                      ].map((s) => (
                        <option key={s}>{s}</option>
                      ))}
                    </select>
                  </label>
                  {book === 'paper' && (
                    <label>
                      Source
                      <select
                        className="select"
                        aria-label="Journal source"
                        value={list}
                        onChange={(e) => update({ list: e.target.value === 'all' ? '' : e.target.value })}
                      >
                        <option value="all">All entry origins</option>
                        <option value="own">Own list only</option>
                        <option value="copy">Copies only</option>
                        <option value="unknown">Origin unknown</option>
                      </select>
                    </label>
                  )}
                  <label>
                    Evidence
                    <select
                      className="select"
                      aria-label="Journal evidence scope"
                      value={scope}
                      onChange={(e) => update({ scope: e.target.value })}
                    >
                      <option value="all">All retained records</option>
                      <option value="evidence">Performance / incubator evidence</option>
                      <option value="watch">Watch-only</option>
                      <option value="plans">Plan comparisons</option>
                    </select>
                  </label>
                  <label>
                    Date basis
                    <select
                      className="select"
                      aria-label="Journal date basis"
                      value={dateBy}
                      onChange={(e) => update({ dateBy: e.target.value })}
                    >
                      <option value="exit">Exit / cancellation</option>
                      <option value="entry">Entry / placement</option>
                    </select>
                  </label>
                </Toolbar>
              </details>
            </div>
            {f.error ? (
              <div className="jf-pad">
                <Callout tone="warn" title="Fix the filter">
                  {f.error}
                </Callout>
              </div>
            ) : (
              <QueryState {...q} data={q.data} onRetry={() => q.refetch()}>
                {(d) => {
                  const s = d.summary,
                    pages = Math.max(1, Math.ceil(d.total / JOURNAL_PAGE_SIZE))
                  return (
                    <>
                      <div className="jf-pad">
                        <p role="note" aria-label="Journal history scope">
                          {history === 'all'
                            ? 'Current + archived: totals include retained trades from before account resets.'
                            : history === 'archived'
                              ? 'Archived only: these records belong to earlier account periods, not current exposure.'
                              : 'Current account period only: trades archived by account resets are excluded.'}{' '}
                          All dates means every date within this history scope.
                        </p>
                        <StatGrid min={190}>
                          <Stat
                            label="Matching records"
                            value={d.total.toLocaleString()}
                            sub={`${s.closed} closed · ${s.open} open · ${s.pending} pending · ${s.archived} archived`}
                          />
                          <Stat
                            label={`Closed net · ${book === 'shadow' ? 'synthetic ' : ''}USD`}
                            value={<Pnl value={s.net} />}
                            sub={`commission ${money(s.commission)} · funding ${s.unknownFunding ? 'incomplete' : money(s.funding)}`}
                          />
                          <Stat
                            label="Win rate"
                            value={s.winRate === null ? '—' : `${s.winRate.toFixed(1)}%`}
                            sub={`profit factor ${s.profitFactor === null ? (s.noLosses ? 'no losses' : '—') : s.profitFactor.toFixed(2)}`}
                          />
                          <Stat
                            label="Average R"
                            value={s.avgR === null ? '—' : fmtR(s.avgR)}
                            sub={`sum ${s.sumR === null ? '—' : fmtR(s.sumR)}`}
                          />
                        </StatGrid>
                      </div>
                      <p className="jf-pad small muted">
                        Paper and shadow fills are simulations. Their recorded source is shown at entry;
                        candle touches and public trades do not prove exchange queue fills. Sampled net highs
                        use marked P&amp;L after costs incurred, on the same dollar-risk basis as final net R.
                        Sparse marks omit the closing fee until exit and cannot establish an executable peak.
                        Missing or changed risk bases show unverified; legacy mixed peaks remain in exports
                        only.
                      </p>
                      <details className="jf-notes jf-pad">
                        <summary>How these totals are counted</summary>
                        <p className="small muted">
                          Totals and sorting cover all matching records, not just this page. Gross trading −
                          commission + recorded funding = realized net. Missing risk: {s.unknownRisk}; missing
                          funding detail: {s.unknownFunding}; missing net: {s.unknownNet}; provisional
                          exchange accounting: {s.accountingPending}. Exports include all matches.
                        </p>
                        <p className="small muted">
                          Every retained record in the selected history is available across pages. Archived
                          open / pending records describe the pre-reset state, not current exposure. Date
                          ranges use {zone}. Displayed timestamps use your local zone.{' '}
                          {book === 'shadow'
                            ? 'Shadow dollars are synthetic and do not represent account profit. All-record totals include watch-only and plan comparisons; choose Performance / incubator evidence to match performance scope.'
                            : 'Paper and shadow totals are kept separate.'}{' '}
                          Open and pending records do not count as closed profit.
                        </p>
                      </details>
                      <div className="journal-pagination">
                        <span>
                          {d.total
                            ? `${Math.min(d.offset + 1, d.total)}–${Math.min(d.offset + d.rows.length, d.total)} of ${d.total}`
                            : 'No matching records'}{' '}
                          · Page {f.page + 1} / {pages}
                        </span>
                        <div className="row gap">
                          <button
                            className="btn btn-sm"
                            disabled={f.page === 0}
                            onClick={() => update({ page: String(f.page - 1) })}
                          >
                            Previous
                          </button>
                          <button
                            className="btn btn-sm"
                            disabled={f.page >= pages - 1}
                            onClick={() => update({ page: String(f.page + 1) })}
                          >
                            Next
                          </button>
                          {f.page >= pages && (
                            <button className="btn btn-sm" onClick={() => update({ page: '' })}>
                              First page
                            </button>
                          )}
                        </div>
                      </div>
                      {d.rows.length === 0 ? (
                        <EmptyState
                          title="No records match these filters"
                          hint="Widen the period or status, or clear the filters to see every record in this book."
                          action={
                            <button className="btn btn-sm" onClick={() => setParams({ book })}>
                              Clear filters
                            </button>
                          }
                        />
                      ) : (
                        <DataTable
                          cardBreakpoint={2100}
                          pageSize={JOURNAL_PAGE_SIZE}
                          columns={cols}
                          rows={d.rows}
                          rowKey={(r) => r.id}
                          onRowClick={show}
                          emptyLabel="No records match these filters."
                          caption={`${book} journal`}
                        />
                      )}
                    </>
                  )
                }}
              </QueryState>
            )}
          </Section>
          {id !== null && (
            <JournalDetailPanel
              fixedSymbol={fixedSymbol}
              book={book}
              id={id}
              onClose={() => {
                const next = new URLSearchParams(params)
                next.delete('trade')
                setParams(next)
              }}
            />
          )}
        </div>
      </TabPanel>
    </>
  )
}
