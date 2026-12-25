import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useJournalDetail } from '../api/queries'
import { fmtR, fmtRecordedMoney as money, fmtRecordedPrice as price } from '../lib/format'
import { Callout, Pill, Pnl, QueryState, Section, Time } from './kit'
import { FillComparisons } from '../chart/FillComparisons'
import { SourceTag } from './SourceTag'

export function JournalDetailPanel({
  book,
  id,
  onClose,
  fixedSymbol,
}: {
  book: string
  id: number
  onClose: () => void
  fixedSymbol?: string
}) {
  const [comparison, setComparison] = useState(false)
  const q = useJournalDetail(book, id)
  const ref = useRef<HTMLElement>(null)
  useEffect(() => {
    if (ref.current) {
      const header = document.querySelector('.topbar')
      const headerHeight =
        header && getComputedStyle(header).position === 'sticky' ? header.getBoundingClientRect().height : 0
      ref.current.style.scrollMarginTop = `${headerHeight + 12}px`
      ref.current.scrollIntoView({ block: 'start' })
    }
    ref.current?.focus({ preventScroll: true })
  }, [book, id])
  return (
    <section
      id="journal-detail"
      className="journal-detail"
      ref={ref}
      tabIndex={-1}
      aria-label={`Trade ${id} detail`}
    >
      <Section
        variant="panel"
        title={`Trade #${id} · ${book} journal`}
        actions={
          <button className="btn btn-sm" onClick={onClose}>
            Close detail
          </button>
        }
      >
        <QueryState {...q} data={q.data} onRetry={() => q.refetch()}>
          {(d) => {
            const r = d.row
            if (fixedSymbol && r.symbol !== fixedSymbol) return <p>This trade belongs to another market.</p>
            return (
              <>
                <p>
                  <b>
                    {r.symbol} · {r.tf} · {r.side ?? 'Direction unknown'}
                  </b>{' '}
                  <Pill>{r.status}</Pill> {r.archived && <Pill tone="warn">Before account reset</Pill>}{' '}
                  <SourceTag source={r.fleetSource} scale={r.entrySizeScale} />{' '}
                  <Link
                    to={
                      fixedSymbol === 'ETHUSD'
                        ? `/eth-scalping?tf=${encodeURIComponent(r.tf)}&scanner=${encodeURIComponent(r.scannerId)}`
                        : `/scanners/${encodeURIComponent(r.scannerId)}`
                    }
                  >
                    {r.scannerName}
                  </Link>
                </p>
                {r.missingPosition && (
                  <Callout tone="warn" title="Order deleted">
                    This pending order was deleted. Its cancellation event survives, but prices, size and
                    placement time cannot be reconstructed.
                  </Callout>
                )}
                {r.accountingPending && (
                  <Callout tone="warn" title="Provisional result">
                    Exchange accounting is incomplete, so the reported P&amp;L may change.
                  </Callout>
                )}
                <div className="grid-2">
                  <dl className="kv-list">
                    <div>
                      <dt>{r.status === 'pending' ? 'Placed' : 'Entry'}</dt>
                      <dd>{r.entryAt === null ? 'Unknown' : <Time t={r.entryAt} mode="datetime" />}</dd>
                    </div>
                    <div>
                      <dt>Exit / cancellation</dt>
                      <dd>{r.exitAt === null ? 'Not recorded' : <Time t={r.exitAt} mode="datetime" />}</dd>
                    </div>
                    <div>
                      <dt>Entry → exit price</dt>
                      <dd>
                        {price(r.entryPrice)} → {price(r.exitPrice)}
                      </dd>
                    </div>
                    <div>
                      <dt>Original SL → current / final SL</dt>
                      <dd>
                        {price(r.slOriginal)} → {price(r.sl)}
                      </dd>
                    </div>
                    <div>
                      <dt>Targets</dt>
                      <dd>
                        {r.targets?.length
                          ? r.targets.map((p, i) => (
                              <div key={i}>
                                TP{i + 1}: {price(p)} · {targetStatus(r.targetLegs?.[i], r.targetFilled?.[i])}
                              </div>
                            ))
                          : 'Not recorded'}
                      </dd>
                    </div>
                    <div>
                      <dt>Levels source</dt>
                      <dd>{r.levelsSource ?? 'Unknown'}</dd>
                    </div>
                    <div>
                      <dt>Exit reason</dt>
                      <dd>{r.exitReason ?? 'Not exited'}</dd>
                    </div>
                  </dl>
                  <dl className="kv-list">
                    <div>
                      <dt>Contracts / remaining</dt>
                      <dd>
                        {r.qty ?? 'Unknown'} / {r.qtyOpen ?? 'Unknown'}
                      </dd>
                    </div>
                    <div>
                      <dt>Entry notional / derived margin</dt>
                      <dd>
                        {money(r.notional)} / {money(r.margin)}
                      </dd>
                    </div>
                    <div>
                      <dt>Recorded margin leverage</dt>
                      <dd>{r.marginLeverage === null ? 'Unknown' : `${r.marginLeverage}×`}</dd>
                    </div>
                    <div>
                      <dt>
                        {d.basketEntries?.length ? 'Basket risk at latest entry' : 'Original dollar risk'}
                      </dt>
                      <dd>{money(r.risk)}</dd>
                    </div>
                    <div>
                      <dt>Gross trading / commission</dt>
                      <dd>
                        {money(r.grossTrading)} / {money(r.commission)}
                      </dd>
                    </div>
                    <div>
                      <dt>Recorded funding cashflow</dt>
                      <dd>{money(r.funding)}</dd>
                    </div>
                    <div>
                      <dt>
                        {r.status === 'closed' ? 'Closed net' : 'Realized net so far (no open valuation)'}
                      </dt>
                      <dd>{r.realizedNet === null ? 'Unknown' : <Pnl value={r.realizedNet} />}</dd>
                    </div>
                    <div>
                      <dt title="Sampled marked P&L includes costs incurred at each observation, not a hypothetical closing fee. This is not an executable peak.">
                        Net R / sampled net high / legacy worst R
                      </dt>
                      <dd>
                        {r.r === null ? 'Unknown' : fmtR(r.r)} /{' '}
                        {r.peakCapture?.peakR == null ? 'Unknown' : fmtR(r.peakCapture.peakR)} /{' '}
                        {r.worstR === null ? 'Unknown' : fmtR(r.worstR)}
                      </dd>
                    </div>
                    <div>
                      <dt>Observed giveback</dt>
                      <dd>
                        {r.peakCapture?.givebackR == null
                          ? (r.peakCapture?.reason ?? 'Unverified')
                          : fmtR(r.peakCapture.givebackR)}
                      </dd>
                    </div>
                    <div>
                      <dt>ML probability at entry</dt>
                      <dd>
                        {r.mlProbability === null ? 'Not recorded' : `${(r.mlProbability * 100).toFixed(1)}%`}
                      </dd>
                    </div>
                  </dl>
                </div>
                {r.pending && (
                  <p>
                    Pending limit: {price(r.pending.price)} · expires{' '}
                    {r.pending.expiresAt === null ? (
                      'unknown'
                    ) : (
                      <Time t={r.pending.expiresAt} mode="datetime" />
                    )}
                  </p>
                )}
                {!!d.basketEntries?.length && (
                  <>
                    <h3>Basket entry ledger</h3>
                    <p className="muted">
                      One position, one shared margin budget. Each leg keeps its own fill and costs. Risk is
                      set at the latest confirmed entry; later funding charges or a price gap can produce a
                      loss beyond 1R. Expand the execution audit for the recorded calculation.
                    </p>
                    <div className="table-wrap">
                      <table className="table">
                        <thead>
                          <tr>
                            <th>Leg</th>
                            <th>Filled</th>
                            <th>Contracts</th>
                            <th>Price</th>
                            <th>Entry fee</th>
                            <th>Evidence</th>
                          </tr>
                        </thead>
                        <tbody>
                          {d.basketEntries.map((b) => (
                            <tr key={b.sequence}>
                              <td>{b.sequence}</td>
                              <td>
                                <Time t={b.at} mode="datetime" />
                              </td>
                              <td>{b.qty}</td>
                              <td>{price(b.price)}</td>
                              <td>{money(b.fee)}</td>
                              <td>{b.context?.audit ? 'Recorded' : 'Legacy: not retained'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </>
                )}
                <h3>Entry signal</h3>
                {d.signal ? (
                  <p>
                    <Time t={d.signal.at} mode="datetime" /> · {d.signal.label} · {d.signal.message} · Current
                    signal record: {d.signal.action}
                  </p>
                ) : (
                  <p className="muted">No retained signal is linked to this record.</p>
                )}
                <h3>Every recorded fill</h3>
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>Time</th>
                        <th>Reason</th>
                        <th>Contracts</th>
                        <th>Price</th>
                        <th>Commission</th>
                        <th>Fill P&amp;L / cashflow</th>
                        <th>Liquidity</th>
                        <th>Fee waiver</th>
                      </tr>
                    </thead>
                    <tbody>
                      {r.fills?.map((f, i) => (
                        <tr key={i}>
                          <td>
                            <Time t={f.at} mode="datetime" />
                          </td>
                          <td>{f.reason}</td>
                          <td>{f.qty}</td>
                          <td>{price(f.price)}</td>
                          <td>{money(f.fee)}</td>
                          <td>{money(f.pnl)}</td>
                          <td>{f.liquidity ?? 'Unknown'}</td>
                          <td>{f.feeWaived === undefined ? 'Unknown' : f.feeWaived ? 'Yes' : 'No'}</td>
                        </tr>
                      ))}
                      {!r.fills?.length && (
                        <tr>
                          <td colSpan={8}>
                            {r.fills === null ? 'Fill data unavailable.' : 'No fills recorded.'}
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
                <details>
                  <summary>Order ledger and execution prices ({d.orders.length})</summary>
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Time</th>
                          <th>Reason</th>
                          <th>Side</th>
                          <th>Qty</th>
                          <th>Fill</th>
                          <th>Role</th>
                          <th>Source</th>
                          <th>Bid / ask</th>
                        </tr>
                      </thead>
                      <tbody>
                        {d.orders.map((o) => (
                          <tr key={o.id}>
                            <td>
                              <Time t={o.at} mode="datetime" />
                            </td>
                            <td>{o.reason}</td>
                            <td>{o.side}</td>
                            <td>{o.qty}</td>
                            <td>{price(o.price)}</td>
                            <td>{o.liquidity ?? 'Unknown'}</td>
                            <td>{o.price_source ?? 'Unknown'}</td>
                            <td>
                              {price(o.bid)} / {price(o.ask)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </details>
                <h3>Decision timeline</h3>
                {d.decisions.length ? (
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Time</th>
                          <th>Stage</th>
                          <th>Reason</th>
                        </tr>
                      </thead>
                      <tbody>
                        {d.decisions.map((e, i) => (
                          <tr key={i}>
                            <td>
                              <Time t={e.at} mode="datetime" />
                            </td>
                            <td>{e.stage}</td>
                            <td>{e.reason ?? '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="muted">No decision events retained for this trade.</p>
                )}
                <p>
                  Path samples: {d.pathCoverage.samples}.{' '}
                  {!r.missingPosition && (
                    <Link className="btn btn-sm" to={`/trades/${r.id}/replay`}>
                      Replay trade path
                    </Link>
                  )}
                </p>
                {fixedSymbol && book === 'paper' && !r.missingPosition && !r.archived && (
                  <details onToggle={(e) => setComparison(e.currentTarget.open)}>
                    <summary>Fill verification and maker evidence</summary>
                    {comparison && <FillComparisons id={r.id} />}
                  </details>
                )}
                <details>
                  <summary>Frozen policy, ML features and entry execution audit</summary>
                  <p>
                    Scope: {r.evidenceScope} · Policy: {r.policyId ?? 'Not recorded'} · Configuration:{' '}
                    {r.configFingerprint ?? 'Not recorded'}
                  </p>
                  <pre className="small" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                    {JSON.stringify(
                      {
                        policy: d.policy,
                        features: d.features,
                        entryExecution: d.entryExecution,
                        entryFillEvidence: d.entryFillEvidence,
                        makerFillReports: d.makerFillReports,
                        basketEntries: d.basketEntries,
                      },
                      null,
                      2,
                    )}
                  </pre>
                </details>
                <p className="small muted">{d.caveats.join(' ')}</p>
              </>
            )
          }}
        </QueryState>
      </Section>
    </section>
  )
}

function targetStatus(planned?: number | null, qty?: number | null) {
  if (planned === 0 && !qty) return 'No allocation'
  if (qty == null) return 'Fill quantity unknown'
  if (planned == null) return qty ? `${qty} filled · allocation unknown` : 'No recorded fill'
  if (qty > planned) return `${qty} filled · check allocation of ${planned}`
  if (!qty) return `0 of ${planned} filled`
  return qty === planned ? `Filled · ${qty} contracts` : `Partial · ${qty} of ${planned} filled`
}
