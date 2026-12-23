import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyPatches } from './patches.ts';
import { eligible, preparePrefix } from './ethPrefix.ts';
import { tryPrefix } from './ethPrefixClient.ts';
import { PrefixQueue, serve } from './ethPrefixService.ts';
import { runJob, type WorkerJob } from './worker.ts';
import { PINE_DIR } from '../config.ts';

const file = 'E31jKiTS-Structure-Anchored-VWAP-WillyAlgoTrader-v2.0.pine';
const source = applyPatches(readFileSync(join(PINE_DIR, file), 'utf8'), file).source;
const close = 1797354000000;
function make(end = close): WorkerJob {
  const bars = Array.from({ length: 1000 }, (_, i) => {
    const time = end - (1000 - i) * 60000;
    const open = 1500 + 20 * Math.sin(time / 6e5);
    return {
      time,
      open,
      high: open + 5,
      low: open - 4,
      close: open + Math.cos(time / 3e5),
      volume: 1 + Math.abs((time / 6e4) % 17),
    };
  });
  return {
    id: end,
    scannerId: 'structure-anchored-vwap-upstream-2-0',
    source,
    symbol: 'ETHUSD',
    tf: '1m',
    tickSize: 0.05,
    tailBars: 4,
    plotTail: 400,
    bars,
  };
}

test('only current continuous closed ETH jobs with reviewed source can be prepared', () => {
  const job = make();
  assert.ok(eligible(job, close));
  for (const change of [
    { ledger: true },
    { footprints: [] },
    { tailBars: 'all' as const },
    { source: source + ' ' },
    { symbol: 'BTCUSD' },
    { tf: '3m' },
    { scannerId: 'other' },
  ])
    assert.ok(!eligible({ ...job, ...change }, close));
  assert.ok(!eligible(job, close - 1));
  assert.ok(!eligible(job, close + 25000));
  job.bars[20].time += 60000;
  assert.ok(!eligible(job, close));
});

test('changes to earlier bars, parameters and frame discard the prepared run', async () => {
  const live = make();
  const revised = structuredClone(live.bars);
  revised[9].volume++;
  for (const change of [
    { bars: revised },
    { inputs: { period: 7 } },
    { tf: '3m' },
    { timezone: 'Asia/Kolkata' },
    { tickSize: 0.01 },
  ]) {
    const resume = await preparePrefix(make(close - 60000), runJob);
    assert.ok(resume);
    assert.equal(await resume({ ...live, ...change }), null);
    assert.equal(await resume(live), null);
  }
});

test('private transport computes the actual final candle once and matches the entire worker result', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: close });
  const dir = mkdtempSync(join(tmpdir(), 'pre-'));
  const path = join(dir, 'worker.sock');
  const queue = new PrefixQueue();
  const server = serve(queue);
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  server.listen(path);
  await once(server, 'listening');
  const live = make();
  Object.assign(live.bars.at(-1)!, { high: 1620, close: 1615, volume: 9000 });
  const early = make(close - 60000);
  assert.equal(await queue.receive(early, close - 60000), null);
  await queue.prepare(close - 60000 + 19000);
  const fast = await tryPrefix(live, path);
  assert.ok(fast?.ok);
  const normal = await runJob(live);
  assert.deepStrictEqual({ ...fast, ms: 0 }, { ...normal, ms: 0 });
  assert.equal(await tryPrefix(live, path), null);
  await queue.prepare(close + 22000);
  t.mock.timers.tick(60000);
  const changed = make(close + 60000);
  assert.equal(await tryPrefix(changed, path), null);
});

test('an absent or unresponsive helper cannot hold a worker', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: close });
  const dir = mkdtempSync(join(tmpdir(), 'pre-'));
  const path = join(dir, 'worker.sock');
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    t.after(() => socket.destroy());
    socket.resume();
  });
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(await tryPrefix(make(), path), null);
  server.listen(path);
  await once(server, 'listening');
  const start = performance.now();
  assert.equal(await tryPrefix(make(), path), null);
  assert.ok(performance.now() - start < 1500);
});

import { snapshot, reconciled } from './ethRefresh.ts';
test('15m and 30m use reconciled historical prices only, with exact parity and late correction fallback', async () => {
  for (const tf of ['15m', '30m'] as const) {
    const step = parseInt(tf) * 60000;
    const due = Math.floor(close / 1800000) * 1800000;
    const job = { ...make(), tf };
    job.bars = job.bars.map((bar, i) => ({ ...bar, time: due - (1001 - i) * step }));
    const meta = {
      tf,
      symbol: 'ETHUSD',
      loaded: true,
      recovering: false,
      dormant: false,
      lastClosedBarTime: due - 2 * step,
    };
    const revised = structuredClone(job.bars);
    revised[999].volume += 1504;
    revised[999].close += 0.1;
    const last = { ...revised[999], time: due - step, high: 2000, close: 1900 };
    const rows = [...revised, last];
    const at = due - 160000;
    const view = snapshot(tf, at, { meta, bars: rows });
    assert.ok(view);
    assert.deepEqual(view.bars, revised);
    assert.equal(snapshot(tf, at, { meta, bars: rows.slice(1) }), null);
    assert.equal(snapshot(tf, at, { meta: { ...meta, recovering: true }, bars: rows }), null);
    assert.equal(snapshot(tf, at, { meta: { ...meta, symbol: 'BTCUSD' }, bars: rows }), null);
    assert.equal(snapshot(tf, due - 1000, { meta, bars: rows }), null);
    assert.equal(
      reconciled(job, due, due - 110000, () => ({ ...view, due: due - step })),
      job,
    );
    assert.equal(
      reconciled(job, due, due - 110000, () => {
        throw Error('absent');
      }),
      job,
    );
    const updated = reconciled(job, due, due - 110000, () => view);
    assert.ok(eligible(updated, due - step));
    const live = { ...job, id: 4, bars: [...revised.slice(1), last] };
    const cold = await runJob(live);
    assert.ok(cold.ok);
    const warm = await (await preparePrefix(updated, runJob))?.(live);
    assert.ok(warm?.ok);
    assert.deepEqual({ ...warm, ms: 0 }, { ...cold, ms: 0 });
    const late = structuredClone(live);
    late.bars[998].volume++;
    assert.equal(await (await preparePrefix(updated, runJob))?.(late), null);
    assert.equal(await (await preparePrefix(job, runJob))?.(live), null);
  }
});

import { seedPrefix, seedable } from './ethPrefixClient.ts';
import { coldJobs } from '../execution/prefixWarmup.ts';

test('cold helper accepts only closed multi-minute templates and still needs a real exact close', async (t) => {
  const due = Math.floor(close / 1800000) * 1800000;
  const now = due - 100000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const dir = mkdtempSync(join(tmpdir(), 'cold-'));
  const path = join(dir, 'worker.sock');
  const queue = new PrefixQueue(),
    server = serve(queue);
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  server.listen(path);
  await once(server, 'listening');
  const actual: WorkerJob[] = [];
  for (const tf of ['3m', '5m', '15m', '30m'] as const) {
    const step = parseInt(tf) * 60000;
    const job = { ...make(), tf };
    job.bars = job.bars.map((b, i) => ({ ...b, time: due - (1001 - i) * step }));
    const meta = {
      tf,
      symbol: 'ETHUSD',
      loaded: true,
      dormant: false,
      recovering: false,
      lastClosedBarTime: due - 2 * step,
    };
    const cfg = {
      runtimeProfile: 'eth-scalping',
      execution: { mode: 'paper', allowProduction: false },
      historyBars: 1000,
      symbols: ['ETHUSD'],
    };
    let active = true;
    const app = {
      config: { get: () => cfg },
      candles: { tracked: () => [meta], get: () => job.bars },
      scanners: {
        cachedMarketInfo: () => ({ tickSize: 0.05 }),
        runsOn: () => true,
        isActive: () => active,
        scannerConfig: () => ({}),
      },
      registry: { all: () => [{ id: job.scannerId, patched: job.source }] },
    } as unknown as Parameters<typeof coldJobs>[0];
    cfg.execution.allowProduction = true;
    assert.equal(coldJobs(app, tf, now), null);
    cfg.execution.allowProduction = false;
    meta.recovering = true;
    assert.equal(coldJobs(app, tf, now), null);
    meta.recovering = false;
    active = false;
    assert.deepEqual(coldJobs(app, tf, now), []);
    active = true;
    const original = job.bars;
    job.bars = original.slice(2);
    assert.equal(coldJobs(app, tf, now), null);
    job.bars = original.filter((_, i) => i !== 20);
    assert.deepEqual(coldJobs(app, tf, now), []);
    job.bars = tf === '3m' || tf === '5m' ? original.slice(1) : original;
    const jobs = coldJobs(app, tf, now);
    assert.equal(jobs?.length, 1);
    const seed = jobs![0];
    assert.equal(seed.tailBars, 3);
    assert.equal(seed.bars.length, job.bars.length);
    assert.equal(eligible({ ...seed, bars: original.slice(1) }, due - step), false);
    assert.equal(eligible(seed, now), false);
    assert.equal(seedable(seed, due), false);
    assert.equal(seedable(seed, due - step - 1), false);
    assert.equal(seedable({ ...seed, source: seed.source + ' ' }, now), false);
    assert.equal(await seedPrefix(seed, path), true);
    await queue.prepare(now);
    assert.equal(await seedPrefix({ ...seed, tickSize: 5 }, path), true);
    actual.push({
      ...seed,
      id: 7,
      bars: [...original.slice(1), { ...original[999], time: due - step, volume: 5000 }],
    });
  }
  t.mock.timers.tick(100000);
  for (const job of actual) {
    const result = await tryPrefix(job, path);
    assert.ok(result?.ok);
    const full = await runJob(job);
    assert.deepStrictEqual({ ...result, ms: 0 }, { ...full, ms: 0 });
    assert.equal(await tryPrefix(job, path), null);
  }
});

import { jobSocket, secondarySocket, socketPath } from './ethPrefixClient.ts';
import { ScannerRegistry } from '../scanners/registry.ts';
import { installEthPaperSources } from '../scanners/ethPaperSources.ts';

test('ETH preparation partitions reviewed studies across two bounded heaps and matches the cold result', async () => {
  const reg = new ScannerRegistry();
  installEthPaperSources(reg.all());
  const sets = new Map<string, Set<string>>();
  for (const scanner of reg.all()) {
    if (scanner.status !== 'ok') continue;
    const job = { ...make(), scannerId: scanner.id, source: scanner.patched };
    if (!eligible(job, close)) continue;
    assert.equal(eligible({ ...job, source: job.source + ' ' }, close), false);
    const lane = jobSocket(job),
      ids = sets.get(lane) ?? new Set<string>();
    ids.add(job.scannerId);
    sets.set(lane, ids);
    assert.equal(jobSocket({ ...job, tf: '30m' }), lane);
  }
  assert.equal(sets.size, 2);
  assert.ok(sets.get(socketPath)!.size <= 13 && sets.get(secondarySocket)!.size <= 13);
  for (const id of ['adaptive-volatility-trend', 'market-memory-average-zeiierman', 'trendcylinder-expo']) {
    const scanner = reg.get(id)!;
    const j = { ...make(), scannerId: id, source: scanner.patched };
    assert.ok(eligible(j, close));
    const resume = await preparePrefix({ ...j, bars: make(close - 60000).bars }, runJob);
    assert.ok(resume);
    const fast = await resume(j),
      full = await runJob(j);
    assert.ok(fast?.ok && full.ok);
    assert.deepEqual({ ...fast, ms: 0 }, { ...full, ms: 0 });
  }
});

test('Gartley sees the real last close when evaluating the previous bar', async (t) => {
  const reg = new ScannerRegistry();
  installEthPaperSources(reg.all());
  const scannerId = 'harmonic-gartley-engine';
  const source = reg.get(scannerId)?.patched;
  if (!source) return t.skip('Private script unavailable');
  t.mock.timers.enable({ apis: ['Date'], now: close - 5000 });
  const j = { ...make(), scannerId, source, tailBars: 3 };
  const prior = { ...j, bars: make(close - 60000).bars };
  const resume = await preparePrefix(prior, runJob),
    revised = await preparePrefix(prior, runJob);
  assert.ok(resume && revised);
  t.mock.timers.tick(5000);
  const fast = await resume(j),
    full = await runJob(j);
  assert.ok(fast?.ok && full.ok);
  assert.deepEqual({ ...fast, ms: 0 }, { ...full, ms: 0 });
  const bars = structuredClone(j.bars);
  bars.at(-2)!.close++;
  assert.equal(await revised({ ...j, bars }), null);
});
