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

import { runJob } from './worker.ts';
const synapseFile = 'RjkDXQnZ-Synapse-Trail-Pro-WillyAlgoTrader.pine';
const synapseSource = applyPatches(
  readFileSync(new URL('../../../scripts/pine/' + synapseFile, import.meta.url), 'utf8'),
  synapseFile,
).source;
function synapse(minutes: number): WorkerJob {
  const start = Date.UTC(2026, 10, 1);
  return {
    id: 42,
    scannerId: 'synapse-trail-pro-author-native',
    symbol: 'ETHUSD',
    source: synapseSource,
    tf: minutes + 'm',
    tickSize: 0.05,
    tailBars: 4,
    plotTail: 400,
    bars: bars.map((b, i) => ({
      ...b,
      time: start + i * minutes * 60000,
      high: 1450 + i,
      low: 1360 - i,
      close: 1400 + i,
      volume: i + 1,
    })),
  };
}

test('Synapse serves UTC four-bar OHLCV and never aliases short primary bars', async () => {
  for (const m of [1, 3, 5]) {
    const job = synapse(m);
    const calls: string[] = [];
    const provider = marketProvider(job, async (_, tf) => {
      calls.push(tf);
      return [];
    });
    const result = await provider.getMarketData('DELTA:ETHUSD', String(m * 4));
    assert.equal(result.length, 250);
    for (const [i, k] of result.entries()) {
      const [a, b, c, d] = job.bars.slice(4 * i, 4 * i + 4);
      assert.deepEqual(
        [k.openTime, k.closeTime, k.open, k.high, k.low, k.close, k.volume],
        [
          a.time,
          d.time + m * 60000,
          a.open,
          d.high,
          d.low,
          d.close,
          a.volume + b.volume + c.volume + d.volume,
        ],
      );
    }
    assert.deepEqual(await provider.getMarketData('ETHUSD', String(m * 4), 2), result.slice(-2));
    assert.equal((await provider.getMarketData('ETHUSD', String(m))).length, 1000);
    await provider.getMarketData('ETHUSD', 'D');
    assert.deepEqual(calls, ['1d']);
  }
  for (const m of [15, 30]) {
    const calls: string[] = [];
    await marketProvider(synapse(m), async (_, tf) => {
      calls.push(tf);
      return [];
    }).getMarketData('ETHUSD', String(m * 4));
    assert.deepEqual(calls, [m === 15 ? '1h' : '2h']);
  }
});

test('Synapse rejects a gap instead of emitting a result from the wrong timeframe', async () => {
  const job = synapse(3);
  job.bars.splice(300, 1);
  job.source =
    '//@version=6\nindicator("gap")\nx=request.security(syminfo.tickerid,"12",close[1],barmerge.gaps_off,barmerge.lookahead_on)\nplot(x)';
  const res = await runJob(job);
  assert.equal(res.ok, false);
  assert.match(res.error ?? '', /Invalid Synapse primary history/);
  assert.deepEqual(res.alerts, []);
});

test('PineTS reads only the prior completed Synapse interval, including the EMA', async () => {
  for (const m of [1, 3, 5]) {
    const job = synapse(m);
    const begin = synapseSource.indexOf('[htfClose, htfEma] = request.security');
    const end = synapseSource.indexOf('barmerge.lookahead_on)', begin);
    assert.ok(begin > 0 && end > begin);
    job.source = [
      '//@version=6',
      'indicator("Synapse context")',
      'htfRes = timeframe.from_seconds(int(timeframe.in_seconds() * 4))',
      synapseSource.slice(begin, end + 'barmerge.lookahead_on)'.length),
      'plot(htfClose,"confirmed")',
      'plot(htfEma,"average")',
    ].join('\n');
    job.plotTail = 8;
    job.bars.at(-1)!.close = 1500;
    const res = await runJob(job);
    assert.ok(res.ok, res.error);
    assert.deepEqual(
      res.plots[0].data.map((d) => d.value),
      [2391, 2391, 2391, 2391, 2395, 2395, 2395, 2395],
    );
    // The 50 sample SMA seeds the EMA. A linear ramp of 4 per interval
    // lags its last value by (50 - 1) / 2 * 4 = 98.
    assert.deepEqual(
      res.plots[1].data.map((d) => d.value),
      [2293, 2293, 2293, 2293, 2297, 2297, 2297, 2297],
    );
  }
});
