import { stratProofState } from '../src/chart/scriptInputs.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { currentSetup, setupProgress, updateSetup, stratId } from '../src/lib/ethSetup.ts'
import { triggerDetail } from '../src/lib/ethTrigger.ts'
import type { EthLiveCell } from '../src/api/ethPaper.ts'
const at = 1800000000000,
  span = 60000
function cell(extra: Record<string, unknown> = {}): EthLiveCell {
  const message = JSON.stringify({
    ind: 'STRAT',
    v: '1.9.0',
    sym: 'ETHUSD',
    tf: '1',
    action: 'setup_bull',
    trig: 101,
    stop: 99,
    setupTime: at - span,
    expiryBars: 3,
    ...extra,
  })
  return {
    scannerId: stratId,
    source: 'live',
    completedAt: at + 500,
    contexts: [
      {
        id: 1,
        scannerId: stratId,
        symbol: 'ETHUSD',
        tf: '1m',
        at: at + 100,
        barTime: at - span,
        kind: 'info',
        message,
      },
    ],
  } as EthLiveCell
}
test('setup only survives an explicit live confirmation on this frame and before expiry', () => {
  assert.equal(currentSetup({ ...cell(), source: 'warm' }, at, span), undefined)
  assert.equal(currentSetup(cell(), at + span, span), undefined)
  for (const bad of [
    { tf: '5' },
    { trig: 95 },
    { expiryBars: 0 },
    { action: 'setup_end' },
    { action: 'watch_bull', setupTime: at - 4 * span },
  ]) {
    assert.equal(currentSetup(cell(bad), at, span), undefined)
  }
  assert.equal(
    currentSetup(cell({ action: 'watch_bull', setupTime: at - 3 * span }), at, span)?.expires,
    at + span,
  )
})
test('a wick is provisional, strict and remembered until close. Invalidating price and stale feed take precedence', () => {
  const setup = currentSetup(cell(), at, span)!
  let tick = updateSetup(setup, undefined, 101, at, at)
  assert.equal(tick?.crossed, false)
  tick = updateSetup(setup, tick, 102, at + 10, at + 10)
  assert.equal(updateSetup(setup, tick, 97, at + 5, at + 10), tick)
  assert.match(setupProgress(setup, tick, at + 11), /Crossed/)
  tick = updateSetup(setup, tick, 100, at + 11, at + 12)
  assert.match(setupProgress(setup, tick, at + 12), /Crossed/)
  tick = updateSetup(setup, tick, 98, at + 20, at + 20)
  assert.match(setupProgress(setup, tick, at + 21), /invalidation/)
  assert.match(setupProgress(setup, tick, at + 11000), /fresh/)
  assert.match(setupProgress(setup, tick, at + span), /closed candle/)
  const short = currentSetup(cell({ action: 'setup_bear', trig: 99, stop: 101 }), at, span)!
  assert.equal(updateSetup(short, undefined, 100, at, at, 101, 98)?.crossed, true)
  assert.equal(updateSetup(short, undefined, 98, at, at + 12000), undefined)
})
test('terminal events and book locks explain the recorded cause', () => {
  for (const [action, ethReason, why] of [
    ['setup_end', 'invalidated', 'invalidated'],
    ['trigger_bull', 'paper_open', 'position open'],
    ['trigger_bear', 'paper_pending', 'already pending'],
    ['trigger_bull', 'paper_unknown', 'matched safely'],
  ]) {
    const detail = triggerDetail({
      kind: 'info',
      action: 'info',
      scannerId: stratId,
      label: '',
      message: cell({ action, ethReason }).contexts![0].message,
    })
    assert.ok(detail.includes(why), detail)
  }
})

test('closed proof accepts only the seven book values, rejects partial schema and ignores unrelated overrides', () => {
  const schema = ['state', 'start', 'entry', 'SL', 'T1', 'T2', 'T3'].map((suffix, i) => ({
    title: 'ETH Paper ' + suffix,
    key: 'field' + i,
  }))
  const inputs = {
    vnPaperState: 3,
    vnPaperStart: 456,
    vnPaperEntry: 120,
    vnPaperSL: 118,
    vnPaperT1: 122,
    vnPaperT2: 124,
    vnPaperT3: 126,
  }
  const state = stratProofState(schema, { ...inputs, entryModeInput: 'Trap Bar', lever: 40 })
  assert.deepEqual(state?.values, inputs)
  assert.equal(state?.keys.field2, 120)
  assert.equal(stratProofState(schema.slice(1), inputs), undefined)
  assert.equal(stratProofState(schema, { ...inputs, vnPaperStart: NaN }), undefined)
})
