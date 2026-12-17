import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startEthRetreat } from './ethRetreat.ts';

test('ETH observer uses only new Paper receipts, skips regressing depth and stops on profile loss or teardown', (t) => {
  const now = 1800000000000;
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now });
  const settings = {
    runtimeProfile: 'eth-scalping',
    execution: { mode: 'paper', allowProduction: true },
    symbols: ['ETHUSD'],
  };
  const fill = {
    symbol: 'ETHUSD',
    status: 'open',
    policy: { paper: { ethScannerPaper: {} } },
    entryAt: now,
    id: 1,
    bt: false,
  };
  const enroll: number[] = [],
    times: number[] = [],
    samples: number[] = [],
    pending: number[] = [];
  let depth = { seq: 123, exchangeAt: now };
  const paper = Object.assign(new EventEmitter(), {
    book: 0,
    advisoryObservation: () => ({}),
    position: () => fill,
  });
  const app = {
    ethScalpingOnly: true,
    config: { get: () => settings },
    paper,
    depthRecorder: { bookAt: () => depth },
    tradeMonitor: {
      intrabarFlow: { snapshot: () => ({}) },
      monitor: {
        due: () => [],
        enrollIntrabar: (input: any) => enroll.push(input.position.id),
        observeIntrabar: (_i: any, _f: any, d: any, at: number) => {
          samples.push(d?.seq ?? -1);
          times.push(at);
        },
        resolve: (_at: number, scoped: boolean) => {
          assert.equal(scoped, true);
          pending.push(1);
        },
      },
    },
  } as any;
  assert.equal(startEthRetreat(app), undefined);
  settings.execution.allowProduction = false;
  const stop = startEthRetreat(app)!;
  const open = (position: unknown) => paper.emit('position', { type: 'opened', position });
  for (const p of [
    { entryAt: now - 5 },
    { symbol: 'BTCUSD' },
    { bt: true },
    { status: 'closed' },
    { executionPlan: {} },
  ])
    open({ ...fill, ...p });
  assert.equal(enroll.length, 0);
  open(fill);
  t.mock.timers.tick(250);
  depth = { ...depth, seq: 122 };
  t.mock.timers.tick(1000);
  assert.deepEqual(enroll, [1]);
  assert.deepEqual(samples, [123, -1]);
  settings.execution.mode = 'production';
  t.mock.timers.tick(1000);
  open(fill);
  assert.equal(times.length, 2);
  assert.equal(enroll.length, 1);
  settings.execution.mode = 'paper';
  fill.status = 'closed';
  t.mock.timers.tick(30000);
  assert.equal(times.length, 2);
  assert.equal(pending.length, 1);
  stop();
  assert.equal(paper.listenerCount('position'), 0);
  t.mock.timers.tick(60000);
  assert.equal(pending.length, 1);
});
