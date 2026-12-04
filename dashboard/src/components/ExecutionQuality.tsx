import { useExecutionQuality } from '../api/queries'
import { SignalTimelineButton } from './SignalTimeline'
import { fmtInt } from '../lib/format'
import { Pill, QueryState, Section, Time } from './kit'
export function ExecutionQualityPanel() {
  const q = useExecutionQuality()
  return (
    <Section
      variant="panel"
      title="Execution quality"
      actions={
        q.data ? (
          <span className="small muted">
            Updated <Time t={q.data.at} mode="ago" />
          </span>
        ) : null
      }
    >
      <QueryState {...q} data={q.data} onRetry={() => q.refetch()}>
        {(d) => {
          const pending = d.funding.counts.find((c) => c.status === 'pending')?.n ?? 0
          const unresolved = d.funding.counts.find((c) => c.status === 'unresolved')?.n ?? 0
          const applied = d.funding.counts.find((c) => c.status === 'applied')?.n ?? 0
          const missing = d.depth.books.filter((b) => !b.valid || !b.fresh).map((b) => b.symbol)
          const old = d.depth.stored.newest == null || d.at - d.depth.stored.newest > 30_000
          return (
            <div className="quality-grid">
              <section>
                <h3>Scanner timing · last 24 hours</h3>
                <p className="small muted">
                  Recorded timing only; no profitability or promotion evidence. Dispatch is time from candle
                  close to run request. Wait includes preparation, queueing and recovery.
                </p>
                {d.timing ? (
                  <>
                    <p className="small">
                      {d.timing.queued} buffered · {d.timing.dropped} dropped · {d.timing.failures} failed
                      diagnostic batches
                    </p>
                    {d.timing.scanners?.length ? (
                      <div className="table-wrap">
                        <table className="table">
                          <thead>
                            <tr>
                              <th>Scanner / frame</th>
                              <th>Runs</th>
                              <th>Max dispatch</th>
                              <th>Average worker</th>
                              <th>Max wait</th>
                              <th>Max close-to-result</th>
                            </tr>
                          </thead>
                          <tbody>
                            {d.timing.scanners.map((r) => (
                              <tr key={`${r.scannerId}:${r.tf}`}>
                                <td>
                                  {r.scannerId} · {r.tf}
                                </td>
                                <td>
                                  {r.observations} ({r.failures} failed)
                                </td>
                                <td>{(r.maxDispatchMs / 1000).toFixed(1)}s</td>
                                <td>{(r.averageWorkerMs / 1000).toFixed(1)}s</td>
                                <td>{(r.maxDispatchAndWaitMs / 1000).toFixed(1)}s</td>
                                <td>{(r.maxCompletionMs / 1000).toFixed(1)}s</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <p>Waiting for fresh scanner timing observations.</p>
                    )}
                    <details>
                      <summary>Slow database operations</summary>
                      <p className="small muted">
                        Synchronous operations taking at least 50 ms. Wall time includes CPU scheduling, disk
                        and lock waits; CPU time covers this process. These records identify candidates for
                        profiling, not a profitability verdict. Query values are never recorded.
                      </p>
                      {d.timing.operations?.length ? (
                        <div className="table-wrap">
                          <table className="table">
                            <thead>
                              <tr>
                                <th>Operation</th>
                                <th>Origin</th>
                                <th>Observations</th>
                                <th>Max wall / CPU</th>
                              </tr>
                            </thead>
                            <tbody>
                              {d.timing.operations.map((r) => (
                                <tr key={`${r.sqlHash}:${r.origin}`}>
                                  <td>{r.operation}</td>
                                  <td>{r.origin}</td>
                                  <td>{r.observations}</td>
                                  <td>
                                    {(r.maxMs / 1000).toFixed(2)}s / {(r.maxCpuMs / 1000).toFixed(2)}s
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      ) : (
                        <p>No retained slow database observations yet.</p>
                      )}
                    </details>
                    <details>
                      <summary>Tick-rounded level rejections</summary>
                      <p className="small muted">
                        Original signal levels; executable fill prices and market rules can differ. Admission
                        checks remain enforced.
                      </p>
                      {d.timing.levelRejections?.length ? (
                        <div className="table-wrap">
                          <table className="table">
                            <thead>
                              <tr>
                                <th>Signal</th>
                                <th>Scanner / market / frame</th>
                                <th>Signal price / stop</th>
                                <th>Signal targets</th>
                                <th>Reason</th>
                              </tr>
                            </thead>
                            <tbody>
                              {d.timing.levelRejections.map((r) => (
                                <tr key={r.id}>
                                  <td>
                                    <SignalTimelineButton id={r.id} />
                                  </td>
                                  <td>
                                    {r.scannerId} · {r.symbol} · {r.tf}
                                  </td>
                                  <td>
                                    {r.price ?? '–'} / {r.sl ?? '–'}
                                  </td>
                                  <td>{r.tp}</td>
                                  <td>{r.action}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      ) : (
                        <p>No retained tick-rounding rejections in this interval.</p>
                      )}
                    </details>
                  </>
                ) : (
                  <p>Scanner timing diagnostics unavailable.</p>
                )}
              </section>
              <section>
                <h3>Execution quotes</h3>
                {d.quotes ? (
                  <>
                    <Pill tone={d.quotes.fresh ? 'ok' : 'warn'}>
                      {d.quotes.l1} fresh L1 · {d.quotes.fallback} fallback ·{' '}
                      {d.quotes.total - d.quotes.fresh} stale
                    </Pill>
                    <p className="small muted">
                      Paper fills:{' '}
                      {d.fillSource === 'tape'
                        ? 'live trades with candle fallback'
                        : d.fillSource === 'candles'
                          ? 'candle updates'
                          : 'unavailable'}
                      . Quote freshness does not prove a full order could fill.
                    </p>
                    <details>
                      <summary>Quote sources, age and available contracts</summary>
                      <div className="table-wrap">
                        <table className="table">
                          <thead>
                            <tr>
                              <th>Market</th>
                              <th>Source</th>
                              <th>Age</th>
                              <th>Bid size</th>
                              <th>Ask size</th>
                              <th>Status</th>
                            </tr>
                          </thead>
                          <tbody>
                            {d.quotes.rows.map((r) => (
                              <tr key={r.symbol}>
                                <td>{r.symbol}</td>
                                <td>{r.source}</td>
                                <td>{(r.ageMs / 1000).toFixed(1)}s</td>
                                <td>{r.bidSize == null ? '–' : fmtInt(r.bidSize)}</td>
                                <td>{r.askSize == null ? '–' : fmtInt(r.askSize)}</td>
                                <td>{r.fresh ? 'Fresh' : 'Stale'}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </details>
                  </>
                ) : (
                  <p>Quote diagnostics unavailable.</p>
                )}
              </section>
              <section>
                <h3>Funding coverage</h3>
                <p>
                  <Pill tone={unresolved ? 'warn' : 'muted'}>
                    {applied} applied · {pending} pending · {unresolved} unresolved
                  </Pill>
                </p>
                <p className="small muted">
                  {d.funding.method} Pending records may be future settlements; overdue or unresolved records
                  need reconciliation.
                </p>
                <details>
                  <summary>Recent settlements and evidence</summary>
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Market</th>
                          <th>Settlement</th>
                          <th>Status</th>
                          <th>Source</th>
                          <th>Note</th>
                        </tr>
                      </thead>
                      <tbody>
                        {d.funding.recent.map((r) => (
                          <tr key={`${r.symbol}:${r.at}`}>
                            <td>{r.symbol}</td>
                            <td>
                              <Time t={r.at} mode="datetime" />
                            </td>
                            <td>
                              {r.status === 'pending' && r.at < d.at - 10_000
                                ? 'pending · overdue'
                                : r.status}
                            </td>
                            <td>{r.source}</td>
                            <td>{r.error ?? '–'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </details>
              </section>
              <section>
                <h3>Depth recording</h3>
                <Pill tone={missing.length || old || d.depth.droppedPending ? 'warn' : 'ok'}>
                  {missing.length
                    ? `Missing or stale snapshot: ${missing.join(', ')}`
                    : old
                      ? 'Recording stale or unavailable'
                      : 'Fresh snapshots available'}
                </Pill>
                <p className="small">
                  Scope: {d.depth.symbols.join(', ')} · {fmtInt(d.depth.stored.n)} retained events ·{' '}
                  {d.depth.failures} validation failures since restart · {d.depth.droppedPending} drops
                  awaiting recording · {d.depth.queued} queued
                </p>
                <p className="small">
                  Retained gaps:{' '}
                  {d.depth.gaps.length
                    ? d.depth.gaps.map((g) => `${g.symbol} ${g.n}`).join(', ')
                    : 'none in retained window'}
                </p>
                <p className="small muted">
                  {d.depth.retention}. A clean current snapshot does not establish complete historical
                  coverage.
                </p>
                {d.depth.stored.newest && (
                  <p className="small">
                    Last stored event <Time t={d.depth.stored.newest} mode="ago" />
                  </p>
                )}
              </section>
              <section>
                <h3>Durable replay archive</h3>
                {d.replay ? (
                  <>
                    <Pill
                      tone={
                        d.replay.lastError || !d.replay.lastSyncAt || d.at - d.replay.lastSyncAt > 30_000
                          ? 'warn'
                          : 'ok'
                      }
                    >
                      {d.replay.lastError
                        ? 'Capture needs attention'
                        : d.replay.lastSyncAt && d.at - d.replay.lastSyncAt <= 30_000
                          ? 'Recording observed events'
                          : 'Waiting for durable observations'}
                    </Pill>
                    <p className="small">
                      {d.replay.symbols.length} selected pairs · {fmtInt(d.replay.segments)} sealed segments ·{' '}
                      {(d.replay.bytes / 1024 ** 2).toFixed(1)} MiB · {d.replay.dropped} dropped events since
                      restart
                    </p>
                    {d.replay.lastError && <p className="small loss">{d.replay.lastError}</p>}
                    <p className="small muted">
                      {d.replay.retention.targetDays}-day target, bounded by{' '}
                      {Math.round(d.replay.retention.maxBytes / 1024 ** 3)} GiB. New collection starts at
                      deployment; historical gaps remain gaps.
                    </p>
                    {d.replay.oldest && (
                      <p className="small">
                        Sealed records from <Time t={d.replay.oldest} mode="datetime" /> to{' '}
                        {d.replay.newest ? <Time t={d.replay.newest} mode="datetime" /> : '–'}
                      </p>
                    )}
                    <details>
                      <summary>Capture scope and validity</summary>
                      <p className="small">{d.replay.symbols.join(', ')}</p>
                      <p className="small muted">{d.replay.coverage}</p>
                      <p className="small">
                        {d.replay.queuedBytes} bytes queued · {d.replay.prunedSegments} segments pruned since
                        restart. A retained segment does not establish uninterrupted market coverage.
                      </p>
                    </details>
                  </>
                ) : (
                  <p className="small muted">Archive status unavailable.</p>
                )}
              </section>
              <section>
                <h3>Legacy executor history</h3>
                <p className="small muted">
                  Historical executor imports lack verified account identity and are excluded from the
                  production observer. These records cannot certify reconciliation.
                </p>
                <p className="small">
                  {d.account.rows.reduce((n, r) => n + r.n, 0)} legacy records retained. The production
                  observer above reports the current saved account separately.
                </p>
              </section>
            </div>
          )
        }}
      </QueryState>
    </Section>
  )
}
