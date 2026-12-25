import { WorkerPrograms } from './ethWorker.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { Indicator, PineTS } from 'pinets';
import { ScannerRegistry } from '../scanners/registry.ts';
import { installEthPaperSources } from '../scanners/ethPaperSources.ts';
import { ictWorkerClock, quarterProgram } from './ethSecondary.ts';
import { toKlines } from './provider.ts';
import type { WorkerJob } from './worker.ts';

const registry = new ScannerRegistry();
installEthPaperSources(registry.all());
const at = 1797350400000;
const bars = Array.from({ length: 1000 }, (_, i) => {
  const x = i % 32 < 6 ? 1500.15 : 1500 + Math.round(20 * Math.sin(i / 8) + (i % 13)) + (i % 5) / 20;
  return {
    time: at - (1000 - i) * 60000,
    open: x,
    close: x + (i % 5) - 2,
    high: x + 4,
    low: x - 3,
    volume: i % 25,
  };
});
const strat = 'strat-trap-vwap-engine-author-native';
function job(scannerId: string): WorkerJob {
  return {
    id: 1,
    scannerId,
    source: registry.get(scannerId)!.patched,
    symbol: 'ETHUSD',
    tf: '1m',
    tickSize: 0.05,
    bars,
    tailBars: 3,
    plotTail: 0,
    ethQuarterClose: at,
  };
}

test('only the pinned ETH quarter close uses a private secondary program', () => {
  const j = job(strat);
  const program = new Indicator(j.source);
  const view = quarterProgram(j, program);
  assert.ok(view instanceof Indicator && view !== program);
  const full = program.prepare();
  assert.notEqual(view.prepare().ltfSlices, full.ltfSlices);
  assert.equal(program.prepare().ltfSlices, full.ltfSlices);
  for (const change of [
    { symbol: 'BTCUSD' },
    { ethQuarterClose: undefined },
    { ethQuarterClose: at + 60000 },
    { tf: '15m' },
    { bars: bars.slice(1) },
    { tailBars: 'all' as const },
    { ledger: true },
    { scannerId: 'other' },
  ])
    assert.equal(quarterProgram({ ...j, ...change }, program), program);
  const source = j.source + '\n';
  const edited = new Indicator(source);
  assert.equal(quarterProgram({ ...j, source }, edited), edited);
  const changed = { ...full, ltfSlices: { ...full.ltfSlices, p466: () => 1 } };
  program.prepare = () => changed;
  assert.equal(view.prepare(), changed);
});

test('every pinned secondary parameter matches PineTS on every bar, including warmup and pivot ties', async () => {
  const data = toKlines(bars.slice(-270), 60);
  async function series(body: unknown, key: string) {
    const p = new PineTS(data, 'ETHUSD', '1', data.length);
    p.markAsSecondary();
    assert.ok(typeof body === 'function');
    const ctx = await p.runPretranspiled(body);
    const values = ctx.params[key];
    assert.ok(values.length >= data.length, key);
    return values;
  }
  let count = 0;
  for (const id of [
    strat,
    'synapse-trail-pro-author-native',
    'reactive-trail-system-author-native',
    'adaptive-squeeze-momentum-pro',
    'phantom-trend-cloud',
    'smarttrend-pro',
    'liquidity-pools-pro',
    'amd-po3-with-live-edge-stats',
    'adaptive-ichimoku-nexus',
    'meridian-flow',
    'mirage-liquidity-sweep-pro',
    'smart-breakout-targets',
    'stealthtrail-supertrend-ml-pro',
  ]) {
    const j = job(id);
    const program = new Indicator(j.source);
    const view = quarterProgram(j, program);
    assert.ok(view instanceof Indicator && view !== program, id);
    const full = program.prepare().ltfSlices!;
    const fast = view.prepare().ltfSlices!;
    assert.notEqual(fast, full, id);
    assert.deepEqual(Object.keys(fast), Object.keys(full));
    for (const [key, body] of Object.entries(full)) {
      const original = await series(body, key);
      const actual = await series(Reflect.get(fast, key), key);
      assert.ok(isDeepStrictEqual(original, actual), id + ' ' + key);
      count++;
    }
  }
  assert.equal(count, 34);
});

test('an input override cannot silently inherit pinned HTF lengths', () => {
  for (const id of [
    'adaptive-ichimoku-nexus',
    'meridian-flow',
    'mirage-liquidity-sweep-pro',
    'smart-breakout-targets',
  ]) {
    const j = job(id),
      program = new Indicator(j.source);
    for (const key of ['htfEmaLenInput', 'HTF EMA Length', 'htfMaLenInput', 'HTF MA Length']) {
      assert.equal(quarterProgram({ ...j, inputs: { [key]: 75 } }, program), program);
    }
  }
});

test('ICT keeps its 4h function and exactly matches daily and weekly history in the published revision', async (t) => {
  const id = 'ict-structure-engine';
  if (!registry.get(id)?.patched) return t.skip('ICT library is private to the installation');
  const factory = new WorkerPrograms();
  for (const tf of ['1m', '3m', '5m', '15m', '30m']) {
    const j = {
      ...job(id),
      tf,
      inputs: { webhookInput: true },
      bars: bars.map((b, i) => ({ ...b, time: at - (1000 - i) * parseInt(tf) * 60000 })),
    };
    const program = factory.get(j);
    assert.ok(program instanceof Indicator);
    const raw = new Indicator(j.source);
    assert.equal(quarterProgram(j, raw), raw);
    const view = quarterProgram(j, program);
    assert.ok(view instanceof Indicator && view !== program);
    const original = program.prepare().ltfSlices!;
    const fast = view.prepare().ltfSlices!;
    assert.notEqual(original, fast);
    assert.deepEqual(Object.keys(original), Object.keys(fast));
    assert.notEqual(Reflect.get(fast, 'p815'), Reflect.get(original, 'p815'));
    const override = { ...j, inputs: { webhookInput: true, htfLenInput: 8 } };
    const parameterized = factory.get(override);
    assert.ok(parameterized instanceof Indicator);
    const slow = quarterProgram(override, parameterized);
    assert.ok(slow instanceof Indicator);
    assert.equal(
      Reflect.get(slow.prepare().ltfSlices!, 'p815'),
      Reflect.get(parameterized.prepare().ltfSlices!, 'p815'),
    );
    const defaults = { ...j, inputs: undefined };
    const main = factory.get(defaults);
    assert.ok(main instanceof Indicator);
    const optimized = quarterProgram(defaults, main);
    assert.ok(optimized instanceof Indicator);
    const original4h = main.prepare().ltfSlices!;
    const compact4h = optimized.prepare().ltfSlices!;
    assert.notEqual(Reflect.get(original4h, 'p815'), Reflect.get(compact4h, 'p815'));
    for (const key of ['p815', 'p819', 'p823']) {
      const data = toKlines(bars, 60);
      const run = async (table: typeof fast) => {
        const p = new PineTS(data, 'ETHUSD', '1', data.length);
        p.markAsSecondary();
        const body = Reflect.get(table, key);
        assert.equal(typeof body, 'function');
        return (await p.runPretranspiled(body)).params[key];
      };
      const a = await run(key === 'p815' ? original4h : original);
      assert.ok(a.length >= data.length);
      assert.deepEqual(await run(key === 'p815' ? compact4h : fast), a);
      if (key === 'p815') assert.deepEqual(await run(fast), await run(original));
    }
  }
});

test('isolated ICT job reuses only the pinned formatter and preserves both New York DST boundaries', async () => {
  const j = job('ict-structure-engine');
  const Native = Intl.DateTimeFormat;
  const settings: Intl.DateTimeFormatOptions = {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    weekday: 'short',
    hour12: false,
  };
  const expected = new Native('en-US', settings);
  for (const webhookInput of [true, false])
    await ictWorkerClock({ ...j, inputs: { webhookInput } }, async () => {
      assert.notEqual(Intl.DateTimeFormat, Native);
    });
  assert.equal(Intl.DateTimeFormat, Native);
  await ictWorkerClock(j, async () => {
    const a = new Intl.DateTimeFormat('en-US', settings);
    assert.equal(a, new Intl.DateTimeFormat('en-US', { ...settings }));
    for (const iso of [
      '2026-03-08T06:59:59Z',
      '2026-03-08T07:00:00Z',
      '2026-11-01T05:59:59Z',
      '2026-11-01T06:00:00Z',
      '2026-11-02T05:00:00Z',
    ]) {
      const dt = Date.parse(iso);
      assert.deepEqual(a.formatToParts(dt), expected.formatToParts(dt));
    }
    assert.notEqual(new Intl.DateTimeFormat('en-US', { ...settings, timeZone: 'Asia/Kolkata' }), a);
    assert.notEqual(new Intl.DateTimeFormat('en-US', { ...settings, era: 'short' }), a);
    assert.notEqual(new Intl.DateTimeFormat('en-GB', settings), a);
    assert.throws(() => new Intl.DateTimeFormat('en-US', { ...settings, timeZone: 'invalid' }), RangeError);
  });
  assert.equal(Intl.DateTimeFormat, Native);
  await assert.rejects(
    ictWorkerClock(j, async () => {
      throw Error('pine failure');
    }),
    /pine failure/,
  );
  assert.equal(Intl.DateTimeFormat, Native);
  const changes: Partial<WorkerJob>[] = [
    { source: j.source + ' ' },
    { ethQuarterClose: undefined },
    { symbol: 'BTCUSD' },
    { inputs: { zone: 'UTC' } },
    { inputs: { webhookInput: 'true' } },
    { inputs: { webhookInput: true, htfLenInput: 9 } },
    { scannerId: 'other' },
  ];
  for (const change of changes)
    await ictWorkerClock({ ...j, ...change }, async () => {
      assert.equal(Intl.DateTimeFormat, Native);
    });
});

test('aligned non-quarter closes use the same verified slices and reject stale or conflicting windows', () => {
  const j = job(strat);
  j.ethQuarterClose = undefined;
  j.ethLiveClose = at + 60000;
  j.bars = bars.map((b) => ({ ...b, time: b.time + 60000 }));
  const original = new Indicator(j.source);
  const view = quarterProgram(j, original);
  assert.ok(view instanceof Indicator && view !== original);
  assert.notEqual(view.prepare().ltfSlices, original.prepare().ltfSlices);
  for (const change of [
    { bars },
    { bars: j.bars.slice(1) },
    { ethQuarterClose: at },
    { ethLiveClose: at + 60001 },
    { source: j.source + '\n// changed' },
    { ledger: true },
    { tailBars: 2 },
    { tf: '3m' },
  ])
    assert.equal(quarterProgram({ ...j, ...change }, original), original);
});
