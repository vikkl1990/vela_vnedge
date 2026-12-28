import type { ScannerContractDetail } from '../../../shared/scannerContracts.ts'

/** A scanner's entry and exit rules in plain words, from the reviewed source record. */
export interface RuleSummary {
  idea: string
  long: string[]
  short: string[]
  stop: string
  target: string
  exit: string
  desk: string
}
type Entry = { side?: string; marker?: string; condition?: string }
type Level = { has?: boolean; how?: string } | null

const clean = (s: string) => s.replace(/\s+/g, ' ').trim()
const sentence = (s: string) => {
  const t = clean(s)
  return t ? t[0].toUpperCase() + t.slice(1) : t
}
// Several channels (alert, shape, label) often restate one condition: keep each wording once.
function conditions(entries: Entry[], side: string) {
  const seen = new Set<string>(),
    out: string[] = []
  for (const e of entries) {
    if (e.side !== side) continue
    const text = sentence(e.condition || e.marker || '')
    const key = text.toLowerCase()
    if (!text || seen.has(key) || /^same /i.test(text)) continue
    seen.add(key)
    out.push(text)
  }
  return out
}
const level = (l: Level, none: string) => (l?.has && l.how ? sentence(l.how) : none)

export function deskExit(mode: string, recordOnly: boolean) {
  if (recordOnly) return 'Record only: signals are stored and no position is opened, so no exit applies.'
  if (mode === 'levels') return 'The desk closes at its stop or target levels only.'
  if (mode === 'script') return 'The desk closes on the script’s exit or opposite signal only.'
  return 'The desk closes at its stop or target levels, or on the script’s exit or opposite signal, whichever comes first.'
}

export function ruleSummary(d: ScannerContractDetail, recordOnly = false): RuleSummary {
  const entries = (d.author.entries ?? []) as Entry[]
  const exit = d.author.exit as { has?: boolean; how?: string } | null
  return {
    idea: /requires review/i.test(d.summary.intent) ? '' : clean(d.summary.intent),
    long: conditions(entries, 'long'),
    short: conditions(entries, 'short'),
    stop: level(d.author.stop as Level, 'None from the script; the desk sets its own stop.'),
    target: level(d.author.targets as Level, 'None from the script; the desk sets its own targets.'),
    exit: exit?.how ? sentence(exit.how) : 'None from the script.',
    desk: deskExit(d.policy.exitMode, recordOnly),
  }
}
