import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { replayRuntime, type ReplayEvent } from '../src/paper/runtimeReplay.ts';
import { assertParity } from './support/parity.ts';

const T = Date.UTC(2026, 10, 2, 12);
const manifest = {
  version: 1 as const,
  policyInput: 'phase1-owned-fixture-v1',
  dataId: 'synthetic-execution-v1',
  sources: { s: 'owned-source-v1', other: 'owned-source-v1' },
  limitations: [
    'Accepted-input execution replay; scanner extraction is covered separately by the App fixture. No historical exchange queue reconstruction.',
  ],
};
function config() {
  const cfg = structuredClone(DEFAULT_CONFIG);
  Object.assign(cfg.paper, {
    initialEquity: 1000,
    slippageBps: 0,
    quotedSlippageBps: 0,
    feeRatePct: 0.05,
    makerFeeRatePct: 0.02,
    feeTaxPct: 18,
    liquidation: false,
    latencyMs: 0,
    fillSource: 'tape',
    useSpread: false,
    requireQuote: false,
    minRiskFeeRatio: 0,
    skipScriptStops: false,
    floorAtR: 0,
    trailAfterR: 0,
    trailSteps: [],
    trailGiveBackPct: 0,
    limitEntry: undefined,
  });
  cfg.risk.enabled = true;
  cfg.risk.maxPositionsTotal = 1;
  cfg.risk.regime.enabled = false;
  return cfg;
}
function entry(at: number, sequence: number, scannerId = 's'): ReplayEvent {
  return {
    kind: 'entry',
    at,
    sequence,
    event: {
      kind: 'entry',
      side: 'long',
      price: 100,
      sl: 99,
      tp: [101, 102, 103],
      label: 'long',
      message: '',
      source: 'alert',
      barTime: T - 3600000,
      barIndex: 0,
    },
    context: {
      scannerId,
      scannerName: scannerId,
      symbol: 'BTCUSD',
      tf: '1h',
      market: { tickSize: 0.01, contractValue: 1 },
      atr: 1,
      refPrice: 100,
      signalId: null,
      exitMode: 'both',
    },
  };
}
test('parity: risk refusals, funding, stop fees and restart keep their financial and policy identity', () => {
  const events: ReplayEvent[] = [
    entry(T, 1),
    { kind: 'trade', symbol: 'BTCUSD', price: 100, qty: 1000, exchangeAt: T + 1, at: T + 1, sequence: 2 },
    entry(T + 2, 3, 'other'),
    { kind: 'funding', symbol: 'BTCUSD', ratePct: 0.01, mark: 100, at: T + 3, sequence: 4 },
    { kind: 'restart', at: T + 4, sequence: 5 },
    { kind: 'trade', symbol: 'BTCUSD', price: 98.8, qty: 1000, exchangeAt: T + 5, at: T + 5, sequence: 6 },
    entry(T + 6, 7, 'other'),
  ];
  const result = replayRuntime(config(), events, manifest);
  assert.equal(result.trades.length, 1);
  assert.equal(result.trades[0].exitReason, 'sl');
  assert.ok(result.trades[0].funding < 0, 'long pays the recorded positive funding rate');
  assert.ok(result.trades[0].fees > 0, 'closed trade retains actual entry and exit costs');
  assert.ok(result.decisions.some((d) => d.reason?.includes('max positions')));
  assert.ok(result.decisions.some((d) => d.reason?.includes('re-entry cooldown')));
  assertParity('execution-risk-stop', { config: config(), events, result });
});

test('parity: resting maker order survives restart and expires without a fabricated downtime fill', () => {
  const cfg = config();
  cfg.paper.limitEntry = { enabled: true, books: ['account'], tfs: ['1h'], atr: 0.2, bars: 2 };
  const events: ReplayEvent[] = [
    entry(T, 1),
    { kind: 'restart', at: T + 1, sequence: 2 },
    { kind: 'trade', symbol: 'BTCUSD', price: 101, qty: 1000, exchangeAt: T + 2, at: T + 2, sequence: 3 },
    {
      kind: 'bar',
      symbol: 'BTCUSD',
      at: T + 3 * 3600000,
      sequence: 4,
      bar: { time: T + 2 * 3600000, open: 100, high: 101, low: 100, close: 100, volume: 1 },
    },
  ];
  const result = replayRuntime(cfg, events, manifest);
  assert.equal(result.trades.length, 0);
  assert.equal(result.open.length, 0);
  assert.equal(result.pending.length, 0);
  assert.equal(result.orders.length, 0);
  assertParity('execution-maker-expiry', { config: cfg, events, result });
});
