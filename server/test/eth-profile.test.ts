import test from 'node:test';
import assert from 'node:assert/strict';
import { ethScalpingConfiguration } from '../../ops/eth-scalping-profile.ts';
import { DEFAULT_CONFIG, validateConfig } from '../src/config.ts';

test('the ETH runtime projection preserves settings and only schedules allocated Willy scalpers', () => {
  const before = structuredClone(DEFAULT_CONFIG);
  before.ethScannerPaper = { minMarginUsd: 50, maxMarginUsd: 100, minLeverage: 5, maxLeverage: 50 };
  before.paper.maxLeverage = 75;
  before.paper.requireQuote = true;
  before.paper.useSpread = true;
  before.risk.marketGate = {
    ...before.risk.marketGate!,
    enabled: true,
    freshDepth: true,
    maxBookCostPct: 0.25,
  };
  before.incubator.paperOnlyCells = ['1m', '3m', '5m', '15m', '30m', '1h', '4h'].map((tf) => ({
    symbol: 'ETHUSD',
    tf,
  }));
  const scanner = { enabled: true, symbols: null, timeframes: null, exitMode: 'both' as const };
  before.scanners = {
    'reaction-level-matrix': {
      ...scanner,
      pairs: [
        { symbol: 'ETHUSD', tf: '15m' },
        { symbol: 'ETHUSD', tf: '1h' },
        { symbol: 'ETHUSD', tf: '2h' },
        { symbol: 'BTCUSD', tf: '15m' },
      ],
    },
    macd: { ...scanner, pairs: [{ symbol: 'ETHUSD', tf: '15m' }] },
  };
  before.incubator.enabled = true;
  const snapshot = structuredClone(before);
  const next = ethScalpingConfiguration(before, before);
  assert.deepEqual(before, snapshot);
  assert.deepEqual(next.paper, before.paper);
  assert.deepEqual(next.risk, before.risk);
  assert.deepEqual(next.ethScannerPaper, before.ethScannerPaper);
  assert.equal(next.incubator.enabled, false);
  assert.equal(next.scanners.macd.enabled, false);
  // 1h is a desk frame since decision 367; 2h and other markets are still dropped.
  assert.deepEqual(next.scanners['reaction-level-matrix'].pairs, [
    { symbol: 'ETHUSD', tf: '15m' },
    { symbol: 'ETHUSD', tf: '1h' },
  ]);
  assert.deepEqual(validateConfig(next), []);
  next.scanners.macd.enabled = true;
  assert.match(validateConfig(next).join('; '), /scanner macd: ETH scalping profile/);
});

test('an ETH position awaiting settlement cannot seed a shorter price window than the 1m scanners', async () => {
  const { App } = await import('../src/app.ts');
  for (const [ethScalpingOnly, symbol, expected] of [
    [true, 'ETHUSD', 1000],
    [true, 'BTCUSD', 300],
    [false, 'ETHUSD', 300],
  ] as const) {
    const end = new Error('first subscription recorded');
    const book = { pendingEntries: () => [], openPositions: () => [] };
    const idle = { start: () => {} };
    const seen: unknown[][] = [];
    const app = {
      ethScalpingOnly,
      db: { readOnly: false },
      config: { get: () => ({ historyBars: 1000 }) },
      paper: { ...book, openPositions: () => [{ symbol }] },
      shadow: book,
      startExecutionLoops: () => {},
      tapeAudit: idle,
      context: idle,
      accountObserver: idle,
      feed: { ...idle, subscribe: () => {} },
      resolveUniverse: async () => {},
      candleArchive: idle,
      candles: {
        has: () => false,
        track: async (...args: unknown[]) => {
          seen.push(args);
          throw end;
        },
      },
    } as unknown as InstanceType<typeof App>;
    await assert.rejects(App.prototype.start.call(app), end);
    assert.deepEqual(seen, [[symbol, '1m', expected]]);
  }
});
