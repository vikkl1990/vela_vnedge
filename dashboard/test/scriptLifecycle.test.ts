import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { NativeIndicatorContext, NativeIndicatorOutput } from '@luxalgo/vela'
import type { JournalRow } from '../src/api/journal.ts'
import type { ScriptTrade } from '../../shared/willyLifecycle.ts'
import {
  SCRIPT_LIFECYCLE_GROUP,
  clipScriptTrades,
  matchBotTrades,
  scriptLifecycleDrawing,
  scriptLifecycleIndicator,
  scriptLifecycleMarks,
  scriptLifecycleOutput,
  scriptLifecyclePayload,
  scriptOutcome,
  supersededTrades,
  unpairedBotNote,
} from '../src/chart/scriptLifecycle.ts'

const M = 300_000
const T = Date.UTC(2026, 10, 12)
const at = (bar: number) => T + bar * M

/** Short: TP1, stop moved to break-even, then stopped at break-even with no reported price. */
const short: ScriptTrade = {
  id: `${at(10)}:short`,
  side: 'short',
  entryTime: at(10),
  entryPrice: 1469.2,
  stop: 1475.97,
  targets: [1462.43, 1455.66, 1448.88],
  score: 71,
  events: [
    { type: 'tp1', time: at(13), price: 1462.43 },
    { type: 'stop_update', time: at(13), price: 1469.2 },
    { type: 'be', time: at(16), price: null },
  ],
  exit: { type: 'be', time: at(16), price: null },
}
/** Long that is still open at the last replayed bar. */
const long: ScriptTrade = {
  id: `${at(20)}:long`,
  side: 'long',
  entryTime: at(20),
  entryPrice: 1460,
  stop: 1454,
  targets: [1466, 1472, 1478],
  score: null,
  events: [],
  exit: null,
}
const row = (over: Partial<JournalRow>) =>
  ({
    id: 1,
    book: 'shadow',
    status: 'closed',
    side: 'short',
    entryAt: at(11) + 2000,
    entryPrice: 1470,
    slOriginal: 1481.55,
    sl: 1481.55,
    exitPrice: 1472.65,
    exitReason: 'sl',
    ...over,
  }) as JournalRow

test('script outcome reads the reported events in order and never invents a close', () => {
  assert.equal(scriptOutcome(short), 'TP1 · stop moved · BE stop-out')
  assert.equal(scriptOutcome(long), 'open')
  assert.equal(scriptOutcome({ ...long, exit: { type: 'sl', time: at(22), price: 1454 } }), 'SL')
  // An earlier trade the script never closed is not presented as still running.
  const stale = { ...long, id: 'stale', entryTime: at(2) }
  assert.deepEqual([...supersededTrades([stale, short, long])], ['stale'])
  assert.equal(scriptOutcome(stale, true), 'no exit reported')
})

test('timeline marks sit in the script-lifecycle group and say they are not bot fills', () => {
  const marks = scriptLifecycleMarks([short, long], { scannerId: 'ltm', title: 'Liquidity Trail', tf: '5m' })
  assert.ok(marks.every((m) => m.group === SCRIPT_LIFECYCLE_GROUP))
  assert.deepEqual(
    marks.map((m) => [m.glyph.letter, m.time]),
    [
      ['S', at(10)],
      ['1', at(13)],
      ['m', at(13)],
      ['s', at(16)],
      ['S', at(20)],
    ],
  )
  assert.equal(new Set(marks.map((m) => m.id)).size, marks.length)
  const entry = marks[0].tooltip!
  assert.match(
    entry,
    /short · entry 1,469\.2 · stop 1,475\.97 · TP1 1,462\.43 · TP2 1,455\.66 · TP3 1,448\.88/,
  )
  for (const m of marks) assert.match(m.tooltip!, /Script-reported · not a bot fill$/)
  assert.match(marks[2].tooltip!, /Stop moved to 1,469\.2/)
  assert.match(marks[3].tooltip!, /short exit: BE stop-out at price not reported/)
  assert.equal(marks[3].title, 'Script exit · Liquidity Trail · 5m')
})

test('drawing runs each level from entry to the reported exit and steps the stop where it moved', () => {
  const { lines, labels } = scriptLifecycleDrawing([short], at(30))
  const of = (role: string) => lines.filter((l) => l.role === role).map((l) => [l.x1, l.x2, l.y])
  assert.deepEqual(of('entry'), [[at(10), at(16), 1469.2]])
  assert.deepEqual(of('stop'), [
    [at(10), at(13), 1475.97],
    [at(13), at(16), 1469.2],
  ])
  assert.deepEqual(of('tp1'), [[at(10), at(16), 1462.43]])
  assert.deepEqual(of('tp2'), [[at(10), at(16), 1455.66]])
  assert.deepEqual(of('tp3'), [[at(10), at(16), 1448.88]])
  assert.equal(new Set(lines.map((l) => l.id)).size, lines.length)
  // No exit price was reported: a break-even stop-out is drawn on the amended stop.
  assert.deepEqual(
    labels.map((l) => [l.kind, l.x, l.y, l.text]),
    [
      ['entry', at(10), 1469.2, 'Short'],
      ['exit', at(16), 1469.2, 'BE stop-out'],
    ],
  )
  assert.match(labels[1].tooltip, /price not reported · drawn at 1,469\.2/)
})

test('an exit without a price sits on the level it names, and a flip or close gets no price label', () => {
  const exit = (type: string, price: number | null = null) =>
    scriptLifecycleDrawing(
      [{ ...long, events: [], exit: { type, time: at(25), price } }],
      at(30),
    ).labels.find((l) => l.kind === 'exit')
  assert.equal(exit('sl')?.y, 1454)
  assert.equal(exit('tp3')?.y, 1478)
  assert.equal(exit('flip'), undefined)
  assert.equal(exit('close'), undefined)
  assert.equal(exit('close', 1463.5)?.y, 1463.5)
})

test('an open trade runs to the last replayed bar and a replaced one stops at its replacement', () => {
  const open = scriptLifecycleDrawing([long], at(30))
  assert.ok(open.lines.every((l) => l.x1 === at(20) && l.x2 === at(30)))
  assert.equal(open.lines.length, 5)
  assert.deepEqual(
    open.labels.map((l) => l.kind),
    ['entry'],
  )
  const stale = { ...short, events: [], exit: null }
  const both = scriptLifecycleDrawing([long, stale], at(30))
  assert.ok(both.lines.filter((l) => l.id.startsWith(stale.id)).every((l) => l.x2 === at(20)))
})

test('a bot trade pairs on the script entry bar or the next bar, same side, once', () => {
  const next = row({ id: 11 })
  const [m] = matchBotTrades([short], [next], M)
  assert.equal(m.bot, next)
  assert.ok(Math.abs(m.diff!.entryPrice! - 0.8) < 1e-9)
  assert.ok(Math.abs(m.diff!.stop! - 5.58) < 1e-9)
  // The script reported no exit price, so no price difference is computed.
  assert.equal(m.diff!.exitPrice, null)
  assert.deepEqual(m.diff!.exitReason, { script: 'be', bot: 'sl' })

  assert.equal(matchBotTrades([short], [row({ entryAt: at(10) + 1 })], M)[0].bot?.id, 1)
  assert.equal(matchBotTrades([short], [row({ entryAt: at(12) })], M)[0].bot, null)
  assert.equal(matchBotTrades([short], [row({ entryAt: at(9) + M - 1 })], M)[0].bot, null)
  assert.equal(matchBotTrades([short], [row({ side: 'long' })], M)[0].bot, null)
  assert.equal(matchBotTrades([short], [row({ entryAt: null })], M)[0].diff, null)

  // Two script trades cannot claim one bot trade; output keeps the caller's order.
  const again = { ...short, id: 'again', entryTime: at(11) }
  const paired = matchBotTrades([again, short], [next], M)
  assert.deepEqual(
    paired.map((p) => [p.trade.id, p.bot?.id ?? null]),
    [
      ['again', null],
      [short.id, 11],
    ],
  )
  const priced = { ...short, exit: { type: 'sl', time: at(16), price: 1475.97 } }
  assert.ok(Math.abs(matchBotTrades([priced], [next], M)[0].diff!.exitPrice! + 3.32) < 1e-9)
})

test('a replay cursor hides every event the script had not yet reported', () => {
  assert.deepEqual(clipScriptTrades([short, long], at(9)), [])
  const [mid] = clipScriptTrades([short, long], at(14))
  assert.deepEqual(
    mid.events.map((e) => e.type),
    ['tp1', 'stop_update'],
  )
  assert.equal(mid.exit, null)
  const overlay = {
    symbol: 'ETHUSD',
    tf: '5m',
    sets: [{ scannerId: 'ltm', through: at(30), trades: [short, long] }],
  }
  const clipped = scriptLifecycleOutput(overlay, at(14))
  assert.ok(clipped.lines.length > 0)
  assert.ok(clipped.lines.every((l) => l.x1 <= at(14) && l.x2 <= at(14) && l.xloc === 'bar_time'))
  assert.ok(clipped.labels.every((l) => l.x <= at(14) && !l.id.endsWith(':exit-label')))
  const full = scriptLifecycleOutput(overlay)
  assert.equal(full.lines.length, 11)
  assert.equal(full.labels.length, 3)
  assert.equal(new Set([...full.lines, ...full.labels].map((d) => d.id)).size, 14)
})

test('nothing is drawn before the first loaded bar of the chart', () => {
  const overlay = {
    symbol: 'ETHUSD',
    tf: '5m',
    sets: [{ scannerId: 'ltm', through: at(30), trades: [short, long] }],
  }
  const full = scriptLifecycleOutput(overlay)
  const first = Math.min(...full.lines.map((l) => l.x1)) + M
  const cut = scriptLifecycleOutput(overlay, Infinity, first)
  assert.ok(cut.lines.length > 0 && cut.lines.length <= full.lines.length)
  assert.ok(cut.lines.every((l) => l.x1 >= first && l.x2 >= first))
  assert.ok(cut.labels.every((l) => l.x >= first))
  assert.ok(cut.labels.length < full.labels.length, 'the entry label before the first bar is dropped')
  const none = scriptLifecycleOutput(overlay, Infinity, at(1000))
  assert.deepEqual(none, { lines: [], labels: [] })
})

test('the native indicator paints live levels, clips a replay to its newest bar and ignores other markets and timeframes', () => {
  const payload = JSON.stringify({
    symbol: 'ETHUSD',
    tf: '5m',
    sets: [{ scannerId: 'ltm', through: at(30), trades: [short, long] }],
  })
  const run = (live: boolean, symbol: string, bars: number[], timeframe = '5') => {
    const out: NativeIndicatorOutput[] = []
    const instance = scriptLifecycleIndicator.create()
    const context = {
      id: 'lifecycle',
      symbol,
      timeframe,
      live,
      bars: () => bars.map((time) => ({ time, open: 1, high: 1, low: 1, close: 1 })),
      emit: (o: NativeIndicatorOutput) => out.push(o),
    } as unknown as NativeIndicatorContext
    instance.start(context, { lifecycle: payload })
    return { out, instance }
  }
  assert.equal(run(true, 'delta:ETHUSD', []).out.at(-1)!.lines!.length, 11)
  assert.equal(run(true, 'delta:BTCUSD', []).out.at(-1)!.lines!.length, 0)
  // A 5m replay is never drawn on another timeframe's bars.
  for (const other of ['15', '1', '60', 'D'])
    assert.deepEqual(run(true, 'delta:ETHUSD', [], other).out.at(-1), { lines: [], labels: [] })
  assert.equal(run(false, 'delta:ETHUSD', []).out.at(-1)!.lines!.length, 0)

  const bars = [at(10), at(11)]
  const replay = run(false, 'delta:ETHUSD', bars)
  assert.equal(replay.out.at(-1)!.lines!.length, 5)
  assert.ok(replay.out.at(-1)!.lines!.every((l) => l.x2 === at(11)))
  replay.instance.onBars()
  assert.equal(replay.out.length, 1, 'an unchanged replay cursor does not repaint')
  bars.push(at(12), at(13))
  replay.instance.onBars()
  assert.equal(replay.out.length, 2)
  assert.equal(replay.out.at(-1)!.lines!.filter((l) => l.id.includes(':stop:')).length, 1)
  replay.instance.setInputs({ lifecycle: 'not json' })
  assert.deepEqual(replay.out.at(-1), { lines: [], labels: [] })
})

test('an unpaired script trade is only called untraded where the loaded journal would hold the bot trade', () => {
  const loaded = { book: 'paper', from: at(15), complete: true }
  // Entered before the loaded window: a bot trade may have closed before it and was never fetched.
  assert.equal(unpairedBotNote(short, loaded), 'outside the loaded trade window')
  assert.equal(unpairedBotNote(long, loaded), 'no paper trade loaded')
  assert.equal(unpairedBotNote(short, { book: 'shadow', complete: true }), 'no shadow trade loaded')
  // A further page, a failed or a pending journal read can hold any trade.
  assert.equal(unpairedBotNote(long, { ...loaded, complete: false }), 'paper trades not fully loaded')
})

test('the indicator input carries only the newest drawn trades of each script', () => {
  const many = Array.from({ length: 400 }, (_, i) => ({ ...long, id: `t${i}`, entryTime: at(i) }))
  const overlay = { symbol: 'ETHUSD', tf: '5m', sets: [{ scannerId: 'ltm', through: at(400), trades: many }] }
  const sent = JSON.parse(scriptLifecyclePayload(overlay))
  assert.deepEqual(Object.keys(sent).sort(), ['sets', 'symbol', 'tf'])
  assert.equal(sent.sets[0].trades.length, 150)
  assert.equal(sent.sets[0].trades.at(-1).id, 't399')
  assert.equal(overlay.sets[0].trades.length, 400)
})
