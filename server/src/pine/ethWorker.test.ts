import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { Indicator } from 'pinets';
import { marketProvider, WorkerPrograms } from './ethWorker.ts';
import { DeltaPineProvider } from './provider.ts';
import { applyPatches } from './patches.ts';
import type { WorkerJob } from './worker.ts';

const scannerId = 'strat-trap-vwap-engine-author-native';
const file = 'ngb1s23R-STRAT-Trap-VWAP-Engine-WillyAlgoTrader.pine';
const raw = readFileSync(new URL('../../../scripts/pine/' + file, import.meta.url), 'utf8');
const bars = Array.from({ length: 1000 }, (_, i) => ({
  time: 1797290400000 + i * 60000,
  open: 1400,
  high: 1402,
  low: 1399,
  close: 1401,
  volume: 100,
}));
test('program cache isolates inputs and edited sources and is bounded', () => {
  const programs = new WorkerPrograms();
  const job = {
    scannerId,
    symbol: 'ETHUSD',
    source: '//@version=5\nindicator("test")\nx=input.int(4,"X",minval=1)\nplot(x)',
    inputs: { x: 3 },
  };
  const compiled = programs.get(job);
  assert.ok(compiled instanceof Indicator);
  assert.equal(programs.get(job), compiled);
  assert.notEqual(programs.get({ ...job, inputs: { x: 4 } }), compiled);
  assert.notEqual(programs.get({ ...job, source: job.source + '\n' }), compiled);
  assert.throws(() => programs.get({ ...job, inputs: { x: 0 } }), /overrides rejected/);
  for (let i = 5; i < 13; i++) programs.get({ ...job, inputs: { x: i } });
  assert.notEqual(programs.get(job), compiled);
});
test('STRAT requests exactly the original windows, with bounded concurrency and no future bars', async () => {
  const source = applyPatches(raw, file).source;
  const job: WorkerJob = {
    id: 1,
    source,
    scannerId,
    tf: '1m',
    symbol: 'ETHUSD',
    tickSize: 0.05,
    bars,
    tailBars: 3,
    plotTail: 0,
  };
  const get = (tf: string) => (tf === 'M' || tf === '3M' ? '1d' : tf);
  const calls: string[] = [];
  let running = 0,
    peak = 0;
  const load = async (symbol: string, tf: string, n: number, end: number) => {
    calls.push(JSON.stringify([symbol, tf, n, end]));
    peak = Math.max(peak, ++running);
    await new Promise<void>((r) => setImmediate(r));
    running--;
    return [...bars.slice(-8), { ...bars[0], time: end + 1 }];
  };
  const frames = ['15', '30', '60', '240', 'D', 'W', 'M', '3M'];
  const ref = new DeltaPineProvider({ ...job, fetchOther: load });
  const expected = [];
  for (const f of frames) expected.push(await ref.getMarketData(job.symbol, f, 5));
  const ranges = [...new Set(calls)].sort();
  calls.length = 0;
  peak = 0;
  const actual = marketProvider(job, load);
  assert.equal(running, 2);
  for (const [i, f] of frames.entries())
    assert.deepEqual(await actual.getMarketData(job.symbol, f, 5), expected[i], get(f));
  assert.equal(peak, 2);
  assert.deepEqual(calls.sort(), ranges);
  calls.length = 0;
  marketProvider({ ...job, source: source + '\n// edit' }, load);
  assert.equal(calls.length, 0);
});
