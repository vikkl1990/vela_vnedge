import type {
  DrawingLabel,
  DrawingLine,
  NativeIndicatorContext,
  NativeIndicatorDescriptor,
  NativeIndicatorOutput,
  TimelineMark,
} from '@luxalgo/vela'
import type { ScriptTrade } from '../../../shared/willyLifecycle.ts'
import type { JournalRow } from '../api/journal.ts'
import { fmtRecordedPrice } from '../lib/format.ts'
import { velaToDeltaTf } from '../lib/timeframes.ts'

/**
 * The script's own alert lifecycle, replayed by the server on closed bars and drawn beside the bot's
 * recorded fills. Everything here is script-reported: no fill, price or close is invented.
 */
export const SCRIPT_LIFECYCLE = 'vnedge.script-lifecycle'
export const SCRIPT_LIFECYCLE_GROUP = 'script-lifecycle'
export const SCRIPT_LIFECYCLE_NOTE = 'Script-reported · not a bot fill'

/** Deliberately unlike the bot's position lines (blue entry, red stop, green targets, amber peak). */
export const SCRIPT_COLOR = { entry: '#22d3ee', stop: '#f472b6', target: '#84cc16', exit: '#fb923c' }
/** Drawing more than this many trades per script adds clutter, not information. */
const MAX_DRAWN_TRADES = 150

const TERMINAL = ['tp3', 'sl', 'be', 'flip', 'close']
const EVENT_LABEL: Record<string, string> = {
  tp1: 'TP1',
  tp2: 'TP2',
  tp3: 'TP3',
  stop_update: 'stop moved',
  sl: 'SL',
  be: 'BE stop-out',
  flip: 'flip',
  close: 'close',
}
const eventLabel = (type: string) => EVENT_LABEL[type] ?? type
const price = (v: number | null | undefined) => (v == null ? 'price not reported' : fmtRecordedPrice(v))
/** Progress events only. The terminal event is carried by `exit`. */
const steps = (trade: ScriptTrade) => trade.events.filter((e) => !TERMINAL.includes(e.type))
const byEntry = (trades: readonly ScriptTrade[]) => [...trades].sort((a, b) => a.entryTime - b.entryTime)

/**
 * A script holds one trade at a time. An earlier trade with no reported exit was replaced without
 * the script saying how, so it is shown as "no exit reported" instead of as a running trade.
 */
export function supersededTrades(trades: readonly ScriptTrade[]): Set<string> {
  const sorted = byEntry(trades)
  return new Set(sorted.filter((t, i) => !t.exit && i < sorted.length - 1).map((t) => t.id))
}

/** "TP1 · stop moved · BE stop-out", "SL", "open". */
export function scriptOutcome(trade: ScriptTrade, superseded = false): string {
  return [
    ...steps(trade).map((e) => eventLabel(e.type)),
    trade.exit ? eventLabel(trade.exit.type) : superseded ? 'no exit reported' : 'open',
  ].join(' · ')
}

/** What the script had reported by `cursor` (a bar open time). Used so a bar replay shows no future. */
export function clipScriptTrades(trades: readonly ScriptTrade[], cursor: number): ScriptTrade[] {
  return trades
    .filter((t) => t.entryTime <= cursor)
    .map((t) => ({
      ...t,
      events: t.events.filter((e) => e.time <= cursor),
      exit: t.exit && t.exit.time <= cursor ? t.exit : null,
    }))
}

export interface LifecycleMarkContext {
  scannerId: string
  title: string
  tf: string
}

/** Timeline marks: entry (S), TP1/TP2/TP3 (1/2/3), stop moved (m) and the script's own exit (s). */
export function scriptLifecycleMarks(
  trades: readonly ScriptTrade[],
  ctx: LifecycleMarkContext,
): TimelineMark[] {
  const head = `SCRIPT LIFECYCLE · ${ctx.title} · ${ctx.tf}`
  const mark = (id: string, time: number, title: string, letter: string, lines: string[]): TimelineMark => {
    const text = [head, ...lines, SCRIPT_LIFECYCLE_NOTE].join('\n')
    return {
      id: `script-${ctx.scannerId}-${ctx.tf}-${id}`,
      time,
      group: SCRIPT_LIFECYCLE_GROUP,
      title: `${title} · ${ctx.title} · ${ctx.tf}`,
      glyph: { color: SCRIPT_COLOR.entry, letter },
      tooltip: text,
      content: { text },
    }
  }
  return trades.flatMap((t) => {
    const levels = `${t.side} · entry ${price(t.entryPrice)} · stop ${price(t.stop)} · TP1 ${price(t.targets[0])} · TP2 ${price(t.targets[1])} · TP3 ${price(t.targets[2])}`
    const out = [mark(`${t.id}-entry`, t.entryTime, 'Script entry', 'S', [levels])]
    steps(t).forEach((e, i) => {
      const moved = e.type === 'stop_update'
      out.push(
        mark(
          `${t.id}-${e.type}-${i}`,
          e.time,
          moved ? 'Script stop moved' : `Script ${eventLabel(e.type)}`,
          moved ? 'm' : e.type.replace(/^tp/, '').slice(0, 1),
          [
            levels,
            moved ? `Stop moved to ${price(e.price)}` : `${eventLabel(e.type)} reported at ${price(e.price)}`,
          ],
        ),
      )
    })
    if (t.exit)
      out.push(
        mark(`${t.id}-exit`, t.exit.time, 'Script exit', t.exit.type === 'tp3' ? '3' : 's', [
          levels,
          `${t.side} exit: ${eventLabel(t.exit.type)} at ${price(t.exit.price)}`,
        ]),
      )
    return out
  })
}

export interface LifecycleLine {
  id: string
  role: 'entry' | 'stop' | 'tp1' | 'tp2' | 'tp3'
  x1: number
  x2: number
  y: number
}
export interface LifecycleLabel {
  id: string
  kind: 'entry' | 'exit'
  side: 'long' | 'short'
  x: number
  y: number
  text: string
  tooltip: string
}
export interface LifecycleDrawing {
  lines: LifecycleLine[]
  labels: LifecycleLabel[]
}

/**
 * Horizontal entry, stop and target lines per trade, from its entry bar to its reported exit, or to
 * `through` while it is still open. The stop steps to the amended level where the script moved it.
 */
export function scriptLifecycleDrawing(trades: readonly ScriptTrade[], through: number): LifecycleDrawing {
  const lines: LifecycleLine[] = []
  const labels: LifecycleLabel[] = []
  const sorted = byEntry(trades)
  sorted.forEach((t, i) => {
    const next = sorted[i + 1]
    // A replaced trade with no reported exit stops at its replacement; it is not drawn as running.
    const end = Math.max(t.entryTime, t.exit ? t.exit.time : next ? next.entryTime : through)
    const levels = `entry ${price(t.entryPrice)} · stop ${price(t.stop)} · TP ${t.targets.map(price).join(' / ')}`
    lines.push({ id: `${t.id}:entry`, role: 'entry', x1: t.entryTime, x2: end, y: t.entryPrice })
    let stop = t.stop
    let from = t.entryTime
    let step = 0
    for (const e of t.events) {
      if (e.type !== 'stop_update' || e.price == null || e.price === stop || e.time > end) continue
      const at = Math.max(from, e.time)
      if (at > from) lines.push({ id: `${t.id}:stop:${step++}`, role: 'stop', x1: from, x2: at, y: stop })
      from = at
      stop = e.price
    }
    // A move reported on the last drawn bar has no later bar to run along.
    if (end > from || !step)
      lines.push({ id: `${t.id}:stop:${step}`, role: 'stop', x1: from, x2: end, y: stop })
    t.targets.forEach((target, n) =>
      lines.push({
        id: `${t.id}:tp${n + 1}`,
        role: (['tp1', 'tp2', 'tp3'] as const)[n],
        x1: t.entryTime,
        x2: end,
        y: target,
      }),
    )
    labels.push({
      id: `${t.id}:entry-label`,
      kind: 'entry',
      side: t.side,
      x: t.entryTime,
      y: t.entryPrice,
      text: t.side === 'long' ? 'Long' : 'Short',
      tooltip: `Script ${t.side} entry · ${levels}\n${SCRIPT_LIFECYCLE_NOTE}`,
    })
    if (!t.exit) return
    // Without a reported price the exit sits on the level it names; a flip or close names none.
    const at =
      t.exit.price ??
      (t.exit.type === 'sl' || t.exit.type === 'be' ? stop : t.exit.type === 'tp3' ? t.targets[2] : null)
    if (at == null) return
    labels.push({
      id: `${t.id}:exit-label`,
      kind: 'exit',
      side: t.side,
      x: t.exit.time,
      y: at,
      text: eventLabel(t.exit.type),
      tooltip: `Script ${t.side} exit: ${eventLabel(t.exit.type)} at ${price(t.exit.price)}${
        t.exit.price == null ? ` · drawn at ${price(at)}` : ''
      }\n${SCRIPT_LIFECYCLE_NOTE}`,
    })
  })
  return { lines, labels }
}

export interface LifecycleMatch {
  trade: ScriptTrade
  /** The bot trade of the same side entered on the script's entry bar or the next one. */
  bot: JournalRow | null
  /** Bot minus script. Null where either side has no value. */
  diff: {
    entryPrice: number | null
    stop: number | null
    exitPrice: number | null
    exitReason: { script: string | null; bot: string | null }
  } | null
}

/**
 * A script reports an entry on a bar; the bot can only act once that bar has closed. A bot trade is
 * paired when it has the same side and entered on the script's entry bar or the following bar.
 * Each bot trade is paired at most once. Pairing is a visual association, never proof of parity.
 */
export function matchBotTrades(
  trades: readonly ScriptTrade[],
  rows: readonly JournalRow[],
  tfMs: number,
): LifecycleMatch[] {
  const used = new Set<JournalRow>()
  const bar = (at: number) => Math.floor(at / tfMs)
  const paired = new Map<string, JournalRow>()
  for (const t of byEntry(trades)) {
    const bot = rows
      .filter(
        (r) =>
          !used.has(r) &&
          r.side === t.side &&
          r.entryAt != null &&
          (bar(r.entryAt) === bar(t.entryTime) || bar(r.entryAt) === bar(t.entryTime) + 1),
      )
      .sort((a, b) => a.entryAt! - b.entryAt!)[0]
    if (!bot) continue
    used.add(bot)
    paired.set(t.id, bot)
  }
  const delta = (bot: number | null | undefined, script: number | null | undefined) =>
    bot == null || script == null ? null : bot - script
  return trades.map((trade) => {
    const bot = paired.get(trade.id) ?? null
    return {
      trade,
      bot,
      diff: bot && {
        entryPrice: delta(bot.entryPrice, trade.entryPrice),
        stop: delta(bot.slOriginal ?? bot.sl, trade.stop),
        exitPrice: delta(bot.exitPrice, trade.exit?.price),
        exitReason: { script: trade.exit?.type ?? null, bot: bot.exitReason },
      },
    }
  })
}

/** Which recorded bot trades a lifecycle table was given to pair against. */
export interface LoadedBotTrades {
  book: string
  /** Closed trades are loaded by exit time from here on. Undefined: the whole journal. */
  from?: number
  /** False while the journal is loading, failed, or has further pages that were not fetched. */
  complete: boolean
}

/**
 * What an unpaired script trade may say about the bot. "No trade" is only stated where the loaded
 * journal would contain one: a script entry before the loaded window can belong to a bot trade that
 * closed before it, and an unfetched page can hold any trade.
 */
export function unpairedBotNote(trade: ScriptTrade, loaded: LoadedBotTrades): string {
  if (!loaded.complete) return `${loaded.book} trades not fully loaded`
  if (loaded.from !== undefined && trade.entryTime < loaded.from) return 'outside the loaded trade window'
  return `no ${loaded.book} trade loaded`
}

/** What one chart frame draws: every selected script's lifecycle for this market and timeframe. */
export interface ScriptLifecycleOverlay {
  symbol: string
  tf: string
  sets: { scannerId: string; through: number | null; trades: ScriptTrade[] }[]
}

/**
 * The indicator's input: at most the newest drawn trades per script, so a long replay is not
 * serialised and parsed for trades that are never drawn.
 */
export function scriptLifecyclePayload(overlay: ScriptLifecycleOverlay): string {
  return JSON.stringify({
    ...overlay,
    sets: overlay.sets.map((set) => ({ ...set, trades: set.trades.slice(-MAX_DRAWN_TRADES) })),
  })
}

const LINE_COLOR: Record<LifecycleLine['role'], string> = {
  entry: SCRIPT_COLOR.entry,
  stop: SCRIPT_COLOR.stop,
  tp1: SCRIPT_COLOR.target,
  tp2: SCRIPT_COLOR.target,
  tp3: SCRIPT_COLOR.target,
}

/**
 * The native output for one frame, clipped to `cursor` so a replay never shows a later event, and to
 * `from`, the chart's first loaded bar: the server replays more history than the chart may hold, and a
 * drawing dated before the first bar would be piled onto it.
 */
export function scriptLifecycleOutput(
  overlay: ScriptLifecycleOverlay,
  cursor = Infinity,
  from = -Infinity,
): { lines: DrawingLine[]; labels: DrawingLabel[] } {
  const lines: DrawingLine[] = []
  const labels: DrawingLabel[] = []
  for (const set of overlay.sets ?? []) {
    if (!Array.isArray(set.trades)) continue
    const trades = clipScriptTrades(set.trades, cursor).slice(-MAX_DRAWN_TRADES)
    const last = trades.reduce((at, t) => Math.max(at, t.entryTime, t.exit?.time ?? 0), 0)
    const drawing = scriptLifecycleDrawing(trades, Math.min(set.through ?? last, cursor))
    for (const l of drawing.lines) {
      if (l.x2 < from) continue
      lines.push({
        id: `${set.scannerId}:${l.id}`,
        paneId: '',
        xloc: 'bar_time',
        x1: Math.max(l.x1, from),
        y1: l.y,
        x2: l.x2,
        y2: l.y,
        extend: 'none',
        color: LINE_COLOR[l.role],
        invisible: false,
        width: l.role === 'entry' ? 2 : 1,
        style: l.role === 'entry' ? 'solid' : l.role === 'stop' ? 'dashed' : 'dotted',
        arrowLeft: false,
        arrowRight: false,
      })
    }
    for (const l of drawing.labels) {
      if (l.x < from) continue
      labels.push({
        id: `${set.scannerId}:${l.id}`,
        paneId: '',
        xloc: 'bar_time',
        x: l.x,
        y: l.y,
        yloc: 'price',
        text: l.text,
        // A long entry points up from below the price; a short entry points down from above it.
        style: l.kind === 'exit' ? 'label_left' : l.side === 'long' ? 'label_up' : 'label_down',
        color: l.kind === 'exit' ? SCRIPT_COLOR.exit : SCRIPT_COLOR.entry,
        textColor: '#0b0f14',
        size: 'small',
        textAlign: 'center',
        tooltip: l.tooltip,
        fontFamily: 'default',
      })
    }
  }
  return { lines, labels }
}

/** Display only. It has no legend row; the Trade layers checkbox owns its visibility. */
export const scriptLifecycleIndicator: NativeIndicatorDescriptor = {
  type: SCRIPT_LIFECYCLE,
  title: 'Script lifecycle · script-reported',
  paneHint: 'price',
  overlay: true,
  multiInstance: true,
  legend: false,
  inputsSchema: () => [],
  defaultInputs: () => ({}),
  create() {
    let context: NativeIndicatorContext | null = null
    let payload = ''
    let painted = ''
    const cursor = () => {
      if (!context || context.live) return Infinity
      // A bar replay shows history up to its newest bar. Without one, nothing is known yet.
      return context.bars().at(-1)?.time ?? -Infinity
    }
    const paint = (force = true) => {
      if (!context) return
      const at = cursor()
      const first = context.bars()[0]?.time ?? -Infinity
      const key = `${at}:${first}:${payload}`
      if (!force && key === painted) return
      painted = key
      let out: NativeIndicatorOutput = { lines: [], labels: [] }
      try {
        const p = JSON.parse(payload) as ScriptLifecycleOverlay
        // A replay belongs to one market and one timeframe; on any other chart it draws nothing.
        if (
          context.symbol.replace(/^delta:/, '') === p.symbol &&
          velaToDeltaTf(context.timeframe) === p.tf &&
          Array.isArray(p.sets)
        )
          out = scriptLifecycleOutput(p, at, first)
      } catch {
        /* Malformed display data must not break the chart. */
      }
      context.emit(out)
    }
    return {
      start(c, inputs) {
        context = c
        payload = String(inputs.lifecycle ?? '')
        paint()
      },
      setInputs(inputs) {
        const next = String(inputs.lifecycle ?? '')
        if (next !== payload) {
          payload = next
          paint()
        }
      },
      // A replay step moves the cursor, and older history arriving moves the first bar: both repaint.
      onBars() {
        if (context) paint(false)
      },
      onViewport() {},
      suspend() {},
      resume: paint,
      stop() {
        context = null
      },
    }
  },
}
