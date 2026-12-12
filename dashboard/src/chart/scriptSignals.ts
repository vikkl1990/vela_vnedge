import type { TimelineMark } from '@luxalgo/vela'
import type { ScriptLifecycle, ScriptSignal } from '../api/types'
import { fmtRecordedPrice } from '../lib/format.ts'
import { SCRIPT_COLOR, SCRIPT_LIFECYCLE_NOTE } from './scriptLifecycle.ts'

/**
 * Signals a script reported through its scanner's configured reading, replayed by the server on closed
 * bars. No lifecycle is modelled for them: each mark is one reported entry or exit, never a bot fill.
 */
export const SCRIPT_SIGNALS_GROUP = 'script-signals'
export const SCRIPT_SIGNALS_CAPTION =
  "Read with the scanner's configured reading on closed bars. No lifecycle is modelled for this script."
/** The server sends at most this many; a longer list from anywhere else is cut to its newest. */
export const MAX_SIGNAL_MARKS = 300

/**
 * True when a replay is shown as signals instead of a folded lifecycle: the configured reading always, and
 * any other result that carries signals but no trades.
 */
export function showsScriptSignals(data: ScriptLifecycle | undefined): boolean {
  if (data?.status !== 'ok') return false
  return data.reader === 'configured' || (!data.trades.length && !!data.signals?.length)
}

const price = (v: number | null | undefined) => (v == null ? 'not reported' : fmtRecordedPrice(v))

/** "long entry", "short exit · tp1", "entry" for a signal that names no side. */
export function signalTitle(signal: ScriptSignal): string {
  const head = [signal.side, signal.kind].filter(Boolean).join(' ')
  return signal.kind === 'exit' && signal.exitType ? `${head} · ${signal.exitType}` : head
}

/** The reported levels of one signal, omitting what the script did not report. */
export function signalLevels(signal: ScriptSignal): string {
  return [
    `price ${price(signal.price)}`,
    ...(signal.kind === 'entry' || signal.stop != null ? [`stop ${price(signal.stop)}`] : []),
    ...(signal.targets.length
      ? [`${signal.targets.length === 1 ? 'target' : 'targets'} ${signal.targets.map(price).join(' / ')}`]
      : []),
    ...(signal.score != null ? [`score ${signal.score}`] : []),
  ].join(' · ')
}

export interface SignalMarkContext {
  scannerId: string
  title: string
  tf: string
}

/** Timeline marks: long entry (▲), short entry (▼), entry without a side (e) and exit (×). */
export function scriptSignalMarks(signals: readonly ScriptSignal[], ctx: SignalMarkContext): TimelineMark[] {
  const head = `SCRIPT SIGNAL · ${ctx.title} · ${ctx.tf}`
  return signals
    .filter((s) => (s.kind === 'entry' || s.kind === 'exit') && Number.isFinite(s.time))
    .slice(-MAX_SIGNAL_MARKS)
    .map((s, i) => {
      const exit = s.kind === 'exit'
      const text = [
        head,
        signalTitle(s),
        signalLevels(s),
        ...(s.label ? [`Label: ${s.label}`] : []),
        SCRIPT_LIFECYCLE_NOTE,
      ].join('\n')
      return {
        id: `signal-${ctx.scannerId}-${ctx.tf}-${s.time}-${s.kind}-${s.side ?? 'none'}-${i}`,
        time: s.time,
        group: SCRIPT_SIGNALS_GROUP,
        title: `Script ${signalTitle(s)} · ${ctx.title} · ${ctx.tf}`,
        glyph: {
          color: exit ? SCRIPT_COLOR.exit : SCRIPT_COLOR.entry,
          letter: exit ? '×' : s.side === 'long' ? '▲' : s.side === 'short' ? '▼' : 'e',
        },
        tooltip: text,
        content: { text },
      }
    })
}

/** Newest first, for the table beside the chart. */
export function newestScriptSignals(signals: readonly ScriptSignal[], limit: number): ScriptSignal[] {
  return [...signals].sort((a, b) => b.time - a.time).slice(0, limit)
}
