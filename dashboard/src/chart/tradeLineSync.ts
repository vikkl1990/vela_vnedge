import { useEffect, useRef, useState } from 'react'
import type { Vela } from '@luxalgo/vela'
import type { TradeLine } from '../lib/tradeLines'

const COLOR: Record<TradeLine['role'], string> = {
  entry: '#1878f2',
  stop: '#e5484d',
  target: '#3fb950',
  pending: '#e0b04a',
}
type Held = { drawingId: string; sig: string; price: number }
type Record_ = { id: string; anchors?: Array<{ time: number; price: number }> }

/**
 * Decision 380: trade lines are horizontal-line drawings the chart owns. A draggable one reports
 * where it was dropped; the page decides what that means. Nothing here sends an order.
 *
 * The chart reports one `drawing:edited` when a drag ends. Our own updates raise it too, so a move
 * counts only when the drawing's price differs from the price we last gave it.
 */
export function useTradeLineSync(
  chart: Vela | null,
  lines: TradeLine[] | undefined,
  onMove: ((id: string, price: number) => void) | undefined,
) {
  const held = useRef(new Map<string, Held>())
  const owner = useRef<Vela | null>(null)
  const moveRef = useRef(onMove)
  // Our own lock and update calls raise `drawing:edited` too; those are not the user's.
  const syncing = useRef(false)
  const [resync, setResync] = useState(0)
  useEffect(() => {
    moveRef.current = onMove
  }, [onMove])

  useEffect(() => {
    if (!chart) return
    if (owner.current !== chart) {
      owner.current = chart
      held.current.clear()
    }
    const keyOf = (drawingId: string) => {
      for (const [key, h] of held.current) if (h.drawingId === drawingId) return key
      return null
    }
    const offEdited = chart.on('drawing:edited', ({ id }: { id: string }) => {
      const key = keyOf(id),
        h = key ? held.current.get(key) : undefined
      if (!key || !h || syncing.current) return
      const price = (chart.drawings.all() as Record_[]).find((d) => d.id === id)?.anchors?.[0]?.price
      if (typeof price !== 'number' || Math.abs(price - h.price) < 1e-9) return
      // Forget what we drew: the next sync puts the line where the page says it belongs.
      h.sig = ''
      moveRef.current?.(key, price)
      setResync((n) => n + 1)
    })
    // A line the user deleted, or one the chart dropped on a symbol change, is ours to put back.
    const offRemoved = chart.on('drawing:removed', ({ id }: { id: string }) => {
      const key = keyOf(id)
      if (!key || syncing.current) return
      held.current.delete(key)
      setResync((n) => n + 1)
    })
    const offReplaced = chart.on('drawing:replaced', () => {
      held.current.clear()
      setResync((n) => n + 1)
    })
    return () => {
      offEdited()
      offRemoved()
      offReplaced()
    }
  }, [chart])

  useEffect(() => {
    if (!chart || !chart.drawings.supported) return
    const d = chart.drawings
    const want = new Map((lines ?? []).map((l) => [l.id, l]))
    syncing.current = true
    try {
      for (const [key, h] of [...held.current]) {
        if (want.has(key)) continue
        held.current.delete(key)
        d.remove(h.drawingId)
      }
      const time = Date.now() - 60_000
      for (const l of want.values()) {
        const sig = JSON.stringify([l.price, l.label, l.role, l.draggable, l.align])
        const h = held.current.get(l.id)
        if (h?.sig === sig) continue
        const style = {
          lineColor: COLOR[l.role],
          lineWidth: l.role === 'entry' ? 2 : 1,
          lineStyle: l.draggable ? 'solid' : 'dashed',
        }
        const text = {
          value: l.label,
          color: COLOR[l.role],
          size: 'small',
          hAlign: l.align ?? 'right',
          vAlign: 'top',
        }
        if (h) {
          held.current.set(l.id, { drawingId: h.drawingId, sig, price: l.price })
          d.lock(h.drawingId, false)
          d.update(h.drawingId, { anchors: [{ time, price: l.price }], style, text } as never)
          d.lock(h.drawingId, !l.draggable)
        } else {
          const made = d.add('hline', {
            paneId: 'price',
            anchors: [{ time, price: l.price }],
            style,
            text,
          } as never)
          if (!made) continue
          held.current.set(l.id, { drawingId: made.id, sig, price: l.price })
          d.lock(made.id, !l.draggable)
        }
      }
    } catch (e) {
      console.warn('[vela] trade lines failed', e)
    } finally {
      syncing.current = false
    }
  }, [chart, lines, resync])

  // Lines belong to this page's orders: leave none behind for the next chart user.
  useEffect(
    () => () => {
      const c = owner.current
      if (!c) return
      try {
        for (const h of held.current.values()) c.drawings.remove(h.drawingId)
      } catch {
        /* the chart is already gone */
      }
      held.current.clear()
    },
    [],
  )
}

/**
 * A right-click on the price pane reports the price under the pointer and where the pointer is.
 * The chart has no context menu of its own in this setup; the page draws one.
 */
export function usePriceMenu(
  chart: Vela | null,
  container: HTMLElement | null,
  onMenu: ((price: number, x: number, y: number) => void) | undefined,
) {
  const menuRef = useRef(onMenu)
  useEffect(() => {
    menuRef.current = onMenu
  }, [onMenu])
  const active = !!onMenu
  useEffect(() => {
    if (!chart || !container || !active) return
    let price: number | null = null
    const off = chart.renderer.onCrosshairMove((e) => {
      price = e.paneKind === 'price' || e.paneKind === undefined ? e.price : null
    })
    const open = (e: MouseEvent) => {
      if (price === null || !Number.isFinite(price)) return
      e.preventDefault()
      menuRef.current?.(price, e.clientX, e.clientY)
    }
    container.addEventListener('contextmenu', open, true)
    return () => {
      off()
      container.removeEventListener('contextmenu', open, true)
    }
  }, [chart, container, active])
}
