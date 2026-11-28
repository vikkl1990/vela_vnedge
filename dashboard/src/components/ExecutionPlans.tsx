import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { api } from '../api/client'
import { REFRESH } from '../api/refreshPolicy'
import { fmtUsd as money, fmtFractionPct as pct } from '../lib/format'
import { Pill, QueryState, Section, Time } from './kit'

const stopLabel = (variant: string) =>
  variant === 'native' ? 'Scanner stop; ATR fallback' : variant === 'atr' ? 'ATR stop' : 'Current stop policy'
export function ExecutionPlans() {
  const q = useQuery({
    queryKey: ['execution-plans'],
    queryFn: api.executionPlans,
    refetchInterval: REFRESH.normal,
  })
  return (
    <Section variant="panel" title="Execution plan comparisons" actions={<Pill>Shadow research</Pill>}>
      <p className="small muted">
        One scanner run, separate readings or exit plans. Fixed reference equity, account margin sizing and
        full fees. These are independent experiments; totals are not a portfolio return. Account promotion
        remains separate.
      </p>
      <QueryState {...q} data={q.data} onRetry={() => q.refetch()} empty="Plan comparisons unavailable.">
        {(d) => (
          <>
            {d.configured.length === 0 && <p>No comparison plans configured.</p>}
            {(d.comparisons ?? []).map((c) => {
              const control = d.cohorts.find(
                (p) => p.id === c.controlId && p.signature === c.controlSignature,
              )
              const candidate = d.cohorts.find(
                (p) => p.id === c.candidateId && p.signature === c.candidateSignature,
              )
              return (
                <div key={c.group} style={{ marginBottom: 20 }}>
                  <strong>
                    {c.symbol} {c.tf} ·{' '}
                    {c.kind === 'reading'
                      ? 'Scanner reading comparison'
                      : c.kind === 'source-update'
                        ? 'Source comparison'
                        : c.kind === 'setup-lifecycle'
                          ? 'Setup invalidation comparison'
                          : c.kind === 'maker-fill'
                            ? 'Maker fill model comparison'
                            : c.kind === 'two-bar'
                              ? 'Two-bar exit comparison'
                              : c.kind === 'profit-floor'
                                ? 'Early profit-floor comparison'
                                : 'Profit-capture comparison'}
                  </strong>{' '}
                  <Pill>{c.enabled ? 'Forward shadow test' : 'Disabled'}</Pill>
                  <p className="small">
                    {c.controlLabel}: {money(control?.closed ? c.controlNet : null)} · {c.candidateLabel}:{' '}
                    {money(candidate?.closed ? c.candidateNet : null)}{' '}
                    <span className="muted">closed net, current policy versions</span>
                  </p>
                  <p className="small">
                    Source scans: {control?.scans ?? 0} control · {candidate?.scans ?? 0} candidate.
                    {control?.lastScanAt && (
                      <>
                        {' '}
                        Last control scan <Time t={control.lastScanAt} />.
                      </>
                    )}
                  </p>
                  {c.kind === 'setup-lifecycle' && candidate?.exitDelivery && (
                    <p className="small">
                      Confirmed exit instructions: {candidate.exitDelivery.done} delivered ·{' '}
                      {candidate.exitDelivery.pending} awaiting retry. Delivery requests a close; fills still
                      require fresh executable depth.
                    </p>
                  )}
                  <p className="small">
                    {c.sharedSignals} shared source signals · {c.unresolvedSignals} awaiting outcomes ·{' '}
                    {c.differentAdmissions} with different fill status · {c.controlOnly + c.candidateOnly}{' '}
                    seen by only one policy.
                  </p>
                  {c.matchedClosed === 0 ? (
                    <p className="small muted">
                      No closed matched trades yet. Fill accuracy, net profit and SL improvement remain
                      unproven.
                    </p>
                  ) : (
                    <p className="small">
                      Both trades closed on {c.matchedClosed} matched signals · candidate difference{' '}
                      {money(c.matchedDeltaNet)}. Matched net: {money(c.matchedControlNet)} →{' '}
                      {money(c.matchedCandidateNet)}. SL exits: {c.matchedControlStops} →{' '}
                      {c.matchedCandidateStops}. All losing trades: {c.matchedControlLosses} →{' '}
                      {c.matchedCandidateLosses}. Winners cut short: {c.matchedWinnersCut}. Entry mismatches
                      excluded: {c.matchedEntryMismatch}. Research only; excluded from promotion evidence.
                    </p>
                  )}
                  <p className="small muted">
                    The matched subset excludes unfilled and unfinished trades. Assess it alongside each
                    plan’s full net result, missed entries and drawdown. A historical improvement is not
                    forward proof.
                  </p>
                </div>
              )
            })}
            <div className="table-wrap">
              <table className="table table-dense">
                <thead>
                  <tr>
                    <th>Market / plan</th>
                    <th>Signals → placed → filled → closed</th>
                    <th>Open / pending</th>
                    <th>Net / fees</th>
                    <th>Average win / loss</th>
                    <th>Win rate / break-even rate</th>
                    <th>Average R / stops</th>
                    <th>Realized drawdown</th>
                    <th>Evidence / blockers</th>
                  </tr>
                </thead>
                <tbody>
                  {d.configured
                    .filter((p) => !d.cohorts.some((c) => c.id === p.id && c.signature === p.signature))
                    .map((p) => (
                      <tr key={p.id}>
                        <td>
                          {p.symbol} {p.tf}
                          <div>{p.scannerName}</div>
                          {p.label && <strong>{p.label}</strong>}
                          <div>
                            {stopLabel(p.variant)} · v{p.revision}
                          </div>
                          <div className="small muted" style={{ maxWidth: 320, whiteSpace: 'normal' }}>
                            {p.takeProfitLabel}
                          </div>
                        </td>
                        <td>0 → 0 → 0 → 0</td>
                        <td>0 / 0</td>
                        <td>—</td>
                        <td>—</td>
                        <td>—</td>
                        <td>—</td>
                        <td>—</td>
                        <td>
                          {p.configurationError ? (
                            <span className="neg">Configuration error: {p.configurationError}</span>
                          ) : !p.enabled ? (
                            'Disabled'
                          ) : p.sourceStatus !== 'ok' ? (
                            `Source ${p.sourceStatus}`
                          ) : (
                            'Waiting for a fresh source signal'
                          )}
                          <div className="small muted">
                            {p.lastSourceBar
                              ? `Source bar: ${new Date(p.lastSourceBar).toISOString().replace('T', ' ').slice(0, 16)} UTC`
                              : 'No completed source scan recorded'}
                          </div>
                          <div className="small muted">
                            Reference equity {money(p.referenceEquity)}
                            {p.maxStopLossPct !== undefined &&
                              ` · at most ${p.maxStopLossPct}% modeled stop risk`}
                          </div>
                        </td>
                      </tr>
                    ))}
                  {d.cohorts.map((c) => (
                    <tr key={`${c.id}:${c.signature}`}>
                      <td>
                        {c.symbol} {c.tf}
                        <div>{c.scannerName}</div>
                        {c.label && c.label !== c.id && <strong>{c.label}</strong>}
                        <div>
                          {stopLabel(c.variant)} · v{c.revision}
                        </div>
                        <div className="small muted" style={{ maxWidth: 320, whiteSpace: 'normal' }}>
                          {c.takeProfitLabel}
                        </div>
                        <div className="small muted" title={c.signature}>
                          {c.signature.slice(0, 8)}
                          {!d.configured.some(
                            (p) => p.enabled && p.id === c.id && p.signature === c.signature,
                          ) && ' · previous cohort'}
                        </div>
                        {c.readingVersion && (
                          <Link
                            className="btn btn-xs"
                            to={`/chart?symbol=${encodeURIComponent(c.symbol)}&tf=${encodeURIComponent(c.tf)}&cohort=${encodeURIComponent(`plan:${c.id}:v${c.revision}:${c.signature}`)}`}
                          >
                            Chart this reader / cohort
                          </Link>
                        )}
                      </td>
                      <td>
                        {c.signals} → {c.placed} → {c.filled} → {c.closed}
                      </td>
                      <td>
                        {c.open} / {c.pending}
                      </td>
                      <td className={c.net < 0 ? 'neg' : c.net > 0 ? 'pos' : ''}>
                        {money(c.closed ? c.net : null)} / {money(c.closed ? c.fees : null)}
                      </td>
                      <td>
                        {money(c.avgWin)} / {money(c.avgLoss)}
                        <div className="small muted">
                          {c.payoffRatio == null
                            ? 'Both wins and losses needed'
                            : `${c.payoffRatio.toFixed(2)}× payoff`}
                        </div>
                      </td>
                      <td title="Break-even win rate uses observed average net wins and losses. It is descriptive, not a forecast.">
                        {pct(c.winRate)} / {pct(c.breakEvenWinRate)}
                      </td>
                      <td>
                        {c.avgR == null ? '—' : `${c.avgR.toFixed(2)}R`} / {c.closed ? c.stops : '—'}
                      </td>
                      <td>{money(c.closed ? c.drawdown : null)}</td>
                      <td className="small">
                        <div>
                          {money(c.margin)} target margin · {c.leverage}× base · {money(c.referenceEquity)}{' '}
                          reference equity
                        </div>
                        {c.maxStopLossPct > 0 && (
                          <div>At most {c.maxStopLossPct}% modeled stop risk; gaps can exceed it</div>
                        )}
                        <div>
                          {c.executionVersion
                            ? `Depth execution v${c.executionVersion}`
                            : 'Legacy execution cohort'}
                          {c.readingVersion != null && ` · reading v${c.readingVersion}`}
                        </div>
                        <div>
                          {c.scans ?? 0} comparison scans
                          {c.lastScanAt && (
                            <>
                              {' '}
                              · <Time t={c.lastScanAt} />
                            </>
                          )}
                        </div>
                        <div>
                          {(c.scans ?? 0) > 0 && c.signals === 0
                            ? 'Source scanned; no fresh entry signal'
                            : 'Collecting evidence'}{' '}
                          · no automatic promotion
                        </div>
                        <details>
                          <summary>
                            {Object.values(c.reasons).reduce((n, v) => n + v, 0)} recorded decision reasons
                          </summary>
                          {Object.entries(c.reasons).map(([r, n]) => (
                            <div key={r}>
                              {n} × {r}
                            </div>
                          ))}
                        </details>
                        <div>
                          {c.positionIds.map((id) => (
                            <Link
                              key={id}
                              to={`/trades/${id}/replay`}
                              className="link"
                              style={{ marginRight: 8 }}
                            >
                              #{id} replay
                            </Link>
                          ))}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="small muted">
              Net and fees include closed trades only. Open positions are shown separately. Historical depth
              and funding coverage still limit backtests; prospective orders use the live feeds.
            </p>
          </>
        )}
      </QueryState>
    </Section>
  )
}

export function CostAudit() {
  const q = useQuery({
    queryKey: ['execution-plans'],
    queryFn: api.executionPlans,
    refetchInterval: REFRESH.normal,
  })
  return (
    <Section variant="panel" title="Paper execution costs">
      <QueryState {...q} data={q.data} onRetry={() => q.refetch()} empty="Cost audit unavailable.">
        {({ costs: d }) => (
          <>
            <p className="small muted">
              {d.offer === 'unverified-full-fees'
                ? 'Fee waiver enrollment is unverified: new closes pay full fees.'
                : d.offer === 'exchange-verified'
                  ? 'Delta API verified enrollment; eligible new closing fills receive the waiver.'
                  : d.offer === 'enrollment-recorded'
                    ? 'Fee offer enrollment is recorded; each closing fill still checks its timing and exclusions.'
                    : 'Fee waiver is off: full fees apply.'}{' '}
              Historical booked results are preserved.
            </p>
            {d.effectiveFrom !== null && (
              <p className="small">
                Applies to entries from <Time t={d.effectiveFrom} mode="full" />. BTC/ETH: 30 minutes; other
                eligible futures: 15 minutes. Entry fees remain payable. BTC fee vouchers are separate credits
                and are not booked as profit.
              </p>
            )}
            <p className="small muted">
              Latest 30 account positions. Break-even is the original full quantity plus standard exit
              commission; it excludes future funding and exit impact. Funding below is recorded funding. Price
              shortfall is already included in trade P&amp;L—do not subtract it again.
            </p>
            {!d.rows.length && (
              <p className="muted small">No account positions are available for this fee audit yet.</p>
            )}
            <div className="table-wrap">
              <table className="table table-dense">
                <thead>
                  <tr>
                    <th>Position</th>
                    <th>Entry / notional</th>
                    <th>Entry fee</th>
                    <th>Exit fee estimate / paid</th>
                    <th>Funding cost</th>
                    <th>Initial break-even</th>
                    <th>Observed price shortfall</th>
                  </tr>
                </thead>
                <tbody>
                  {d.rows.map((r) => (
                    <tr key={r.id}>
                      <td>
                        <Link to={`/trades/${r.id}/replay`}>
                          #{r.id} · {r.symbol} {r.tf}
                        </Link>
                        <div className="small muted">
                          {r.status} · {r.scannerId}
                        </div>
                      </td>
                      <td>
                        {r.entryLiquidity}
                        <div>{money(r.notional)}</div>
                      </td>
                      <td>{money(r.entryFee)}</td>
                      <td>
                        {money(r.estimatedExitFee)} / {money(r.exitFees)}
                        {r.waivedCloses > 0 && (
                          <div className="small muted">
                            {r.waivedCloses} eligible waived fills · {money(r.waivedFees)} saved
                          </div>
                        )}
                      </td>
                      <td>{money(r.fundingCost)}</td>
                      <td>
                        {r.breakEvenPrice?.toLocaleString(undefined, { maximumFractionDigits: 6 }) ??
                          'Not recorded'}
                      </td>
                      <td>
                        {money(r.priceShortfall)}
                        <div className="small muted">
                          {Math.round(r.priceCoverage * 100)}% of fills have a reference
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </QueryState>
    </Section>
  )
}
