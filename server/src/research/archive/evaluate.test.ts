import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../../config.ts';
import type { LoadedScanner } from '../../scanners/registry.ts';
import type { WorkerJob, WorkerResult } from '../../pine/worker.ts';
import { evaluateArchive } from './evaluate.ts';
const now = Math.floor(Date.now() / 900000) * 900000;
const scanner = {
  id: 'owned-archive',
  name: 'Owned archive',
  patched: 'indicator("owned")',
  status: 'ok',
} as LoadedScanner;
const market = { contractValue: 1, tickSize: 0.01, minSize: 1 };
const periods = [
  { from: now - 20 * 900000, to: now - 10 * 900000 },
  { from: now - 10 * 900000, to: now },
];
const store = {
  read: (_s: string, _tf: string, from: number, to: number) =>
    Array.from({ length: (to - from) / 300000 }, (_, i) => ({
      time: from + i * 300000,
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volume: 1,
    })),
};
const result = (job: Omit<WorkerJob, 'id'>) =>
  Promise.resolve({
    id: 1,
    ok: true,
    alerts: [],
    shapes: [],
    labels: [],
    plots: [],
    ms: 1,
    bars: job.bars.length,
    warnings: 0,
    lastBarTime: job.bars.at(-1)!.time,
  } as WorkerResult);
test('older-period evaluation is version-bound, disjoint, strictly closed and never promotion evidence', async () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.historyBars = 2;
  const before = JSON.stringify(cfg);
  const cutoffs: number[] = [];
  const out = await evaluateArchive(
    store,
    scanner,
    cfg,
    'BTCUSD',
    '15m',
    market,
    periods,
    async (job) => {
      cutoffs.push(job.bars.at(-1)!.time);
      return result(job);
    },
    now,
  );
  assert.deepEqual(
    cutoffs,
    periods.map((p) => p.to - 900000),
  );
  assert.equal(out.promotionEvidence, false);
  assert.notEqual(out.results[0].provenance.key, out.results[1].provenance.key);
  assert.equal(out.results[0].provenance.terms.policy.cfg.scalperOffer, undefined);
  assert.equal(JSON.stringify(cfg), before);
  const revised = {
    read: (...args: Parameters<typeof store.read>) => store.read(...args).map((b) => ({ ...b, high: 102 })),
  };
  const rerun = await evaluateArchive(revised, scanner, cfg, 'BTCUSD', '15m', market, periods, result, now);
  assert.notEqual(out.results[0].provenance.key, rerun.results[0].provenance.key);
});
test('incomplete history, overlapping windows and future windows fail closed before a script runs', async () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.historyBars = 2;
  let runs = 0;
  const run = async (job: Omit<WorkerJob, 'id'>) => {
    runs++;
    return result(job);
  };
  await assert.rejects(
    () => evaluateArchive({ read: () => [] }, scanner, cfg, 'BTCUSD', '15m', market, periods, run, now),
    /coverage/,
  );
  await assert.rejects(
    () => evaluateArchive(store, scanner, cfg, 'BTCUSD', '15m', market, [periods[0], periods[0]], run, now),
    /non-overlapping/,
  );
  await assert.rejects(
    () =>
      evaluateArchive(
        store,
        scanner,
        cfg,
        'BTCUSD',
        '15m',
        market,
        [periods[0], { from: now, to: now + 900000 }],
        run,
        now,
      ),
    /closed/,
  );
  assert.equal(runs, 0);
  await assert.rejects(
    () =>
      evaluateArchive(
        store,
        { ...scanner, patched: 'request.security("BTCUSD", "60", close)' },
        cfg,
        'BTCUSD',
        '15m',
        market,
        periods,
        run,
        now,
      ),
    /companion inputs/,
  );
  await assert.rejects(
    () =>
      evaluateArchive(
        store,
        { ...scanner, patched: 'import author/Library/1 as lib' },
        cfg,
        'BTCUSD',
        '15m',
        market,
        periods,
        run,
        now,
      ),
    /companion inputs/,
  );
  assert.equal(runs, 0);
});
