import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  LIFECYCLE_WORKER_HEAP_MB,
  ScriptLifecycle,
  scriptLifecycleRoute,
  willyBoardRoute,
  type ScriptLifecycleDeps,
} from './scriptLifecycle.ts';
import { ApiServer } from './server.ts';
import { ReportLane } from './reportLane.ts';
import { PinePool, processWorker } from '../pine/pool.ts';
import type { WorkerAlert, WorkerJob, WorkerResult } from '../pine/worker.ts';
import type { ScannerConfig } from '../config.ts';
import { WILLY_CONTRACTS, willyNativeProfileId } from '../../../shared/willyContracts.ts';

const root = new URL('../../../', import.meta.url);
const specs = JSON.parse(fs.readFileSync(new URL('scripts/specs.json', root), 'utf8')) as Record<
  string,
  Partial<ScannerConfig>
>;
const TF = 900_000;
/** Aligned 15m bars; the last one is still forming at `clock`. */
const T0 = 1_700_000_100_000 - (1_700_000_100_000 % TF);
const series = (n: number, start = T0) =>
  Array.from({ length: n }, (_, i) => ({
    time: start + i * TF,
    open: 100,
    high: 101,
    low: 99,
    close: 100,
    volume: 10,
  }));
const alert = (bar: number, message: unknown): WorkerAlert => ({
  type: 'alert',
  time: T0 + bar * TF,
  barIndex: bar,
  message: typeof message === 'string' ? message : JSON.stringify(message),
});
const REGISTERED = [
  'liquidity-trail-matrix',
  'liquidity-trail-matrix-atr-maker',
  'liquidity-trail-matrix-author-native',
  'synapse-trail-pro',
  'synapse-trail-pro-author-native',
  'adaptive-volatility-trend',
  'smart-money-engine',
  'half-trend',
  'meridian-flow',
  'pulse-trend-radar',
  'manual-wedge-setup',
  'bitcoin-almanac',
];
function harness(alerts: WorkerAlert[], over: Partial<ScriptLifecycleDeps> = {}) {
  const state = {
    clock: T0 + 300 * TF + 60_000,
    bars: series(301),
    jobs: [] as Array<Omit<WorkerJob, 'id'>>,
    candleReads: 0,
    result: { ok: true } as Partial<WorkerResult>,
  };
  const service = new ScriptLifecycle({
    scanner: (id) =>
      REGISTERED.includes(id) ? { patched: `// ${id}`, status: 'ok', reason: null } : undefined,
    config: () => ({ historyBars: 1000, scanners: specs }),
    tickSize: async (symbol) => (symbol === 'ETHUSD' ? 0.05 : undefined),
    candles: async () => {
      state.candleReads++;
      return state.bars;
    },
    run: async (job) => {
      state.jobs.push(job);
      await new Promise((r) => setImmediate(r));
      return {
        id: 1,
        ok: true,
        ms: 1,
        bars: job.bars.length,
        lastBarTime: job.bars.at(-1)!.time,
        warnings: 0,
        alerts,
        shapes: [],
        labels: [],
        plots: [],
        ...state.result,
      };
    },
    now: () => state.clock,
    boardPauseMs: 0,
    ...over,
  });
  return { state, service };
}
const status = (e: unknown) => (e as { status?: number }).status;

test('the six reviewed scripts map to their author profiles; other roles have none', () => {
  assert.equal(willyNativeProfileId('liquidity-trail-matrix'), 'liquidity-trail-matrix-author-native');
  assert.equal(
    willyNativeProfileId('liquidity-trail-matrix-atr-maker'),
    'liquidity-trail-matrix-author-native',
  );
  assert.equal(
    willyNativeProfileId('liquidity-trail-matrix-author-native'),
    'liquidity-trail-matrix-author-native',
  );
  assert.equal(willyNativeProfileId('structure-anchored-vwap'), 'structure-anchored-vwap-upstream-2-0');
  assert.equal(
    willyNativeProfileId('structure-anchored-vwap-pivots'),
    'structure-anchored-vwap-upstream-2-0',
  );
  for (const id of [
    'synapse-trail-pro',
    'reactive-trail-system',
    'reaction-level-matrix',
    'strat-trap-vwap-engine',
  ])
    assert.equal(willyNativeProfileId(id), `${id}-author-native`);
  for (const id of ['adaptive-volatility-trend', 'smart-money-engine', 'half-trend', undefined, ''])
    assert.equal(willyNativeProfileId(id), null);
  for (const id of new Set(['liquidity-trail-matrix', 'structure-anchored-vwap'].map(willyNativeProfileId))) {
    assert.equal(specs[id!].reader, 3);
    assert.equal(specs[id!].enabled, false);
  }
});

test('a script that is not a replayable Willy publication is reported unsupported and runs nothing', async () => {
  for (const [id, reason] of [
    ['half-trend', /not a WillyAlgoTrader script/],
    ['manual-wedge-setup', /"Manual \/ restricted" script reports no trade signals/],
    ['bitcoin-almanac', /"Context" script reports no trade signals/],
  ] as const) {
    const { service, state } = harness([]);
    const body = await service.read(id, 'ETHUSD', '5m');
    assert.match(body.reason!, reason);
    assert.deepEqual(
      { ...body, reason: null },
      {
        scannerId: id,
        sourceScannerId: null,
        symbol: 'ETHUSD',
        tf: '5m',
        status: 'unsupported',
        reason: null,
        from: null,
        through: null,
        bars: 0,
        trades: [],
      },
    );
    assert.equal(state.jobs.length + state.candleReads, 0);
  }
  // A Willy trading script whose only registered scanner cannot run has nothing to replay.
  const broken = harness([], {
    scanner: (id) =>
      id === 'pulse-trend-radar' ? { patched: '// x', status: 'error', reason: 'compile' } : undefined,
  });
  const none = await broken.service.read('pulse-trend-radar', 'ETHUSD', '5m');
  assert.equal(none.status, 'unsupported');
  assert.match(none.reason!, /No registered scanner/);
  assert.equal(broken.state.jobs.length, 0);
  const missing = harness([], {
    scanner: (id) => (id === 'synapse-trail-pro' ? { patched: '', status: 'ok' } : undefined),
  });
  const body = await missing.service.read('synapse-trail-pro', 'ETHUSD', '15m');
  assert.equal(body.status, 'unsupported');
  assert.equal(body.sourceScannerId, null);
  assert.match(body.reason!, /not installed/);
  const plain = harness([], {
    config: () => ({ scanners: { 'synapse-trail-pro-author-native': { reader: 1 } } }),
  });
  assert.equal((await plain.service.read('synapse-trail-pro', 'ETHUSD', '15m')).status, 'unsupported');
  assert.equal(plain.state.jobs.length, 0);
});

test('invalid symbol, timeframe or scanner is a 400 before any work', async () => {
  const { service, state } = harness([]);
  for (const [scanner, symbol, tf, message] of [
    ['liquidity-trail-matrix', '', '15m', /symbol/],
    ['liquidity-trail-matrix', 'eth usd', '15m', /symbol/],
    ['liquidity-trail-matrix', 'ETHUSD', '', /timeframe/],
    ['liquidity-trail-matrix', 'ETHUSD', '7m', /timeframe/],
    ['liquidity-trail-matrix', 'ETHUSD', 'constructor', /timeframe/],
    ['', 'ETHUSD', '15m', /scanner/],
    ['no-such-script', 'ETHUSD', '15m', /scanner/],
    ['plan:author-ltm:v1:abc', 'ETHUSD', '15m', /scanner/],
  ] as const)
    await assert.rejects(
      service.read(scanner, symbol, tf),
      (e: Error) => status(e) === 400 && message.test(e.message),
    );
  assert.equal(state.jobs.length + state.candleReads, 0);
  await assert.rejects(
    service.read('liquidity-trail-matrix', 'NOPEUSD', '15m'),
    (e: Error) => status(e) === 400 && /Unknown symbol/.test(e.message),
  );
  assert.equal(state.jobs.length, 0);
});

test('Liquidity Trail Matrix text alerts become script-reported trades through the real reader', async () => {
  const { service, state } = harness([
    alert(5, '🎯 TP1 HIT | ETHUSD | TP1: 90'),
    alert(10, '🟢 LONG | ETHUSD | Price: 100 | SL: 99 | TP1: 101 | TP2: 102 | TP3: 103'),
    alert(12, '🛡️ BREAK-EVEN | ETHUSD | SL moved to 100'),
    alert(12, '🎯 TP1 HIT | ETHUSD | TP1: 101'),
    alert(14, '🛡️ BE STOP-OUT | ETHUSD | Long | Entry: 100 | SL: 100'),
    alert(15, '▲ BULL FLIP | ETHUSD | TF: 15 | Price: 100'),
    alert(20, '🔴 SHORT | ETHUSD | Price: 98 | SL: 99 | TP1: 97 | TP2: 96 | TP3: 95'),
    alert(30, '🔄 REVERSAL | ETHUSD | Short → Long | Prev entry: 98 | Closed +0.4R'),
    alert(30, '🟢 LONG | ETHUSD | Price: 97.5 | SL: 96.5 | TP1: 98.5 | TP2: 99.5 | TP3: 100.5'),
    alert(31, '🎯 TP1 HIT | ETHUSD | TP1: 98.5'),
    alert(32, '🎯🎯 TP2 HIT | ETHUSD | TP2: 99.5'),
    alert(33, '🏆 TP3 HIT | ETHUSD | TP3: 100.5'),
    alert(40, '🔴 SHORT | ETHUSD | Price: 90 | SL: 91 | TP1: 89 | TP2: 88 | TP3: 87'),
  ]);
  const body = await service.read('liquidity-trail-matrix-atr-maker', 'ETHUSD', '15m');
  assert.equal(body.scannerId, 'liquidity-trail-matrix-atr-maker');
  assert.equal(body.sourceScannerId, 'liquidity-trail-matrix-author-native');
  assert.equal(body.status, 'ok');
  assert.equal(body.reason, null);
  assert.equal(body.reader, 'author');
  assert.deepEqual([body.from, body.through, body.bars], [T0, T0 + 299 * TF, 300]);
  const at = (bar: number) => T0 + bar * TF;
  // The reader's own entry and exit events, in time order; the fold above is built from the same events.
  const signals = body.signals!;
  assert.ok(signals.every((x, i) => i === 0 || x.time >= signals[i - 1].time));
  assert.deepEqual(
    signals.filter((x) => x.kind === 'entry').map((x) => [x.side, x.time, x.price, x.stop, x.targets]),
    [
      ['long', at(10), 100, 99, [101, 102, 103]],
      ['short', at(20), 98, 99, [97, 96, 95]],
      ['long', at(30), 97.5, 96.5, [98.5, 99.5, 100.5]],
      ['short', at(40), 90, 91, [89, 88, 87]],
    ],
  );
  assert.ok(signals.some((x) => x.kind === 'exit' && x.exitType === 'tp3' && x.time === at(33)));
  for (const x of signals)
    assert.deepEqual(Object.keys(x).sort(), [
      'exitType',
      'kind',
      'label',
      'price',
      'score',
      'side',
      'stop',
      'targets',
      'time',
    ]);
  assert.deepEqual(
    body.trades.map((t) => [t.id, t.entryPrice, t.stop, t.targets, t.exit?.type ?? null]),
    [
      [`${at(10)}:long`, 100, 99, [101, 102, 103], 'be'],
      [`${at(20)}:short`, 98, 99, [97, 96, 95], 'flip'],
      [`${at(30)}:long`, 97.5, 96.5, [98.5, 99.5, 100.5], 'tp3'],
      [`${at(40)}:short`, 90, 91, [89, 88, 87], null],
    ],
  );
  assert.deepEqual(
    body.trades[0].events.map((e) => [e.type, e.time, e.price]).sort(),
    [
      ['be', at(14), 100],
      ['stop_update', at(12), 100],
      ['tp1', at(12), 101],
    ].sort(),
  );
  assert.deepEqual(body.trades[1].exit, { type: 'flip', time: at(30), price: null });
  assert.deepEqual(body.trades[2].exit, { type: 'tp3', time: at(33), price: 100.5 });
  // The disabled research profile's own source, inputs and closed bars were run, with nothing else.
  assert.equal(state.jobs.length, 1);
  const job = state.jobs[0];
  assert.equal(job.scannerId, 'liquidity-trail-matrix-author-native');
  assert.equal(job.source, '// liquidity-trail-matrix-author-native');
  assert.deepEqual(job.inputs, specs['liquidity-trail-matrix-author-native'].inputs);
  assert.equal(job.tailBars, 'all');
  assert.equal(job.plotTail, 1, 'plots are not read; 0 would return every full series');
  assert.equal(job.tickSize, 0.05);
  assert.equal(job.ledger, undefined);
});

test('a Synapse JSON batch is read as a flip, an entry and its managed exit', async () => {
  const buy = { action: 'buy', direction: 1, entry: 100, price: 100, sl: 99, tp1: 101, tp2: 102, tp3: 103 };
  const packet = (events: unknown[]) => ({ schema: 'stp.events.v1', events });
  const { service } = harness([
    alert(
      20,
      packet([
        { action: 'flip_close', direction: -1, price: 100 },
        { ...buy, score: 72 },
      ]),
    ),
    alert(
      21,
      packet([
        { action: 'tp1_hit', direction: 1, price: 101 },
        { action: 'be_moved', direction: 1, new_sl: 100 },
      ]),
    ),
    alert(22, packet([{ action: 'be_stop', direction: 1, price: 100 }])),
    alert(23, { schema: 'stp.events.v999', events: [buy] }),
  ]);
  const body = await service.read('synapse-trail-pro', 'ETHUSD', '15m');
  assert.equal(body.sourceScannerId, 'synapse-trail-pro-author-native');
  assert.deepEqual(body.trades, [
    {
      id: `${T0 + 20 * TF}:long`,
      side: 'long',
      entryTime: T0 + 20 * TF,
      entryPrice: 100,
      stop: 99,
      targets: [101, 102, 103],
      score: 72,
      events: [
        { type: 'tp1', time: T0 + 21 * TF, price: 101 },
        { type: 'stop_update', time: T0 + 21 * TF, price: 100 },
        { type: 'be', time: T0 + 22 * TF, price: 100 },
      ],
      exit: { type: 'be', time: T0 + 22 * TF, price: 100 },
    },
  ]);
});

test('the forming bar is never replayed and the history depth is bounded', async () => {
  const { service, state } = harness([]);
  state.bars = series(1501, T0 - 1200 * TF);
  const body = await service.read('liquidity-trail-matrix', 'ETHUSD', '15m');
  const sent = state.jobs[0].bars;
  assert.equal(sent.length, 1000);
  assert.equal(sent.at(-1)!.time, T0 + 299 * TF);
  assert.ok(sent.every((b) => b.time + TF <= state.clock));
  assert.deepEqual([body.from, body.through, body.bars], [T0 - 700 * TF, T0 + 299 * TF, 1000]);
  const short = harness([]);
  short.state.bars = series(40, T0 + 261 * TF);
  await assert.rejects(
    short.service.read('liquidity-trail-matrix', 'ETHUSD', '15m'),
    (e) => status(e) === 503,
  );
  assert.equal(short.state.jobs.length, 0);
});

test('one run per closed bar: polls, other ids of the same script and concurrent requests share it', async () => {
  const { service, state } = harness([
    alert(10, '🟢 LONG | ETHUSD | Price: 100 | SL: 99 | TP1: 101 | TP2: 102 | TP3: 103'),
  ]);
  const [a, b, c] = await Promise.all([
    service.read('liquidity-trail-matrix', 'ETHUSD', '15m'),
    service.read('liquidity-trail-matrix', 'ETHUSD', '15m'),
    service.read('liquidity-trail-matrix-atr-maker', 'ETHUSD', '15m'),
  ]);
  assert.equal(state.jobs.length, 1);
  assert.equal(state.candleReads, 1);
  assert.equal(c.scannerId, 'liquidity-trail-matrix-atr-maker');
  assert.deepEqual(a, b);
  assert.deepEqual(a.trades, c.trades);
  state.clock += 10 * 60_000;
  await service.read('liquidity-trail-matrix', 'ETHUSD', '15m');
  assert.deepEqual(
    [state.jobs.length, state.candleReads],
    [1, 1],
    'same bar: cached without candles or Pine',
  );
  // The next bar closes, but the exchange candle is late: candles are re-read, the script is not re-run.
  state.bars = series(300);
  state.clock = T0 + 301 * TF + 20_000;
  assert.equal((await service.read('liquidity-trail-matrix', 'ETHUSD', '15m')).through, T0 + 299 * TF);
  assert.deepEqual([state.jobs.length, state.candleReads], [1, 2]);
  await service.read('liquidity-trail-matrix', 'ETHUSD', '15m');
  assert.equal(state.candleReads, 2, 'a late candle is not polled on every request');
  state.clock += 6_000;
  state.bars = series(302);
  const next = await service.read('liquidity-trail-matrix', 'ETHUSD', '15m');
  assert.equal(next.through, T0 + 300 * TF);
  assert.equal(state.jobs.length, 2);
  // Another timeframe or symbol is its own replay.
  await service.read('liquidity-trail-matrix', 'ETHUSD', '5m').catch(() => {});
  assert.equal(state.jobs.length, 3);
});

test('the cache is bounded and a failed run is not repeated on every poll of the same bar', async () => {
  const { service, state } = harness([], { tickSize: async () => 0.05 });
  for (let i = 0; i < 530; i++) await service.read('liquidity-trail-matrix', `SYM${i}USD`, '15m');
  assert.equal(state.jobs.length, 530);
  const held = service as unknown as { cache: Map<string, object>; windows: Map<string, unknown> };
  assert.equal(held.cache.size, 512);
  assert.ok(held.windows.size <= 8, 'shared candle windows are bounded too');
  await service.read('liquidity-trail-matrix', 'SYM529USD', '15m');
  assert.equal(state.jobs.length, 530);
  await service.read('liquidity-trail-matrix', 'SYM0USD', '15m');
  assert.equal(state.jobs.length, 531, 'the oldest entry was evicted');
  // Only what the endpoints return is kept: no alerts, shapes, labels or plots of the worker's result.
  for (const c of held.cache.values())
    assert.deepEqual(Object.keys((c as { core: object }).core).sort(), [
      'bars',
      'entries',
      'from',
      'latest',
      'reader',
      'signals',
      'sourceScannerId',
      'through',
      'trades',
    ]);
  const failing = harness([]);
  failing.state.result = { ok: false, error: 'timeout after 45s', ms: 45_000 };
  for (let i = 0; i < 3; i++)
    await assert.rejects(
      failing.service.read('liquidity-trail-matrix', 'ETHUSD', '15m'),
      (e: Error) => status(e) === 503 && /Script replay failed: timeout/.test(e.message),
    );
  assert.equal(failing.state.jobs.length, 1);
  assert.equal(failing.state.candleReads, 1, 'a remembered failure answers without candles');
  failing.state.result = { ok: true, ms: 1 };
  failing.state.clock += 240_000;
  await assert.rejects(failing.service.read('liquidity-trail-matrix', 'ETHUSD', '15m'), /timeout/);
  assert.equal(failing.state.jobs.length, 1, 'a script that timed out is not retried within five minutes');
  failing.state.clock += 61_000;
  assert.equal((await failing.service.read('liquidity-trail-matrix', 'ETHUSD', '15m')).status, 'ok');
  assert.equal(failing.state.jobs.length, 2);
});

test('a run dropped before it started is retried after a minute, not five', async () => {
  const { service, state } = harness([]);
  state.result = { ok: false, error: 'dropped after 30s queued: too late to be useful', ms: 0 };
  await assert.rejects(service.read('liquidity-trail-matrix', 'ETHUSD', '15m'), (e) => status(e) === 503);
  state.result = { ok: true, ms: 1 };
  state.clock += 59_000;
  await assert.rejects(service.read('liquidity-trail-matrix', 'ETHUSD', '15m'), /dropped/);
  state.clock += 2_000;
  assert.equal((await service.read('liquidity-trail-matrix', 'ETHUSD', '15m')).status, 'ok');
  assert.equal(state.jobs.length, 2);
});

test('an unknown symbol and a window without enough candles are remembered, not looked up on every poll', async () => {
  let lookups = 0;
  const { service, state } = harness([], {
    tickSize: async (symbol) => {
      lookups++;
      return symbol === 'ETHUSD' ? 0.05 : undefined;
    },
  });
  for (const [scanner, tf] of [
    ['liquidity-trail-matrix', '15m'],
    ['liquidity-trail-matrix', '5m'],
    ['synapse-trail-pro', '15m'],
  ])
    await assert.rejects(
      service.read(scanner, 'NOPEUSD', tf),
      (e: Error) => status(e) === 400 && /Unknown symbol/.test(e.message),
    );
  assert.equal(lookups, 1, 'one exchange lookup for the symbol, whatever the script or frame');
  state.clock += 61_000;
  await assert.rejects(service.read('liquidity-trail-matrix', 'NOPEUSD', '15m'), /Unknown symbol/);
  assert.equal(lookups, 2);
  for (let i = 0; i < 100; i++)
    await service.read('liquidity-trail-matrix', `NOPE${i}USD`, '15m').catch(() => {});
  assert.ok((service as unknown as { unknownSymbols: Map<string, number> }).unknownSymbols.size <= 64);
  assert.equal((service as unknown as { cache: Map<string, unknown> }).cache.size, 0);

  state.bars = series(40, T0 + 261 * TF);
  for (let i = 0; i < 3; i++)
    await assert.rejects(
      service.read('liquidity-trail-matrix', 'ETHUSD', '15m'),
      (e: Error) => status(e) === 503 && /Not enough closed candles/.test(e.message),
    );
  assert.equal(state.candleReads, 1);
  state.bars = series(301);
  state.clock += 61_000;
  assert.equal((await service.read('liquidity-trail-matrix', 'ETHUSD', '15m')).status, 'ok');
  assert.deepEqual([state.candleReads, state.jobs.length], [2, 1]);
});

test('replays run one at a time in their own bounded queue and close releases the worker', async () => {
  let running = 0,
    peak = 0,
    stopped = 0;
  const gates: Array<() => void> = [];
  const { service, state } = harness([], {
    tickSize: async () => 0.05,
    run: async (job) => {
      peak = Math.max(peak, ++running);
      await new Promise<void>((r) => gates.push(r));
      running--;
      return {
        id: 1,
        ok: true,
        ms: 1,
        bars: job.bars.length,
        lastBarTime: job.bars.at(-1)!.time,
        warnings: 0,
        alerts: [],
        shapes: [],
        labels: [],
        plots: [],
      };
    },
    stop: () => void stopped++,
  });
  // Five frames of five scripts at once is more than the queue holds: twelve are taken, the rest refused.
  const asks = Array.from({ length: 25 }, (_, i) =>
    service.read('liquidity-trail-matrix', `SYM${i}USD`, '15m').then(
      () => 'ok',
      (e: Error) => `${status(e)} ${e.message}`,
    ),
  );
  const drain = async () => {
    for (let i = 0; i < 400 && gates.length < 1; i++) await new Promise((r) => setImmediate(r));
  };
  await drain();
  assert.equal(running, 1);
  assert.equal(state.candleReads, 1, 'nothing behind the running replay has started');
  const refused = await Promise.all(asks.slice(12));
  assert.equal(refused.length, 13);
  assert.ok(refused.every((r) => r === '503 Script replay queue is full; retry shortly'));
  for (let done = 0; done < 3; done++) {
    gates.shift()!();
    await new Promise((r) => setImmediate(r));
    await drain();
  }
  assert.deepEqual(await Promise.all(asks.slice(0, 3)), ['ok', 'ok', 'ok']);
  assert.equal(peak, 1);
  await service.close();
  await service.close();
  assert.equal(stopped, 1);
  gates.shift()!();
  const rest = await Promise.all(asks.slice(3, 12));
  assert.equal(rest[0], 'ok', 'the replay already running finishes');
  assert.deepEqual([...new Set(rest.slice(1))], ['503 Script replay stopped']);
  assert.equal(peak, 1);
  await assert.rejects(service.read('liquidity-trail-matrix', 'ETHUSD', '15m'), (e) => status(e) === 503);
});

test('a changed profile input or source is a new replay, not a stale cache hit', async () => {
  const scanners: Record<string, Partial<ScannerConfig>> = structuredClone(specs);
  let source = '// v1';
  const { service, state } = harness([], {
    config: () => ({ historyBars: 500, scanners }),
    scanner: () => ({ patched: source, status: 'ok' }),
  });
  await service.read('liquidity-trail-matrix', 'ETHUSD', '15m');
  await service.read('liquidity-trail-matrix', 'ETHUSD', '15m');
  assert.equal(state.jobs.length, 1);
  scanners['liquidity-trail-matrix-author-native'].inputs = { alertTpHitInput: false };
  await service.read('liquidity-trail-matrix', 'ETHUSD', '15m');
  assert.equal(state.jobs.length, 2);
  source = '// v2';
  await service.read('liquidity-trail-matrix', 'ETHUSD', '15m');
  assert.equal(state.jobs.length, 3);
  assert.equal(state.jobs[2].source, '// v2');
});

test('GET /api/chart/script-lifecycle: session required, 400 for bad queries, 200 with the contract body', async (t) => {
  const { service, state } = harness([
    alert(10, '🟢 LONG | ETHUSD | Price: 100 | SL: 99 | TP1: 101 | TP2: 102 | TP3: 103'),
    alert(11, '🛑 SL HIT | ETHUSD | Long | Entry: 100 | SL: 99'),
  ]);
  const lane = new ReportLane();
  const queued = service;
  const api = Object.create(ApiServer.prototype) as ApiServer;
  let user: { username: string; role: string } | null = null;
  Object.assign(api, {
    options: {},
    routes: [],
    reports: lane,
    reportCache: new Map(),
    auth: { resolve: () => user, countUsers: () => 1 },
  });
  const internals = api as unknown as {
    add(method: string, route: string, handler: ReturnType<typeof scriptLifecycleRoute>): void;
    dispatch(req: http.IncomingMessage, res: http.ServerResponse): Promise<void>;
  };
  internals.add('GET', '/api/chart/script-lifecycle', scriptLifecycleRoute(queued));
  const server = http.createServer((req, res) => void internals.dispatch(req, res));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    lane.close();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/chart/script-lifecycle`;
  const get = async (query: string) => {
    const r = await fetch(base + query);
    return { status: r.status, body: (await r.json()) as any };
  };
  assert.equal((await get('?scanner=liquidity-trail-matrix&symbol=ETHUSD&tf=5m')).status, 401);
  user = { username: 'viewer', role: 'viewer' };
  for (const query of [
    '',
    '?scanner=liquidity-trail-matrix&tf=5m',
    '?scanner=liquidity-trail-matrix&symbol=ETHUSD',
    '?scanner=liquidity-trail-matrix&symbol=ETHUSD&tf=2m',
    '?scanner=nope&symbol=ETHUSD&tf=5m',
    '?symbol=ETHUSD&tf=5m',
    '?scanner=liquidity-trail-matrix&symbol=NOPEUSD&tf=15m',
  ]) {
    const r = await get(query);
    assert.equal(r.status, 400, query);
    assert.equal(typeof r.body.error, 'string');
  }
  assert.equal(state.jobs.length, 0);
  const unsupported = await get('?scanner=half-trend&symbol=ETHUSD&tf=1m');
  assert.equal(unsupported.status, 200);
  assert.equal(unsupported.body.status, 'unsupported');
  assert.equal(unsupported.body.sourceScannerId, null);
  const ok = await get('?scanner=liquidity-trail-matrix&symbol=ETHUSD&tf=15m');
  assert.equal(ok.status, 200);
  assert.deepEqual(Object.keys(ok.body).sort(), [
    'bars',
    'from',
    'reader',
    'reason',
    'scannerId',
    'signals',
    'sourceScannerId',
    'status',
    'symbol',
    'tf',
    'through',
    'trades',
  ]);
  assert.equal(ok.body.reader, 'author');
  assert.deepEqual(
    ok.body.signals.map((x: { kind: string; exitType: string | null }) => [x.kind, x.exitType]),
    [
      ['entry', null],
      ['exit', 'sl'],
    ],
  );
  assert.equal(ok.body.trades.length, 1);
  assert.deepEqual(ok.body.trades[0].exit, { type: 'sl', time: T0 + 11 * TF, price: 99 });
  assert.equal(state.jobs.length, 1);
});

test(
  'the real Liquidity Trail Matrix source replays into contract-shaped trades',
  { timeout: 60000 },
  async (t) => {
    const id = 'liquidity-trail-matrix-author-native';
    const source = fs.readFileSync(
      new URL('scripts/pine/cdnBBG0A-Liquidity-Trail-Matrix-WillyAlgoTrader.pine', root),
      'utf8',
    );
    // The same synthetic 15m series the author-source test replays.
    const start = 1_700_000_000_000;
    const bars = Array.from({ length: 700 }, (_, i) => {
      const c = 100 + 12 * Math.sin(i / 20) + 4 * Math.sin(i / 6),
        o = 100 + 12 * Math.sin((i - 1) / 20) + 4 * Math.sin((i - 1) / 6);
      return {
        time: start + i * TF,
        open: o,
        high: Math.max(o, c) + 0.5,
        low: Math.min(o, c) - 0.5,
        close: c,
        volume: 1000 + 700 * Math.sin(i / 13) ** 2,
      };
    });
    // The same disposable worker process and heap cap the isolated reporting process uses.
    const pool = new PinePool(1, 20000, (index) => processWorker(index, LIFECYCLE_WORKER_HEAP_MB));
    t.after(() => pool.stop());
    const service = new ScriptLifecycle({
      scanner: (x) =>
        x === id || x === 'liquidity-trail-matrix' ? { patched: source, status: 'ok' } : undefined,
      config: () => ({ historyBars: 1000, scanners: specs }),
      tickSize: async () => 0.01,
      candles: async () => bars,
      run: (job) => pool.run(job),
      // Half a bar after the last open: the final bar is still forming.
      now: () => bars.at(-1)!.time + TF / 2,
    });
    const body = await service.read('liquidity-trail-matrix', 'BTCUSD', '15m');
    assert.equal(body.status, 'ok');
    assert.equal(body.sourceScannerId, id);
    assert.equal(body.bars, 699);
    assert.equal(body.from, bars[0].time);
    assert.equal(body.through, bars.at(-2)!.time);
    assert.ok(body.trades.length > 0, 'the fixture produces author entries');
    assert.ok(
      body.trades.some((x) => x.exit),
      'and at least one reported exit',
    );
    const opens = new Set(bars.slice(0, -1).map((b) => b.time));
    const types = ['tp1', 'tp2', 'tp3', 'stop_update', 'sl', 'be', 'flip', 'close'];
    const price = (x: unknown) => x === null || (typeof x === 'number' && Number.isFinite(x) && x > 0);
    let last = 0;
    for (const x of body.trades) {
      assert.equal(x.id, `${x.entryTime}:${x.side}`);
      assert.ok(x.side === 'long' || x.side === 'short');
      assert.ok(opens.has(x.entryTime) && x.entryTime >= last);
      last = x.entryTime;
      assert.equal(x.targets.length, 3);
      for (const n of [x.entryPrice, x.stop, ...x.targets]) assert.ok(Number.isFinite(n) && n > 0);
      assert.ok(x.side === 'long' ? x.stop < x.entryPrice : x.stop > x.entryPrice);
      assert.ok(x.targets.every((n) => (x.side === 'long' ? n > x.entryPrice : n < x.entryPrice)));
      assert.ok(x.score === null || Number.isFinite(x.score));
      let at = x.entryTime;
      for (const e of x.events) {
        assert.ok(types.includes(e.type) && opens.has(e.time) && e.time >= at && price(e.price));
        at = e.time;
      }
      if (x.exit) {
        assert.ok(['tp3', 'sl', 'be', 'flip', 'close'].includes(x.exit.type));
        assert.deepEqual(x.events.at(-1), x.exit);
      } else assert.ok(!x.events.some((e) => ['tp3', 'sl', 'be', 'flip', 'close'].includes(e.type)));
    }
    assert.equal(new Set(body.trades.map((x) => x.id)).size, body.trades.length);
  },
);
