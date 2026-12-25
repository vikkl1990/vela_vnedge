import type { TimelineMark } from '@luxalgo/vela'
import type { Signal } from '../api/types'

/** Journal facts at decision time, not freshly calculated indicator signals. Text content is escaped by Vela. */
export function decisionMarks(signals: Signal[]): TimelineMark[] {
  return signals
    .filter((s) => s.kind !== 'info' && Number.isFinite(s.at) && Number.isFinite(s.barTime))
    .map((s) => {
      const rejected = s.action.startsWith('rejected')
      const pending = s.action.startsWith('pending')
      const opened = s.action === 'opened' || s.action === 'reversed'
      return {
        id: `signal-${s.id}`,
        time: s.barTime,
        group: 'bot-decisions',
        title: `Signal decision · ${s.scannerName} · ${s.tf}`,
        glyph: {
          color: rejected ? '#e5484d' : pending ? '#d29922' : opened ? '#3fb950' : '#1878f2',
          // Fills own B, P and X; a decision must not borrow them.
          letter: rejected ? '×' : pending ? '…' : opened ? 'E' : s.kind === 'exit' ? '↩' : '·',
        },
        tooltip: `Signal decision · ${s.kind} ${s.side ?? ''} · ${s.action}`,
        content: {
          text: `Signal decision on the source candle (E opened, × rejected, … pending, ↩ exit signal); execution fills have their own B/P/X marks.\nJournal #${s.id}\n${s.symbol} ${s.tf} · ${s.kind} ${s.side ?? ''}\nAction: ${s.action}\nPrice: ${s.price ?? 'not published'} · SL: ${s.sl ?? 'not published'} · TP: ${(s.tp ?? []).join(', ')}\nSignal bar opened: ${new Date(s.barTime).toISOString()}\nDecision: ${new Date(s.at).toISOString()}\n${s.summary || s.message || ''}`,
        },
      }
    })
}
