import { useEffect, useId, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../api/client'
import { REFRESH } from '../api/refreshPolicy'
import { Callout, ErrorState, Loading, Pill, Section, Time } from './kit'

export function SignalTimelineButton({ id }: { id: number }) {
  const [open, setOpen] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const title = useId()
  const query = useQuery({
    queryKey: ['signal-timeline', id],
    queryFn: () => api.signalTimeline(id),
    enabled: open,
    refetchInterval: open ? REFRESH.normal : false,
    retry: 1,
  })
  useEffect(() => {
    const d = dialog.current
    if (open && !d?.open) d?.showModal()
    if (!open && d?.open) d.close()
  }, [open])
  return (
    <>
      <button className="btn btn-sm" onClick={() => setOpen(true)} aria-label={`Signal ${id} timeline`}>
        Timeline
      </button>
      <dialog
        ref={dialog}
        className="dialog"
        aria-labelledby={title}
        onCancel={() => setOpen(false)}
        onClose={() => setOpen(false)}
      >
        <h2 id={title}>Signal #{id} timeline</h2>
        {query.isLoading && <Loading rows={4} />}
        {query.isError && <ErrorState error={query.error} onRetry={() => query.refetch()} />}
        {query.data && (
          <>
            <p>
              {query.data.symbol} · {query.data.tf} · {query.data.kind} · {query.data.origin}
            </p>
            <p>
              <b>{query.data.action}</b>
            </p>
            <div className="table-wrap">
              <table className="table table-dense">
                <caption>Receipt, decision and execution clocks</caption>
                <thead>
                  <tr>
                    <th>Stage</th>
                    <th>Time · local</th>
                    <th>Record</th>
                  </tr>
                </thead>
                <tbody>
                  {query.data.stages.map((s) => (
                    <tr key={s.key}>
                      <td>{s.label}</td>
                      <td>{s.at == null ? 'Unavailable' : <Time t={s.at} mode="datetime" />}</td>
                      <td>
                        <span className="small">{s.detail}</span>
                        <div className="small muted">{s.basis}</div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!!query.data.fills.length && (
              <div className="table-wrap">
                <table className="table table-dense">
                  <caption>Attributed order and funding records</caption>
                  <thead>
                    <tr>
                      <th>Time · local</th>
                      <th>Reason</th>
                      <th>Quantity</th>
                      <th>Price</th>
                      <th>Model</th>
                    </tr>
                  </thead>
                  <tbody>
                    {query.data.fills.map((f) => (
                      <tr key={f.id}>
                        <td>
                          <Time t={f.at} mode="datetime" />
                        </td>
                        <td>{f.reason}</td>
                        <td>{f.qty}</td>
                        <td>{f.price}</td>
                        <td>{f.source ?? 'Unavailable'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="small muted">
              Attempts: {query.data.attempts ?? 'unavailable'}. Source:{' '}
              {query.data.sourceHash ?? 'unavailable'}.
            </p>
            {query.data.limits.map((s) => (
              <p className="small muted" key={s}>
                {s}
              </p>
            ))}
          </>
        )}
        <div className="dialog-actions">
          <button className="btn" onClick={() => setOpen(false)}>
            Close timeline
          </button>
        </div>
      </dialog>
    </>
  )
}

export function SelectionStudyPanel() {
  const q = useQuery({
    queryKey: ['selection-study'],
    queryFn: api.selectionStudy,
    refetchInterval: REFRESH.normal,
    retry: 1,
  })
  return (
    <Section title="Shadow candidate selection" variant="panel">
      <p className="small muted">
        Observation only. Current paper selection, risk and evidence checks stay in effect.
      </p>
      {q.isLoading && <Loading rows={2} />}
      {q.isError && <ErrorState error={q.error} onRetry={() => q.refetch()} />}
      {q.data && (
        <>
          <Callout tone="warn">
            <b>Not proven for paper.</b> {q.data.windows} recent windows · {q.data.changedChoices} changed
            choices · {q.data.comparablePortfolioReplays} validated portfolio replays.
          </Callout>
          {q.data.limitations.map((s) => (
            <p className="small muted" key={s}>
              {s}
            </p>
          ))}
          <div className="table-wrap">
            <table className="table table-dense">
              <thead>
                <tr>
                  <th>Selection cutoff · local</th>
                  <th>Side</th>
                  <th>Candidates</th>
                  <th>Current paper</th>
                  <th>Shadow choice</th>
                  <th>Evidence</th>
                </tr>
              </thead>
              <tbody>
                {q.data.recent.slice(0, 20).map((w) => (
                  <tr key={w.id}>
                    <td>
                      <Time t={w.at} mode="datetime" />
                    </td>
                    <td>{w.side}</td>
                    <td>{w.candidates}</td>
                    <td>
                      {w.controlSignalId ? (
                        <SignalTimelineButton id={w.controlSignalId} />
                      ) : (
                        'No admission by cutoff'
                      )}
                    </td>
                    <td>
                      {w.candidateSignalId ? (
                        <SignalTimelineButton id={w.candidateSignalId} />
                      ) : (
                        'Unavailable'
                      )}
                    </td>
                    <td>
                      <Pill tone={w.changed ? 'warn' : 'neutral'}>{w.status}</Pill>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!q.data.recent.length && <p>No sealed selection windows yet.</p>}
          </div>
        </>
      )}
    </Section>
  )
}
