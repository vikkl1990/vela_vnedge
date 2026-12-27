import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FrameBlocks,
  frameUnsupported,
  readFrameBlocks,
  scoreSignals,
  staleVerdicts,
  STALE_VERDICT_MS,
} from './adapt.ts';

const NOW = Date.UTC(2026, 11, 27);
const row = (scannerId: string, reason: string, ageDays: number, quarantined = true) =>
  ({
    scannerId,
    fails: 2,
    lastAt: NOW - ageDays * 86_400_000,
    lastError: reason,
    reason,
    quarantined,
  }) as any;

test('only an old runtime verdict on an enabled scanner is given another try', () => {
  const rows = [
    row('ml-adaptive-supertrend', 'does not transpile', 95),
    row('runtime-gap', 'PineTS runtime gap — re-screen after a runtime upgrade', 60),
    row('fresh-failure', 'does not transpile', 3),
    row('already-retried', 'does not transpile (retried 2026-10-27)', 60),
    row('repainter', 'repaints: entries move after the bar closes', 200),
    row('hungry', 'memory: one run on ETHUSD took 900 MB', 200),
    row('disabled-script', 'does not transpile', 95),
    row('not-quarantined', 'does not transpile', 95, false),
    row('machine-learning-rsi-ai-classification-ranking-zeiierman', 'does not transpile', 95),
  ];
  assert.deepEqual(
    staleVerdicts(rows, (id) => id !== 'disabled-script', NOW),
    ['ml-adaptive-supertrend', 'runtime-gap'],
  );
  assert.equal(STALE_VERDICT_MS, 30 * 86_400_000);
});

test('a script that needs a lower timeframe than the chart is a frame problem, not a broken script', () => {
  assert.ok(frameUnsupported('Timeframe 5 is not lower than or equal to chart timeframe 1'));
  assert.ok(
    frameUnsupported("Invalid lower timeframe: '15'. The timeframe must be lower than or equal to '1'"),
  );
  assert.ok(frameUnsupported('Timeframe 1 (60) must be strictly higher than the chart timeframe (60)'));
  assert.ok(!frameUnsupported('i.size is not a function'));
  assert.ok(!frameUnsupported(null));
});

test('a frame block removes one timeframe, is recorded once and survives a restart', () => {
  const kv = new Map<string, unknown>();
  const db = {
    kvGet: (k: string) => kv.get(k),
    kvSet: (k: string, v: unknown) => void kv.set(k, structuredClone(v)),
  } as any;
  const blocks = new FrameBlocks(db);
  assert.equal(blocks.blocked('range-breakout-signals', '1m'), false);
  assert.equal(
    blocks.block(
      'range-breakout-signals',
      '1m',
      'Timeframe 5 is not lower than or equal to chart timeframe 1',
    ),
    true,
  );
  assert.equal(blocks.block('range-breakout-signals', '1m', 'again'), false, 'the first reason is kept');
  blocks.block('range-breakout-signals', '3m', 'Timeframe 5 is not lower than or equal to chart timeframe 3');
  assert.equal(blocks.blocked('range-breakout-signals', '5m'), false, 'its other frames keep running');
  const again = new FrameBlocks(db);
  assert.deepEqual(Object.keys(again.list()['range-breakout-signals']), ['1m', '3m']);
  assert.match(readFrameBlocks(db)['range-breakout-signals']['1m'], /chart timeframe 1$/);
  // A read-only process (the API) can read blocks and never writes them.
  const ro = new FrameBlocks({
    ...db,
    readOnly: true,
    kvSet: () => assert.fail('wrote from a read-only process'),
  } as any);
  ro.block('other', '1m', 'x');
});

test('entries are scored by the next hour after a round trip, and thin samples rank last', () => {
  const M = 60_000;
  const t0 = Date.UTC(2026, 11, 26, 12, 0);
  // Price rises 1 bp a minute: over an hour a long gains about 60 bps, a short loses it.
  const bars = Array.from({ length: 200 }, (_, i) => ({ time: t0 + i * M, close: 1500 * (1 + i / 10_000) }));
  const signals = [
    ...Array.from({ length: 25 }, (_, i) => ({
      scannerId: 'follows',
      tf: '1m',
      side: 'long',
      at: t0 + i * M + 4_000,
    })),
    ...Array.from({ length: 25 }, (_, i) => ({
      scannerId: 'fades',
      tf: '5m',
      side: 'short',
      at: t0 + i * M,
    })),
    { scannerId: 'rare', tf: '1h', side: 'long', at: t0 + 5 * M },
    { scannerId: 'too-recent', tf: '1m', side: 'long', at: t0 + 190 * M },
    { scannerId: 'no-side', tf: '1m', side: null, at: t0 },
  ];
  const scores = scoreSignals(signals, bars, 60 * M, 11.8);
  assert.deepEqual(
    scores.map((s) => [s.scannerId, s.n, s.thin]),
    [
      ['follows', 25, false],
      ['fades', 25, false],
      ['rare', 1, true],
    ],
    'a scanner with a single entry is listed last whatever it made',
  );
  const follows = scores[0];
  assert.ok(Math.abs(follows.meanBps - (60 / (1 + 12 / 10_000) - 11.8)) < 0.6, String(follows.meanBps));
  assert.equal(follows.winRate, 100);
  assert.ok(scores[1].meanBps < -70 && scores[1].winRate === 0);
});

test('an entry is scored from its bar close, however late the signal arrived', () => {
  const M = 60_000,
    t0 = 1_800_000_000_000;
  // Price climbs one basis point a minute: a later start gives a different result only if the start moves.
  const bars = Array.from({ length: 200 }, (_, i) => ({ time: t0 + i * M, close: 1000 * (1 + i / 10_000) }));
  const closedAt = t0 + 30 * M;
  const [prompt] = scoreSignals(
    [{ scannerId: 'p', tf: '15m', side: 'long', at: closedAt + 3_000, closedAt }],
    bars,
    60 * M,
    0,
  );
  const [late] = scoreSignals(
    [{ scannerId: 'l', tf: '15m', side: 'long', at: closedAt + 150_000, closedAt }],
    bars,
    60 * M,
    0,
  );
  assert.equal(late.meanBps, prompt.meanBps);
  // The bar that closes at `closedAt` is the one-minute bar opened a minute earlier.
  const from = bars[29].close,
    to = bars[89].close;
  assert.ok(Math.abs(prompt.meanBps - (to / from - 1) * 1e4) < 1e-9);
  // Without a bar close the arrival minute is used, as before.
  const [arrival] = scoreSignals(
    [{ scannerId: 'a', tf: '15m', side: 'long', at: closedAt + 150_000 }],
    bars,
    60 * M,
    0,
  );
  assert.notEqual(arrival.meanBps, prompt.meanBps);
});
