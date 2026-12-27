import assert from 'node:assert/strict'
import test from 'node:test'
import type { Receipt } from '../../shared/meme.ts'
import { memeOverlay, memeFillMarks } from '../src/chart/memeOverlay.ts'

const bars = [5, 6, 2, 8].map((close, i) => ({
  time: 1800000000000 + i * 60000,
  open: 5,
  high: 8,
  low: 2,
  close,
  volume: i === 2 ? 0 : 10,
}))

test('Meme EMA lines start on the supplied window and crosses require a print', () => {
  const [fast, slow, crosses] = memeOverlay(bars).series!
  assert.ok(fast.kind === 'line' && slow.kind === 'line' && crosses.kind === 'markers')
  assert.deepEqual(
    fast.points.map((p) => p.time),
    bars.map((b) => b.time),
  )
  assert.equal(fast.points[1].value, 5.2)
  assert.equal(slow.points[1].value, 5 + 1 / 11)
  assert.deepEqual(
    crosses.markers.map((m) => [m.time, m.shape]),
    [
      [bars[1].time, 'arrowUp'],
      [bars[3].time, 'arrowUp'],
    ],
  )
})

test('Meme receipt marks stay inside the selected symbol, frame and closed interval', () => {
  const start = bars[0].time
  const end = bars.at(-1)!.time + 60000
  const entry = {
    symbol: 'DOGEUSD',
    tf: '1m',
    time: start,
    price: 5,
    net: null,
    order: 'first',
    scanner: 'Momentum',
    side: 'long',
    reason: 'Entry',
    qty: 2,
  } as Receipt
  const fills: Receipt[] = [
    entry,
    { ...entry, order: 'second', net: 0, time: end - 1, reason: 'Time exit' },
    { ...entry, symbol: 'WIFUSD' },
    { ...entry, tf: '3m' },
    { ...entry, time: start - 1 },
    { ...entry, time: end },
  ]
  const marks = memeFillMarks(fills, 'DOGEUSD', '1m', bars)
  assert.deepEqual(
    marks.map((m) => [m.id, m.time, m.glyph.letter]),
    [
      ['first', start, 'E'],
      ['second', end - 1, 'X'],
    ],
  )
  assert.match(marks[1].tooltip!, /Time exit .* IST .*2 @ 5/)
  assert.deepEqual(memeFillMarks(fills, 'DOGEUSD', '1m', []), [])
})
