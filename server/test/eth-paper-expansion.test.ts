import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_CONFIG, ETH_SCANNER_PAPER_FRAMES } from '../src/config.ts';
import { expandShortFrames } from '../../ops/eth-paper-lifecycle.ts';
import { expandPaper, requestEthClear } from '../../ops/eth-paper-expansion.ts';
import type { PaperEngine } from '../src/paper/engine.ts';

const strat = 'strat-trap-vwap-engine-author-native';
const additions = ['precision-sniper', 'stealthtrail-supertrend', 'breakout-pattern-setup'];
const stopIds = ['adaptive-squeeze-momentum-pro', 'phantom-trend-cloud'];
function fixture() {
  const c = structuredClone(DEFAULT_CONFIG);
  c.symbols = ['ETHUSD'];
  c.timeframes = [...ETH_SCANNER_PAPER_FRAMES];
  c.runtimeProfile = 'eth-scalping';
  c.incubator.enabled = false;
  c.validation.shadow.enabled = false;
  c.ethScannerPaper = { minMarginUsd: 50, maxMarginUsd: 100, minLeverage: 5, maxLeverage: 50 };
  c.incubator.paperOnlyCells = c.timeframes.map((tf) => ({ symbol: 'ETHUSD', tf }));
  Object.assign(c.paper, {
    maxLeverage: 50,
    requireQuote: true,
    useSpread: true,
    liquidation: true,
    fallbackRR: [2, 4, 6],
  });
  c.risk.marketGate = { ...c.risk.marketGate!, enabled: true, freshDepth: true, maxBookCostPct: 0.1 };
  c.scanners = {};
  for (const id of [strat, ...additions, ...stopIds]) {
    c.scanners[id] = {
      enabled: true,
      symbols: null,
      timeframes: null,
      exitMode: 'both',
      sources: stopIds.includes(id) ? undefined : ['alert'],
      pairs: id === strat ? structuredClone(c.incubator.paperOnlyCells) : [{ symbol: 'ETHUSD', tf: '15m' }],
    };
  }
  Object.assign(c.scanners[strat], {
    reader: 3,
    inputs: { entryModeInput: 'Trap Bar', alertFmtInput: 'JSON', entryAlertInput: true },
  });
  return c;
}

test('ETH cutover adds only nine allocations, explicit alert sources and Both mode', () => {
  const cfg = fixture();
  const expected = structuredClone(cfg);
  for (const id of additions)
    expected.scanners[id].pairs!.push(...['1m', '3m', '5m'].map((tf) => ({ symbol: 'ETHUSD', tf })));
  for (const id of stopIds) expected.scanners[id].sources = ['alert'];
  expected.scanners[strat].inputs!.entryModeInput = 'Both';
  const next = expandPaper(cfg);
  assert.deepEqual(next, expected);
  assert.deepEqual(expandPaper(next), next);
  assert.deepEqual(cfg, fixture());
  assert.throws(() => expandPaper({ ...cfg, symbols: ['BTCUSD'] }));
  assert.throws(() => expandPaper({ ...cfg, execution: { ...cfg.execution, allowProduction: true } }));
  cfg.risk.marketGate!.freshDepth = false;
  assert.throws(() => expandPaper(cfg), /depth/);
});

test('manual clear refuses a stale reference or unverified position before issuing any exit', () => {
  let touched = false;
  const book = {
    book: 0,
    openPositions: () => [{ symbol: 'ETHUSD', tf: '1m' }],
    supportsVerifiedExit: () => false,
    closeAll: () => {
      touched = true;
    },
  } as unknown as PaperEngine;
  assert.throws(() => requestEthClear(book, 1500, Date.now() - 20000), /Fresh/);
  assert.throws(() => requestEthClear(book, 1500, Date.now()), /unverified/);
  assert.equal(touched, false);
});

test('short frame cutover changes only nine ETH Paper assignments, refusing drift and ML RSI', () => {
  const cfg = expandPaper(fixture());
  const sweep = 'htf-sweep-cisd-market';
  cfg.scanners[sweep] = {
    ...structuredClone(cfg.scanners[stopIds[0]]),
    inputs: { entryModeInput: 'Market', webhookInput: true, intrabarModelInput: 'Conservative' },
  };
  const expected = structuredClone(cfg);
  for (const id of [sweep, ...stopIds])
    expected.scanners[id].pairs!.push(...['1m', '3m', '5m'].map((tf) => ({ symbol: 'ETHUSD', tf })));
  const next = expandShortFrames(cfg);
  assert.deepEqual(next, expected);
  assert.deepEqual(expandShortFrames(next), next);
  assert.throws(() => expandShortFrames({ ...cfg, execution: { ...cfg.execution, allowProduction: true } }));
  cfg.scanners[strat].inputs!.entryModeInput = 'Trap Bar';
  assert.throws(() => expandShortFrames(cfg), /Both/);
  cfg.scanners[strat].inputs!.entryModeInput = 'Both';
  cfg.scanners[sweep].inputs!.intrabarModelInput = 'Other';
  assert.throws(() => expandShortFrames(cfg), /reading/);
  next.scanners['machine-learning-rsi-ai-classification-ranking-zeiierman'] = next.scanners[sweep];
  assert.throws(() => expandShortFrames(next), /held/);
});
