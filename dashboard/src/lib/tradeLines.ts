import type { Position } from '../api/types.ts'

/** A price line the desk can act on from the chart (decision 380). */
export interface TradeLine {
  id: string
  price: number
  label: string
  role: 'entry' | 'stop' | 'target' | 'pending'
  /** A line that is not draggable is locked on the chart. */
  draggable: boolean
  /** Where the label sits along the line, so two positions' labels do not share a spot. */
  align?: 'left' | 'center' | 'right'
}
export type LineMove =
  | { kind: 'stop'; positionId: number; price: number }
  | { kind: 'target'; positionId: number; index: number; price: number }
  | { kind: 'draft'; field: 'sl' | 'tp'; index: number; price: number }

export interface Draft {
  side: 'long' | 'short'
  sl: number
  tp: number[]
}

const ok = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0
export const toTick = (price: number, tick = 0.05) =>
  Number((Math.round(price / tick) * tick).toFixed(Math.max(0, Math.ceil(-Math.log10(tick)))))

const SLOTS = ['right', 'center', 'left'] as const

/**
 * Working stop and unfilled, funded targets drag; the entry is shown and locked. A target that
 * carries no contracts cannot fill and is left to the panel. `slot` is the position's place among
 * those drawn, and sets where its labels sit.
 */
export function positionLines(p: Position, slot = 0): TradeLine[] {
  const align = SLOTS[slot % SLOTS.length]
  const lines: TradeLine[] = [
    {
      id: `pos:${p.id}:entry`,
      price: p.entryPrice,
      label: `#${p.id} ${p.side}`,
      role: 'entry',
      draggable: false,
      align,
    },
  ]
  if (ok(p.sl))
    lines.push({
      id: `pos:${p.id}:sl`,
      price: p.sl,
      label: `#${p.id} stop`,
      role: 'stop',
      draggable: true,
      align,
    })
  p.tp?.forEach((tp, i) => {
    if (!ok(tp) || p.tpHit?.[i] || (p.legs?.[i] ?? 1) <= 0) return
    lines.push({
      id: `pos:${p.id}:tp:${i}`,
      price: tp,
      label: `#${p.id} T${i + 1}`,
      role: 'target',
      draggable: true,
      align,
    })
  })
  return lines
}

/** A resting entry at its limit price. It is cancelled from the panel, not dragged. */
export function pendingLines(
  rows: Array<{ id: number; side: string | null; pending?: { price?: number | null } | null }>,
): TradeLine[] {
  return rows
    .filter((r) => ok(r.pending?.price))
    .map((r) => ({
      id: `pend:${r.id}`,
      price: r.pending!.price!,
      label: `#${r.id} limit`,
      role: 'pending' as const,
      draggable: false,
    }))
}

export function draftLines(d: Draft): TradeLine[] {
  return [
    {
      id: 'draft:sl',
      price: d.sl,
      label: 'new stop',
      role: 'stop' as const,
      draggable: true,
      align: 'left' as const,
    },
    ...d.tp.map((price, i) => ({
      id: `draft:tp:${i}`,
      price,
      label: `new T${i + 1}`,
      role: 'target' as const,
      draggable: true,
      align: 'left' as const,
    })),
  ].filter((l) => ok(l.price))
}

/** Which order a dragged line belongs to. Lines that do not drag return null. */
export function parseMove(id: string, price: number): LineMove | null {
  if (!ok(price)) return null
  const part = id.split(':')
  if (part[0] === 'draft')
    return part[1] === 'sl'
      ? { kind: 'draft', field: 'sl', index: 0, price }
      : part[1] === 'tp'
        ? { kind: 'draft', field: 'tp', index: Number(part[2]), price }
        : null
  if (part[0] !== 'pos') return null
  const positionId = Number(part[1])
  if (part[2] === 'sl') return { kind: 'stop', positionId, price }
  if (part[2] === 'tp') return { kind: 'target', positionId, index: Number(part[3]), price }
  return null
}

/** The server decides; this says the same thing sooner, before a request is sent. */
export function moveRefusal(p: Position, move: LineMove, mark: number | undefined): string | null {
  const long = p.side === 'long'
  if (move.kind === 'stop') {
    if (!ok(p.sl)) return 'This position has no working stop to move.'
    if (long ? move.price <= p.sl : move.price >= p.sl) return 'A stop can only be moved towards the price.'
    if (mark !== undefined && (long ? move.price >= mark : move.price <= mark))
      return 'That stop is through the current price. Close the position instead.'
    return null
  }
  if (move.kind === 'target') {
    if (p.tpHit?.[move.index]) return 'That target has already filled.'
    if (mark !== undefined && (long ? move.price <= mark : move.price >= mark))
      return 'That target is through the current price.'
    const before = p.tp[move.index - 1],
      after = p.tp[move.index + 1]
    if (ok(before) && (long ? move.price <= before : move.price >= before))
      return 'A target must stay beyond the one before it.'
    if (ok(after) && (long ? move.price >= after : move.price <= after))
      return 'A target must stay inside the one after it.'
    return null
  }
  return null
}

/** A starting ticket: stop 0.4% away, targets at 0.4% and 0.8%, on the tick. */
export function defaultDraft(side: 'long' | 'short', price: number, tick = 0.05): Draft {
  const dir = side === 'long' ? 1 : -1
  return {
    side,
    sl: toTick(price * (1 - dir * 0.004), tick),
    tp: [toTick(price * (1 + dir * 0.004), tick), toTick(price * (1 + dir * 0.008), tick)],
  }
}

/** The shape the server also checks: stop on the losing side, targets stepping away in order. */
export function draftRefusal(d: Draft, mark: number | undefined): string | null {
  if (mark === undefined) return 'No live price yet.'
  if (!ok(d.sl)) return 'Set a stop.'
  if (!d.tp.length || !d.tp.every(ok)) return 'Set at least one target.'
  const long = d.side === 'long'
  if (long ? d.sl >= mark : d.sl <= mark) return 'The stop is on the wrong side of the price.'
  let last = mark
  for (const t of d.tp) {
    if (long ? t <= last : t >= last) return 'Targets must step away from the price in order.'
    last = t
  }
  return null
}

/** Reward to risk of the first target against the stop, from the current price. */
export function draftReward(d: Draft, mark: number | undefined): number | null {
  if (mark === undefined || !ok(d.sl) || !ok(d.tp[0])) return null
  const risk = Math.abs(mark - d.sl)
  return risk > 0 ? Math.abs(d.tp[0] - mark) / risk : null
}

export interface MenuItem {
  label: string
  /** The ticket this choice leaves open. */
  draft: Draft
}

/**
 * What a right-click at a price offers. With no ticket open, a price below the market starts a long
 * with its stop there and one above starts a short, with targets at one and two times that risk.
 * With a ticket open, the price can become its stop or one of its targets. Nothing here sends an order.
 */
export function menuItems(
  price: number,
  mark: number | undefined,
  draft: Draft | null,
  tick = 0.05,
): MenuItem[] {
  if (!ok(price) || mark === undefined) return []
  const at = toTick(price, tick)
  if (!draft) {
    if (at === toTick(mark, tick)) return []
    const side = at < mark ? 'long' : 'short',
      dir = side === 'long' ? 1 : -1,
      risk = Math.abs(mark - at)
    return [
      {
        label: `New ${side} · stop ${at}`,
        draft: { side, sl: at, tp: [toTick(mark + dir * risk, tick), toTick(mark + dir * 2 * risk, tick)] },
      },
    ]
  }
  const long = draft.side === 'long',
    losing = long ? at < mark : at > mark
  if (losing) return [{ label: `Stop at ${at}`, draft: { ...draft, sl: at } }]
  return draft.tp.map((_, i) => ({
    label: `Target ${i + 1} at ${at}`,
    draft: { ...draft, tp: draft.tp.map((t, j) => (j === i ? at : t)) },
  }))
}
