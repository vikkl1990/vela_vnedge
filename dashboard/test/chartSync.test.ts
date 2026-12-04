import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ChartObservation, SignalReceipt } from '../../shared/chartVerification.ts'
import { compareChartDisplay } from '../src/chart/verification.ts'
import { inChartContext, scannerLabels } from '../src/chart/selectedContext.ts'

const label = (at: number | null, price = 100) =>
  JSON.stringify([at, price, 'F38 (R1)', 'label_left', 1700000000000])
function pair() {
  const shared = {
    scannerId: 'dinapoli',
    symbol: 'BTCUSD',
    tf: '1h',
    barTime: 1700000000000,
    sourceHash: 'same',
    readingHash: 'same-reader',
    timezone: 'UTC',
    inputs: {},
    historyFrom: 1699990000000,
    historyHash: 'same-bars',
    signalMetadata: 'same-units',
  }
  const receipt: SignalReceipt = {
    ...shared,
    at: 1700003600000,
    bars: 10,
    candle: { time: shared.barTime, open: 100, high: 102, low: 99, close: 101, volume: 1 },
    outputs: { level: { kind: 'plot', value: 100 } },
    signals: [],
    signalCoverage: 'outputs-only',
    truncated: false,
    channels: { alerts: ['entry-alert'], labels: [label(0)], labelsVerified: true, truncated: false },
  }
  const observation: ChartObservation = {
    ...shared,
    inputsChanged: false,
    historyBars: 10,
    complete: true,
    values: { level: 100 },
    channels: { alerts: ['entry-alert'], labels: [label(null)], labelsVerified: true, truncated: false },
  }
  return { receipt, observation }
}
test('legacy future drawing anchors stay unverified while matching plots and alerts are identified accurately', () => {
  const { observation, receipt } = pair()
  const result = compareChartDisplay(observation, receipt)
  assert.equal(result.status, 'Plots and alerts agree; drawing anchors unverified')
  assert.equal(result.comparable, false)
  assert.deepEqual(result.differences, [])
  assert.equal(receipt.channels!.labels[0], label(0))
})
test('missing anchors never suppress real price, alert, source, history, reader or metadata disagreement', () => {
  for (const change of [
    'price',
    'alert',
    'source',
    'history',
    'reader',
    'metadata',
    'truncated',
    'strategy',
  ]) {
    const { observation, receipt } = pair()
    if (change === 'price') observation.channels!.labels = [label(null, 99)]
    if (change === 'alert') observation.channels!.alerts = []
    if (change === 'source') observation.sourceHash = 'wrong'
    if (change === 'history') observation.historyHash = 'wrong'
    if (change === 'reader') observation.readingHash = 'wrong'
    if (change === 'metadata') observation.signalMetadata = 'wrong'
    if (change === 'truncated') observation.channels!.truncated = true
    if (change === 'strategy') observation.channels!.unavailable = 'Strategy-ledger channels unverified'
    const result = compareChartDisplay(observation, receipt)
    assert.equal(result.comparable, false, change)
    assert.notEqual(result.status, 'Plots and alerts agree; drawing anchors unverified', change)
    if (change === 'price') assert.ok(result.differences.includes('label state'))
    if (change === 'alert') assert.ok(result.differences.includes('alert payloads'))
  }
})
test('fully captured drawing anchors still require an exact match', () => {
  const { observation, receipt } = pair()
  observation.channels!.labels = receipt.channels!.labels = [label(1700000000000)]
  assert.equal(compareChartDisplay(observation, receipt).comparable, true)
  observation.channels!.labels = [label(1700000000000, 99)]
  assert.deepEqual(compareChartDisplay(observation, receipt).differences, ['label state'])
})
test('chart events require selected scanner identity, market and exact recorded timeframe, including cohorts', () => {
  const row = { scannerId: 'chosen', symbol: 'ETHUSD', tf: '1h' }
  assert.equal(inChartContext(row, ['chosen'], 'ETHUSD', '1h'), true)
  assert.equal(inChartContext(row, ['other'], 'ETHUSD', '1h'), false)
  assert.equal(inChartContext(row, ['chosen'], 'ETHUSD', '15m'), false)
  assert.equal(inChartContext(row, ['chosen'], 'BTCUSD', '1h'), false)
  assert.equal(inChartContext(row, [], 'ETHUSD', '1h'), false)
  assert.equal(inChartContext({ ...row, scannerId: 'candidate-v2' }, ['candidate-v1'], 'ETHUSD', '1h'), false)
})

test('duplicate scanner names retain distinct selectable identities', () => {
  const labels = scannerLabels([
    { id: 'a', name: 'Trend' },
    { id: 'b', name: 'Trend' },
    { id: 'c', name: 'Unique' },
  ])
  assert.equal(labels.get('a'), 'Trend · a')
  assert.equal(labels.get('b'), 'Trend · b')
  assert.equal(labels.get('c'), 'Unique')
})
