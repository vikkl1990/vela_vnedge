import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { DEFAULT_CONFIG, type AppConfig } from '../config.ts';
import { ethFamilyReport } from './ethFamilies.ts';
import { familyOf } from '../../../shared/ethFamilies.ts';
import { ORIGIN_GATES, firstRefusal } from '../paper/entryGates.ts';

const FRAMES = ['1m', '3m', '5m', '15m', '30m', '1h', '4h'];
const pairs = (tfs: string[]) => tfs.map((tf) => ({ symbol: 'ETHUSD', tf }));
const meta = new Map(
  [
    ['precision-sniper', 'Precision Sniper', 'IZj18oYZ-Precision-Sniper-WillyAlgoTrader.pine'],
    ['vwap-range-breakout', 'VWAP Range Breakout (Zeiierman)', '6W1FuMlT-VWAP-Range-Breakout-Zeiierman.pine'],
    ['kalman-step-signals', 'Kalman Step Signals [AlgoAlpha]', 'x-Kalman-Step-Signals-AlgoAlpha.pine'],
    ['some-other-script', 'Some Other Script', 'y-Some-Other.pine'],
    [
      'volume-breakout-20-bar-operator',
      'Volume Breakout (20-bar)',
      'OPERATOR10-Volume-Breakout-20-Bar-operator.pine',
    ],
  ].map(([id, name, file]) => [id, { id, name, file }]),
);
const cfg = {
  ...DEFAULT_CONFIG,
  scanners: {
    'precision-sniper': { enabled: true, pairs: pairs(['1m', '5m']) },
    'vwap-range-breakout': { enabled: true, pairs: pairs(['15m']) },
    'kalman-step-signals': { enabled: true, recordOnly: true, pairs: pairs(FRAMES) },
    'some-other-script': { enabled: true, pairs: pairs(['1m']) },
    'volume-breakout-20-bar-operator': { enabled: true, recordOnly: true, pairs: pairs(['5m']) },
    'trend-tracer': { enabled: false, pairs: pairs(['1m']) },
  },
} as unknown as AppConfig;

test('a script is placed by its own identity', () => {
  assert.equal(familyOf(meta.get('precision-sniper')!, true), 'willy');
  assert.equal(familyOf(meta.get('vwap-range-breakout')!, false), 'zeiierman');
  assert.equal(familyOf(meta.get('kalman-step-signals')!, false), 'algoalpha');
  assert.equal(familyOf(meta.get('volume-breakout-20-bar-operator')!, false), 'vnedge');
  assert.equal(familyOf(meta.get('some-other-script')!, false), undefined);
});

test('each enabled scanner is listed under its family with what it recorded per timeframe', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const now = Date.UTC(2026, 11, 26, 18, 0);
  const add = (
    scannerId: string,
    tf: string,
    kind: string,
    side: string | null,
    action: string,
    ago: number,
  ) =>
    db.insertSignal({
      at: now - ago,
      barTime: now - ago - 60_000,
      scannerId,
      scannerName: scannerId,
      symbol: 'ETHUSD',
      tf,
      kind,
      side,
      price: 1570,
      sl: null,
      tp: [],
      score: null,
      label: '',
      message: `${scannerId} ${tf} ${kind} ${ago}`,
      summary: '',
      source: 'alert',
      levelsSource: null,
      action,
      positionId: null,
    });
  add(
    'kalman-step-signals',
    '1m',
    'entry',
    'long',
    'rejected:record only: this scanner is recorded, not traded',
    60_000,
  );
  add(
    'kalman-step-signals',
    '1m',
    'entry',
    'short',
    'rejected:record only: this scanner is recorded, not traded',
    30_000,
  );
  add('kalman-step-signals', '4h', 'info', null, 'info', 10_000);
  add('precision-sniper', '5m', 'entry', 'long', 'opened', 50_000);
  add('precision-sniper', '5m', 'exit', 'long', 'closed', 20_000);
  add('precision-sniper', '5m', 'entry', 'long', 'opened', 30 * 3_600_000); // outside the window
  const r = ethFamilyReport(db, cfg, (id) => meta.get(id), FRAMES, now - 24 * 3_600_000, now);
  assert.equal(r.hours, 24);
  assert.deepEqual(
    Object.fromEntries(Object.entries(r.families).map(([k, v]) => [k, v.map((s) => s.id)])),
    {
      willy: ['precision-sniper'],
      zeiierman: ['vwap-range-breakout'],
      algoalpha: ['kalman-step-signals'],
      vnedge: ['volume-breakout-20-bar-operator'],
    },
    'a script outside the families and a disabled scanner are not listed',
  );
  const kalman = r.families.algoalpha[0];
  assert.equal(kalman.recordOnly, true);
  assert.deepEqual(kalman.frames, FRAMES);
  assert.deepEqual(kalman.cells['1m'], {
    entries: 2,
    exits: 0,
    info: 0,
    taken: 0,
    last: {
      at: now - 30_000,
      kind: 'entry',
      side: 'short',
      action: 'rejected:record only: this scanner is recorded, not traded',
    },
  });
  assert.deepEqual(
    kalman.cells['4h'],
    { entries: 0, exits: 0, info: 1, taken: 0, last: null },
    'information is counted, never the last move',
  );
  assert.deepEqual(kalman.cells['15m'], { entries: 0, exits: 0, info: 0, taken: 0, last: null });
  const sniper = r.families.willy[0];
  assert.equal(sniper.recordOnly, false);
  assert.deepEqual(sniper.frames, ['1m', '5m']);
  assert.equal(sniper.cells['5m'].entries, 1);
  assert.equal(sniper.cells['5m'].taken, 1);
  assert.equal(sniper.cells['5m'].last?.kind, 'exit');
});

test('a record-only scanner is refused at the first gate, before anything is sized', () => {
  const env = {
    book: 0,
    config: cfg,
    executionIntent: false,
    causalExits: true,
    fillMode: 'simulated',
    independentEthSides: true,
    depthPolicy: true,
  } as any;
  const cell = (scannerId: string) =>
    ({ ev: { side: 'long' }, ctx: { scannerId, symbol: 'ETHUSD', tf: '1m', at: 0 } }) as any;
  assert.deepEqual(firstRefusal([ORIGIN_GATES[0]], env, cell('kalman-step-signals')), {
    gate: 'record-only',
    reason: 'record only: this scanner is recorded, not traded',
  });
  assert.equal(firstRefusal([ORIGIN_GATES[0]], env, cell('precision-sniper')), null);
});
