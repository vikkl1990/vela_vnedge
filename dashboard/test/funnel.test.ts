import { test } from 'node:test'
import assert from 'node:assert/strict'
import { funnelSteps, sniperNote, stoppedAt, takeRate } from '../src/lib/funnel.ts'
import type { FunnelReport } from '../../shared/ethFunnel.ts'

const report: FunnelReport = {
  at: 0,
  from: 0,
  to: 0,
  collected: 1000,
  scanners: 12,
  eligible: 200,
  stages: {
    'record-only': 800,
    margin: 140,
    risk: 6,
    market: 30,
    levels: 0,
    position: 10,
    'no-fill': 4,
    other: 0,
    waiting: 2,
    opened: 14,
  },
  frames: [],
  reasons: [],
  entries: { resting: 9, market: 5, unknown: 0 },
}

test('the funnel has three steps sized against everything collected', () => {
  assert.deepEqual(funnelSteps(report), [
    { label: 'Collected', signals: 1000, share: 1 },
    { label: 'Eligible to trade', signals: 200, share: 0.2 },
    { label: 'Opened', signals: 14, share: 0.014 },
  ])
  assert.equal(funnelSteps({ ...report, collected: 0, eligible: 0 })[1].share, 0)
})

test('where eligible signals stopped is listed largest first, as a share of the eligible', () => {
  const rows = stoppedAt(report)
  assert.deepEqual(
    rows.map((r) => [r.stage, r.signals]),
    [
      ['margin', 140],
      ['market', 30],
      ['position', 10],
      ['risk', 6],
      ['no-fill', 4],
      ['waiting', 2],
    ],
  )
  assert.equal(rows[0].share, 0.7)
  assert.equal(rows[0].label, 'Refused: no free margin')
})

test('the take rate and the resting-entry note read plainly', () => {
  assert.equal(takeRate(report), '1 in 14')
  assert.equal(takeRate({ ...report, stages: { ...report.stages, opened: 0 } }), '–')
  const frames = ['1m', '5m', '15m']
  assert.match(sniperNote(undefined, frames), /off: every entry is a market order/)
  assert.match(sniperNote({ frames: ['15m'], waitMs: 30_000 }, frames), /on for 15m: .* 30 s/)
  assert.match(sniperNote({ frames: ['1m', '5m', '15m'], waitMs: 20_000 }, frames), /every timeframe.* 20 s/)
})
