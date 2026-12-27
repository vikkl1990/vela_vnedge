import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../api/client'
import { qk, usePositions } from '../api/queries'
import { useEthJournal } from '../api/useEthJournal'
import type { Position } from '../api/types'
import { useCanTrade } from '../auth/AuthGate'
import { Twice } from './Twice'
import { fmtRecordedPrice } from '../lib/format'
import {
  defaultDraft,
  draftLines,
  draftRefusal,
  draftReward,
  menuItems,
  moveRefusal,
  parseMove,
  pendingLines,
  positionLines,
  toTick,
  type Draft,
  type LineMove,
  type TradeLine,
} from '../lib/tradeLines'
import { useLiveTick } from '../sse/prices'

const TICK = 0.05
type OrderMove = Exclude<LineMove, { kind: 'draft' }>

/**
 * Decision 380: the desk's hand on the Cockpit chart. It returns the lines to draw, what to do when
 * one is dragged, and the panel that confirms every action. Nothing is sent on a drag alone.
 */
export function useChartTrade(tf: string): {
  lines: TradeLine[] | undefined
  onMove: (id: string, price: number) => void
  /** Undefined for a sign-in that cannot trade: the chart then keeps the browser's own menu. */
  onMenu: ((price: number, x: number, y: number) => void) | undefined
  panel: ReactNode
} {
  const canTrade = useCanTrade()
  const qc = useQueryClient()
  const positions = usePositions()
  const pending = useEthJournal(tf, 'pending')
  // Before the first live tick, the server's own mark on any ETH position stands in.
  const mark = useLiveTick('ETHUSD', positions.data?.find((p) => p.symbol === 'ETHUSD')?.markPrice).price
  const [draft, setDraft] = useState<Draft | null>(null)
  const [review, setReview] = useState(false)
  const [move, setMove] = useState<OrderMove | null>(null)
  const [note, setNote] = useState<{ tone: 'loss' | 'gain'; text: string } | null>(null)
  const [menu, setMenu] = useState<{ price: number; x: number; y: number } | null>(null)
  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    const key = (e: KeyboardEvent) => e.key === 'Escape' && close()
    window.addEventListener('pointerdown', close)
    window.addEventListener('keydown', key)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('pointerdown', close)
      window.removeEventListener('keydown', key)
      window.removeEventListener('scroll', close, true)
    }
  }, [menu])

  const open = useMemo(
    () => (positions.data ?? []).filter((p) => p.symbol === 'ETHUSD' && p.tf === tf && p.qtyOpen > 0),
    [positions.data, tf],
  )
  const resting = useMemo(() => pending.data?.rows ?? [], [pending.data])
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: qk.positions })
    void qc.invalidateQueries({ queryKey: ['eth-scalping', 'journal'] })
    void qc.invalidateQueries({ queryKey: ['eth-paper'] })
  }
  const failed = (what: string) => (e: Error) => setNote({ tone: 'loss', text: `${what}: ${e.message}` })

  const apply = useMutation({
    mutationFn: (m: OrderMove) =>
      m.kind === 'stop'
        ? api.moveStop(m.positionId, m.price)
        : api.moveTarget(m.positionId, m.index, m.price),
    onSuccess: (_d, m) => {
      setMove(null)
      setNote({
        tone: 'gain',
        text: m.kind === 'stop' ? 'Stop change sent. It takes effect once acknowledged.' : 'Target moved.',
      })
    },
    onError: failed('Not changed'),
    onSettled: refresh,
  })
  const part = useMutation({
    mutationFn: (v: { id: number; fraction: number }) => api.closePosition(v.id, v.fraction),
    onSuccess: () => setNote({ tone: 'gain', text: 'Close requested. It fills from the order book.' }),
    onError: failed('Close not confirmed'),
    onSettled: refresh,
  })
  const cancel = useMutation({
    mutationFn: (id: number) => api.cancelEthOrder(id),
    onSuccess: () => setNote({ tone: 'gain', text: 'Order cancelled.' }),
    onError: failed('Not cancelled'),
    onSettled: refresh,
  })
  const place = useMutation({
    mutationFn: (d: Draft) => api.ethManualOrder({ side: d.side, tf, sl: d.sl, tp: d.tp }),
    onSuccess: (r) => {
      setDraft(null)
      setReview(false)
      setNote({ tone: 'gain', text: r.action === 'pending' ? 'Order is working.' : 'Order filled.' })
    },
    onError: (e: Error) => {
      setReview(false)
      setNote({ tone: 'loss', text: `Order refused: ${e.message}` })
    },
    onSettled: refresh,
  })

  const lines = useMemo(() => {
    if (!canTrade) return undefined
    const moved = (l: TradeLine): TradeLine => {
      if (!move) return l
      const id =
        move.kind === 'stop' ? `pos:${move.positionId}:sl` : `pos:${move.positionId}:tp:${move.index}`
      return l.id === id ? { ...l, price: move.price, label: l.label + ' (confirm in panel)' } : l
    }
    return [
      ...open.flatMap((p, i) => positionLines(p, i)).map(moved),
      ...pendingLines(resting),
      ...(draft ? draftLines(draft) : []),
    ]
  }, [canTrade, open, resting, draft, move])

  const onMove = (id: string, raw: number) => {
    const m = parseMove(id, toTick(raw, TICK))
    if (!m) return
    setNote(null)
    if (m.kind === 'draft') {
      setReview(false)
      setDraft((d) =>
        d
          ? m.field === 'sl'
            ? { ...d, sl: m.price }
            : { ...d, tp: d.tp.map((t, i) => (i === m.index ? m.price : t)) }
          : d,
      )
      return
    }
    const p = open.find((row) => row.id === m.positionId)
    if (!p) return
    const refusal = moveRefusal(p, m, mark)
    if (refusal) {
      setMove(null)
      setNote({ tone: 'loss', text: refusal })
    } else setMove(m)
  }

  const refusal = draft ? draftRefusal(draft, mark) : null
  const reward = draft ? draftReward(draft, mark) : null
  const num = (v: string) => (v === '' ? 0 : Number(v))
  const levels = (p: Position) =>
    [
      p.sl != null ? `stop ${fmtRecordedPrice(p.sl)}` : 'no stop',
      ...p.tp.flatMap((t, i) => (t == null || p.tpHit?.[i] ? [] : [`T${i + 1} ${fmtRecordedPrice(t)}`])),
    ].join(' · ')

  const panel = !canTrade ? (
    <small>Entries are placed by the scanners. This sign-in cannot place or change orders.</small>
  ) : (
    <section className="ck-trade" aria-label="Chart trading">
      {menu && (
        <ul
          className="ck-menu"
          role="menu"
          aria-label="Chart price actions"
          style={{ left: menu.x, top: menu.y }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {menuItems(menu.price, mark, draft, TICK).map((item) => (
            <li key={item.label} role="none">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setNote(null)
                  setReview(false)
                  setDraft(item.draft)
                  setMenu(null)
                }}
              >
                {item.label}
              </button>
            </li>
          ))}
          {!menuItems(menu.price, mark, draft, TICK).length && (
            <li role="none" className="ck-empty">
              No live price yet.
            </li>
          )}
          <li role="none">
            <small>Opens the ticket. Nothing is sent.</small>
          </li>
        </ul>
      )}
      <h3>Trade from the chart · {tf}</h3>
      {note && (
        <p role={note.tone === 'loss' ? 'alert' : 'status'} className={'ck-trade-note ' + note.tone}>
          {note.text}
        </p>
      )}
      {move && (
        <div className="ck-trade-confirm" role="group" aria-label="Confirm level change">
          <span>
            Move #{move.positionId} {move.kind === 'stop' ? 'stop' : `target ${move.index + 1}`} to{' '}
            <b>{fmtRecordedPrice(move.price)}</b>?
          </span>
          <button
            type="button"
            className="btn btn-sm"
            disabled={apply.isPending}
            onClick={() => apply.mutate(move)}
          >
            {apply.isPending ? 'Sending' : 'Apply'}
          </button>
          <button type="button" className="btn btn-sm" onClick={() => setMove(null)}>
            Discard
          </button>
        </div>
      )}
      <ul className="ck-trade-list">
        {open.map((p) => (
          <li key={p.id}>
            <span>
              <b>
                #{p.id} {p.side}
              </b>{' '}
              {p.qtyOpen} open
              <small> · {levels(p)}</small>
            </span>
            <span className="ck-trade-actions">
              {[0.25, 0.5, 0.75].map((f) => (
                <Twice
                  key={f}
                  label={`${f * 100}%`}
                  confirm={`Close ${f * 100}% of #${p.id}`}
                  busy={part.isPending}
                  onConfirm={() => part.mutate({ id: p.id, fraction: f })}
                />
              ))}
            </span>
          </li>
        ))}
        {resting.map((r) => (
          <li key={'pend' + r.id}>
            <span>
              <b>
                #{r.id} {r.side}
              </b>{' '}
              {r.pending?.price != null ? 'limit ' + fmtRecordedPrice(r.pending.price) : 'waiting for fill'}
            </span>
            <span className="ck-trade-actions">
              <Twice
                label="Cancel"
                confirm={`Cancel order #${r.id}`}
                busy={cancel.isPending}
                onConfirm={() => cancel.mutate(r.id)}
              />
            </span>
          </li>
        ))}
        {!open.length && !resting.length && (
          <li className="ck-empty">No position or working order on {tf}.</li>
        )}
      </ul>
      {!draft ? (
        <div className="ck-trade-new">
          {(['long', 'short'] as const).map((side) => (
            <button
              key={side}
              type="button"
              className="btn btn-sm"
              disabled={mark === undefined}
              onClick={() => {
                setNote(null)
                setDraft(defaultDraft(side, mark!, TICK))
              }}
            >
              New {side}
            </button>
          ))}
          <small>
            Right-click the chart to start an order with its stop at that price. Drag a stop or target line to
            change it. Every change is confirmed here.
          </small>
        </div>
      ) : (
        <form
          className="ck-ticket"
          aria-label="Manual order ticket"
          onSubmit={(e) => {
            e.preventDefault()
            if (!refusal) setReview(true)
          }}
        >
          <strong>
            New {draft.side} at market · {tf}
          </strong>
          <label>
            Stop
            <input
              type="number"
              step={TICK}
              value={draft.sl || ''}
              onChange={(e) => {
                setReview(false)
                setDraft({ ...draft, sl: num(e.target.value) })
              }}
            />
          </label>
          {draft.tp.map((t, i) => (
            <label key={i}>
              Target {i + 1}
              <input
                type="number"
                step={TICK}
                value={t || ''}
                onChange={(e) => {
                  setReview(false)
                  setDraft({ ...draft, tp: draft.tp.map((old, j) => (j === i ? num(e.target.value) : old)) })
                }}
              />
            </label>
          ))}
          <small>
            {refusal ??
              `First target pays ${reward == null ? '–' : reward.toFixed(1)}R before fees. Size is set by the desk's margin rule, and the desk's own checks decide whether it opens.`}
          </small>
          <div className="ck-trade-actions">
            {review ? (
              <button
                type="button"
                className="btn btn-sm ck-armed"
                disabled={place.isPending}
                onClick={() => place.mutate(draft)}
              >
                {place.isPending
                  ? 'Sending'
                  : `Place ${draft.side} · stop ${fmtRecordedPrice(draft.sl)} · ${draft.tp.length} target${draft.tp.length > 1 ? 's' : ''}`}
              </button>
            ) : (
              <button type="submit" className="btn btn-sm" disabled={!!refusal}>
                Review order
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setDraft(null)
                setReview(false)
              }}
            >
              Discard
            </button>
          </div>
        </form>
      )}
    </section>
  )
  const onMenu = canTrade ? (price: number, x: number, y: number) => setMenu({ price, x, y }) : undefined
  return { lines, onMove, onMenu, panel }
}
