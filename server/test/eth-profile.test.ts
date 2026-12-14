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
  before.incubator.paperOnlyCells = ['1m', '3m', '5m', '15m', '30m'].map((tf) => ({ symbol: 'ETHUSD', tf }));
  const scanner = { enabled: true, symbols: null, timeframes: null, exitMode: 'both' as const };
  before.scanners = {
    'reaction-level-matrix': {
      ...scanner,
      pairs: [
        { symbol: 'ETHUSD', tf: '15m' },
        { symbol: 'ETHUSD', tf: '1h' },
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
  assert.deepEqual(next.scanners['reaction-level-matrix'].pairs, [{ symbol: 'ETHUSD', tf: '15m' }]);
  assert.deepEqual(validateConfig(next), []);
  next.scanners.macd.enabled = true;
  assert.match(validateConfig(next).join('; '), /scanner macd: ETH scalping profile/);
});
