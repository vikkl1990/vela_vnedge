import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, type AppConfig, type PaperConfig } from '../config.ts';
import { BASKET_SCANNER } from './basket.ts';
import {
  ORIGIN_GATES,
  PRECHECK_GATES,
  firstRefusal,
  paperOnlyRefusal,
  scannerPaperRefusal,
  signalAgeSec,
  type EntryGateEnv,
  type GateCell,
} from './entryGates.ts';

const ethPaper = { independentSides: true, executionModel: 'coordinated-depth-v1' } as any;
const config = (over: Partial<AppConfig> = {}): AppConfig =>
  ({
    ...DEFAULT_CONFIG,
    runtimeProfile: 'eth-scalping',
    execution: { ...DEFAULT_CONFIG.execution, mode: 'paper' },
    incubator: { ...DEFAULT_CONFIG.incubator, paperOnlyCells: [{ symbol: 'ETHUSD', tf: '15m' }] },
    ethScannerPaper: ethPaper,
    ...over,
  }) as AppConfig;
const env = (over: Partial<EntryGateEnv> = {}): EntryGateEnv => ({
  book: 0,
  config: config(),
  executionIntent: false,
  causalExits: true,
  fillMode: 'simulated',
  independentEthSides: true,
  depthPolicy: true,
  ...over,
});
const tf = 15 * 60_000;
const barTime = Date.UTC(2026, 11, 26, 6, 0);
const ctx = (over: Partial<GateCell> = {}): GateCell => ({
  scannerId: 'some-scanner',
  symbol: 'ETHUSD',
  tf: '15m',
  at: barTime + tf + 3_000,
  ...over,
});
const ev = { side: 'long' as const, barTime };

test('the gate lists keep the order admission has always used', () => {
  assert.deepEqual(
    ORIGIN_GATES.map((g) => g.name),
    // Decision 377 puts record-only first: nothing else needs to be judged for a scanner that never trades.
    ['record-only', 'paper-only-cell', 'native-profile-shadow', 'sol-variant-plan', 'basket-plan'],
  );
  assert.deepEqual(
    PRECHECK_GATES.map((g) => g.name),
    ['timeframe-alignment', 'size-scale', 'exchange-status', 'signal-age'],
  );
});

test('origin gates admit an ETH Paper cell and name the first rule that refuses', () => {
  assert.equal(firstRefusal(ORIGIN_GATES, env(), { ev, ctx: ctx() }), null);
  assert.deepEqual(firstRefusal(ORIGIN_GATES, env(), { ev, ctx: ctx({ symbol: 'BTCUSD' }) }), {
    gate: 'paper-only-cell',
    reason: 'ETH scalping profile permits only ETH Paper entries',
  });
  assert.equal(
    paperOnlyRefusal(env({ book: 2 }), ctx()),
    'ETH scalping profile permits only ETH Paper entries',
  );
  // Outside the ETH profile a paper-only cell still refuses a mirrored book.
  const general = env({ config: config({ runtimeProfile: undefined }), executionIntent: true });
  assert.equal(paperOnlyRefusal(general, ctx()), 'cell reserved for paper execution');
  assert.equal(paperOnlyRefusal({ ...general, executionIntent: false }, ctx()), null);
  // The paper-only rule comes first, so a basket signal on a foreign cell reports that rule.
  assert.equal(
    firstRefusal(ORIGIN_GATES, env(), { ev, ctx: ctx({ scannerId: BASKET_SCANNER, symbol: 'SOLUSD' }) })!
      .gate,
    'paper-only-cell',
  );
  assert.deepEqual(firstRefusal(ORIGIN_GATES, general, { ev, ctx: ctx({ scannerId: BASKET_SCANNER }) }), {
    gate: 'paper-only-cell',
    reason: 'cell reserved for paper execution',
  });
  assert.deepEqual(
    firstRefusal(
      ORIGIN_GATES,
      { ...general, executionIntent: false },
      { ev, ctx: ctx({ scannerId: BASKET_SCANNER }) },
    ),
    { gate: 'basket-plan', reason: 'basket scanner requires an isolated execution plan' },
  );
});

test('prechecks refuse in order: alignment, size scale, exchange status, then signal age', () => {
  const paper = { maxSignalAgeSec: 60 } as PaperConfig;
  const run = (e: EntryGateEnv, c = ctx(), planned = false) =>
    firstRefusal(PRECHECK_GATES, e, { ev, ctx: c, paper, planned });
  assert.equal(run(env()), null);
  const all = env({ alignmentBlock: () => 'higher frame disagrees', exchangeBlock: () => 'market halted' });
  const late = ctx({ at: barTime + tf + 90_000, sizeScale: 2 });
  assert.equal(run(all, late)!.gate, 'timeframe-alignment');
  assert.equal(run({ ...all, alignmentBlock: () => null }, late)!.reason, 'invalid entry size scale');
  assert.equal(
    run({ ...all, alignmentBlock: () => null }, { ...late, sizeScale: 0.5 })!.reason,
    'market halted',
  );
  assert.deepEqual(run(env(), { ...late, sizeScale: 1 }), {
    gate: 'signal-age',
    reason: 'stale signal: bar closed 90s ago (max 60s)',
  });
  // A planned reclaim order was aged when it was set up; no limit means no age gate.
  assert.equal(run(env(), { ...late, sizeScale: 1 }, true), null);
  assert.equal(
    firstRefusal(PRECHECK_GATES, env(), { ev, ctx: late, paper: { maxSignalAgeSec: 0 } as PaperConfig })
      ?.gate,
    'size-scale',
  );
  assert.equal(signalAgeSec({ barTime: 0 }, '15m', barTime), 0);
});

test('the ETH scanner policy gate needs the live policy, the depth sources and an unmirrored book', () => {
  const paper = { ethScannerPaper: ethPaper } as PaperConfig;
  assert.equal(scannerPaperRefusal(env(), ctx(), paper), null);
  assert.equal(scannerPaperRefusal(env(), ctx({ symbol: 'BTCUSD' }), {} as PaperConfig), null);
  assert.equal(
    scannerPaperRefusal(env({ depthPolicy: false }), ctx(), paper),
    'scanner entry requires the active ETH Paper depth policy',
  );
  assert.equal(
    scannerPaperRefusal(env({ independentEthSides: false }), ctx(), paper),
    'independent ETH Paper policy changed or unavailable',
  );
  // The cell's stored policy no longer matches the runtime one.
  assert.equal(
    scannerPaperRefusal(env(), ctx(), {} as PaperConfig),
    'independent ETH Paper policy changed or unavailable',
  );
});
