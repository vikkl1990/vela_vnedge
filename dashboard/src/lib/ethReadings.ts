import type { EthReadings as Readings } from '../../../shared/ethReadings.ts'
import { fmtInt, fmtPct, fmtRecordedPrice, isNum } from './format.ts'

/** The rows shown, in order. Kept as data so the browser test and the page agree on the labels. */
export function readingRows(r: Readings, now: number): [string, string][] {
  const next = r.funding ? Math.max(0, Math.round((r.funding.nextAt - now) / 60_000)) : null
  return [
    ['Range 5m', fmtPct(r.rangePct.m5, 2)],
    ['Range 15m', fmtPct(r.rangePct.m15, 2)],
    ['Range 1h', fmtPct(r.rangePct.h1, 2)],
    ['Range 3h', fmtPct(r.rangePct.h3, 2)],
    ['Volume 15m', isNum(r.volume15m) ? fmtInt(r.volume15m) : '–'],
    ['Volume growth', fmtPct(r.volumeGrowthPct, 1, true)],
    ['NATR 1m', fmtPct(r.natrPct.m1, 2)],
    ['NATR 5m', fmtPct(r.natrPct.m5, 2)],
    ['To 24h high', fmtPct(r.day?.toHighPct, 2)],
    ['To 24h low', fmtPct(r.day?.toLowPct, 2)],
    ['Change 24h', fmtPct(r.day?.changePct, 2, true)],
    [
      'Funding · 8h',
      r.funding
        ? `${fmtPct(r.funding.ratePct, 4, true)}${next != null ? ` · next in ${next} min` : ''}`
        : '–',
    ],
    ['Spread', r.book ? `${r.book.spreadBps.toFixed(2)} bps` : '–'],
    [
      'Largest bid',
      r.book ? `${fmtRecordedPrice(r.book.bid.price)} · ${fmtPct(r.book.bid.distancePct, 2)} away` : '–',
    ],
    [
      'Largest ask',
      r.book ? `${fmtRecordedPrice(r.book.ask.price)} · ${fmtPct(r.book.ask.distancePct, 2)} away` : '–',
    ],
  ]
}
