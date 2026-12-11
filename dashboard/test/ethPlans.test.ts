import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DEFAULT_LIFECYCLE_SCRIPT,
  LIFECYCLE_SCRIPTS,
  authorWillyRows,
  frameList,
  lifecycleRefetchMs,
  lifecycleScript,
  needsCohorts,
  planPlacement,
  planScriptName,
  planSource,
  planStats,
  positionCap,
  scannedFrames,
} from '../src/lib/ethPlans.ts'

const row = (scannerId: string, sourceScannerId: string | undefined, symbol = 'ETHUSD', tf = '5m') => ({
  scannerId,
  sourceScannerId,
  symbol,
  tf,
})
const liquidity = row('plan:author-liquidity-eth-5m-v1:v1:abc', 'liquidity-trail-matrix-author-native')

test('only author plans of Willy scripts on the market and frame are kept', () => {
  const rows = [
    liquidity,
    row('plan:control-eth-5m:v1:abc', 'liquidity-trail-matrix-author-native'),
    row('plan:author-other-eth-5m-v1:v1:abc', 'order-block-reversal-engine'),
    row('plan:author-liquidity-sol-5m-v1:v1:abc', 'liquidity-trail-matrix-author-native', 'SOLUSD'),
    row('plan:author-liquidity-eth-15m-v1:v1:abc', 'liquidity-trail-matrix-author-native', 'ETHUSD', '15m'),
    row('liquidity-trail-matrix', 'liquidity-trail-matrix'),
  ]
  assert.deepEqual(authorWillyRows(rows, 'ETHUSD', '5m'), [liquidity])
  assert.equal(planScriptName(liquidity), 'Liquidity Trail Matrix')
})

test('a plan row that does not name its script is placed by the cohort with the same id', () => {
  const bare = row('plan:author-synapse-eth-5m-v1:v1:def', 'plan:author-synapse-eth-5m-v1:v1:def')
  const missing = row('plan:author-reactive-eth-5m-v1:v1:ghi', undefined)
  assert.equal(planSource(bare), null)
  assert.equal(needsCohorts([liquidity], 'ETHUSD', '5m'), false)
  assert.equal(needsCohorts([liquidity, bare], 'ETHUSD', '5m'), true)
  // Rows of another frame or family never ask for the cohort list.
  assert.equal(needsCohorts([row('plan:control:v1:x', undefined)], 'ETHUSD', '5m'), false)
  assert.deepEqual(authorWillyRows([bare, missing], 'ETHUSD', '5m'), [])
  const cohorts = [
    { id: bare.scannerId, sourceScannerId: 'synapse-trail-pro-author-native' },
    { id: missing.scannerId, sourceScannerId: 'not-a-willy-script' },
  ]
  assert.deepEqual(authorWillyRows([bare, missing], 'ETHUSD', '5m', cohorts), [bare])
  assert.equal(planScriptName(bare, cohorts), 'Synapse Trail Pro')
})

test('plan tiles are computed from exactly the rows given, as the journal counts them', () => {
  assert.deepEqual(planStats([]), { closed: 0, net: null, winRate: null, pending: 0 })
  const stats = planStats([
    { net: 3, accountingPending: false },
    { net: -1.5, accountingPending: false },
    { net: 0, accountingPending: false },
    { net: 9, accountingPending: true },
    { net: null, accountingPending: false },
  ])
  assert.equal(stats.closed, 5)
  assert.equal(stats.net, 1.5)
  assert.equal(stats.pending, 2)
  assert.ok(Math.abs(stats.winRate! - 100 / 3) < 1e-9)
})

test('scanned frames come from enabled scanners only, and are unknown when none names the market', () => {
  const config = {
    timeframes: ['15m'],
    scanners: {
      a: { enabled: true, symbols: ['ETHUSD'], timeframes: null },
      b: { enabled: true, symbols: ['ETHUSD', 'SOLUSD'], timeframes: ['30m', '15m'] },
      c: { enabled: false, symbols: ['ETHUSD'], timeframes: ['1m'] },
      d: { enabled: true, symbols: ['SOLUSD'], timeframes: ['5m'] },
      // Explicit pairs win over the symbol list, and an empty pair list allocates nothing.
      e: {
        enabled: true,
        symbols: ['ETHUSD'],
        timeframes: ['1m'],
        pairs: [
          { symbol: 'ETHUSD', tf: '3m' },
          { symbol: 'SOLUSD', tf: '1m' },
        ],
      },
      f: { enabled: true, symbols: ['ETHUSD'], timeframes: ['1m'], pairs: [] },
    },
  }
  assert.deepEqual(scannedFrames(config, 'ETHUSD'), ['3m', '15m', '30m'])
  assert.equal(scannedFrames({ timeframes: ['15m'], scanners: {} }, 'ETHUSD'), null)
  assert.equal(scannedFrames(undefined, 'ETHUSD'), null)
  assert.equal(frameList(['15m']), '15m')
  assert.equal(frameList(['5m', '15m']), '5m and 15m')
  assert.equal(frameList(['1m', '5m', '15m']), '1m, 5m and 15m')
})

test('a position cap of zero reads as no cap', () => {
  assert.equal(positionCap(0), 'No cap')
  assert.equal(positionCap(2), '2')
  assert.equal(positionCap(undefined), '—')
  assert.equal(positionCap(null), '—')
})

test('six scripts have a replayable lifecycle and the default is Liquidity Trail Matrix', () => {
  assert.equal(LIFECYCLE_SCRIPTS.length, 6)
  assert.equal(new Set(LIFECYCLE_SCRIPTS.map((script) => script.id)).size, 6)
  assert.equal(lifecycleScript(null).id, DEFAULT_LIFECYCLE_SCRIPT)
  assert.equal(lifecycleScript(null).name, 'Liquidity Trail Matrix')
  assert.equal(lifecycleScript('not-a-script').id, DEFAULT_LIFECYCLE_SCRIPT)
  // Context scripts have no lifecycle; another version of a listed script resolves to its option.
  assert.equal(lifecycleScript('bitcoin-almanac').id, DEFAULT_LIFECYCLE_SCRIPT)
  assert.equal(lifecycleScript('synapse-trail-pro').id, 'synapse-trail-pro')
  assert.equal(lifecycleScript('liquidity-trail-matrix').id, DEFAULT_LIFECYCLE_SCRIPT)
})

test('a replay is asked for once per bar and never faster than every 30 seconds', () => {
  assert.equal(lifecycleRefetchMs('1m'), 60_000)
  assert.equal(lifecycleRefetchMs('30m'), 1_800_000)
  assert.ok(lifecycleRefetchMs('unknown') >= 30_000)
})

test('plan figures wait for the plan list and are marked partial when it fails', () => {
  assert.equal(planPlacement(false, false, false), 'placed')
  assert.equal(planPlacement(false, false, true), 'placed')
  assert.equal(planPlacement(true, true, false), 'placed')
  // A failed refresh keeps the list already loaded.
  assert.equal(planPlacement(true, true, true), 'placed')
  assert.equal(planPlacement(true, false, false), 'waiting')
  assert.equal(planPlacement(true, false, true), 'partial')
})
