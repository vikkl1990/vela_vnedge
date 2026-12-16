import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ethLink, focusId, liveSnapshot } from '../src/lib/ethWorkspace.ts'
import { tfMs, velaToDeltaTf, deltaToVelaTf, ETH_SCALPING_FRAMES } from '../src/lib/timeframes.ts'
import { inspectWindow, normalizeCandles, validCandle } from '../src/chart/candleQuality.ts'
import { CandleBackfill } from '../src/chart/candleBackfill.ts'
import type { EthLiveBoard } from '../src/api/ethPaper.ts'

const scanner = 'liquidity-trail-matrix-author-native'
const interval = tfMs('1m')
const bar = (minutes: number, close = 100) => ({
  time: minutes * interval,
  open: 99,
  high: 104,
  low: 98,
  close,
  volume: 23,
})

test('Delta minutes stay minutes and month remains distinct', () => {
  for (const tf of ETH_SCALPING_FRAMES) {
    assert.equal(velaToDeltaTf(tf), tf)
    assert.equal(velaToDeltaTf(deltaToVelaTf(tf)), tf)
  }
  assert.equal(velaToDeltaTf('1M'), '1M')
  assert.equal(velaToDeltaTf('M'), '1M')
})

test('scanner version and scalp frame survive chart, report and journal navigation', () => {
  for (const view of [
    'overview',
    'market',
    'control',
    'chart',
    'decisions',
    'fills',
    'journal',
    'performance',
    'willy',
  ]) {
    const p = new URL(ethLink(view, '3m', scanner, '2026-12-15'), 'http://localhost').searchParams
    assert.equal(focusId(p), scanner)
    assert.equal(p.get('tf'), '3m')
    if (view === 'chart') assert.equal(p.get('family'), 'willy')
    if (['fills', 'performance'].includes(view)) assert.equal(p.get('frames'), 'selected')
  }
  assert.equal(focusId(new URLSearchParams('add=a,b')), undefined)
  assert.equal(focusId(new URLSearchParams('decisionScanner=old')), 'old')
})

test('only confirmed, valid, contiguous closes report a clean window', () => {
  const closeAt = 4 * interval
  const rows = [bar(3), bar(1), bar(3, 101), bar(2), bar(4, 103)]
  assert.deepEqual(
    normalizeCandles(rows).map((b) => b.close),
    [100, 100, 101, 103],
  )
  assert.equal(inspectWindow(rows, interval, closeAt).last?.close, 101)
  assert.equal(inspectWindow(rows, interval, closeAt).issue, null)
  assert.equal(inspectWindow([bar(1), bar(3)], interval, closeAt).issue, 'Gap in recent bars')
  assert.equal(inspectWindow([bar(1), bar(4)], interval, closeAt).issue, 'Missing latest close')
  for (const bad of [
    bar(3, 200),
    { ...bar(3), volume: -1 },
    { ...bar(2), open: 0 },
    { ...bar(4), low: 101 },
    bar(4, NaN),
  ]) {
    assert.ok(!validCandle(bad))
    const window = inspectWindow([...rows, bad], interval, closeAt)
    assert.equal(window.issue, 'Invalid bars excluded')
    assert.equal(window.last?.close, 101)
  }
  assert.equal(inspectWindow([...rows, bar(7)], interval, closeAt).bars.length, 4)
})

test('late REST seeding, malformed bars and invalid ticks cannot overwrite a forming candle', () => {
  const seen: number[] = []
  const stream = new CandleBackfill(
    interval,
    (b) => seen.push(b.close),
    async () => [],
    assert.fail,
  )
  stream.candle(bar(1), false)
  stream.tick(102, interval + 5)
  stream.seed(bar(1, 98), false)
  stream.candle(bar(1, 1000), false)
  stream.tick(Infinity, interval + 6)
  stream.candle(bar(1, 101), true)
  stream.candle(bar(1, 100), false)
  assert.deepEqual(seen, [100, 102, 101])
  stream.stop()
})

test('a delayed scanner snapshot expires at rollover and never borrows a fill or a foreign signal', () => {
  const at = 2 * interval - 75
  const d = { scannerId: scanner, symbol: 'ETHUSD', tf: '1m', barTime: 0, at }
  const info = { ...d, kind: 'info' }
  const board = {
    at,
    tf: '1m',
    closeAt: interval,
    rows: [
      {
        scannerId: scanner,
        source: 'live',
        completedAt: at,
        contexts: [info, d, { ...info, scannerId: 'other' }, { ...info, tf: '5m' }, { ...info, at: at + 1 }],
        decisions: [
          d,
          { ...d, tf: '5m' },
          { ...d, scannerId: 'other' },
          { ...d, barTime: interval },
          { ...d, symbol: 'BTCUSD' },
        ],
        lastFill: { scannerId: 'other', qty: 1, price: 1300, at },
      },
    ],
  } as unknown as EthLiveBoard
  const s = liveSnapshot(board, '1m', interval, 400)
  assert.equal(s.validUntil, 475)
  assert.deepEqual(s.rows[0].decisions, [d])
  assert.deepEqual(s.rows[0].contexts, [info])
  assert.equal(s.rows[0].lastFill, null)
  assert.throws(() => liveSnapshot(board, '3m', interval, 400))
  board.rows[0].source = 'recovered'
  assert.deepEqual(liveSnapshot(board, '1m', interval, 400).rows[0].contexts, [])
  assert.deepEqual(liveSnapshot(board, '1m', interval, 400).rows[0].decisions, [])
})
