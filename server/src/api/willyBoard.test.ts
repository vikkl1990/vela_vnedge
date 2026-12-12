import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  LIFECYCLE_WORKER_HEAP_MB,
  lifecycleRunner,
  ScriptLifecycle,
  willyBoardRoute,
  type ScriptLifecycleDeps,
} from './scriptLifecycle.ts';
import { ApiServer } from './server.ts';
import { ReportLane } from './reportLane.ts';
import { PinePool, processWorker } from '../pine/pool.ts';
import type { WorkerAlert, WorkerJob, WorkerResult } from '../pine/worker.ts';
import { TF_SECONDS, type ScannerConfig } from '../config.ts';
import { WILLY_CONTRACTS, willyNativeProfileId, willyReplayable } from '../../../shared/willyContracts.ts';

const root = new URL('../../../', import.meta.url);
const specs = JSON.parse(fs.readFileSync(new URL('scripts/specs.json', root), 'utf8')) as Record<
  string,
  Partial<ScannerConfig>
>;
const MIN = 60_000;
const CLOCK = 1_700_000_100_000 - (1_700_000_100_000 % (30 * MIN)) + 20_000;
const status = (e: unknown) => (e as { status?: number }).status;
const tick = () => new Promise((r) => setImmediate(r));
const LONG = '🟢 LONG | ETHUSD | Price: 100 | SL: 99 | TP1: 101 | TP2: 102 | TP3: 103';
const SHORT = '🔴 SHORT | ETHUSD | Price: 98 | SL: 99 | TP1: 97 | TP2: 96 | TP3: 95';

/** The scripts the board replays when every catalogued scanner is registered. */
const RUNNABLE = WILLY_CONTRACTS.filter((c) => willyReplayable(c.role)).length;

/**
 * Candles follow the clock: 301 bars of the asked frame, the last one forming. `alerts(job)` answers per
 * job with bar offsets counted back from the last closed bar. `gate` holds every run until released.
 */
function harness(
  alerts: (job: Omit<WorkerJob, 'id'>) => Array<[back: number, message: string]> = () => [],
  over: Partial<ScriptLifecycleDeps> = {},
  gate = false,
) {
  const state = {
    clock: CLOCK,
    jobs: [] as Array<Omit<WorkerJob, 'id'>>,
    candleReads: 0,
    result: { ok: true } as Partial<WorkerResult>,
    gates: [] as Array<() => void>,
    only: null as Set<string> | null,
  };
  const service = new ScriptLifecycle({
    scanner: (id) =>
      !state.only || state.only.has(id) ? { patched: `// ${id}`, status: 'ok', reason: null } : undefined,
    config: () => ({ historyBars: 1000, scanners: specs }),
    tickSize: async (symbol) => (symbol.startsWith('NOPE') ? undefined : 0.05),
    candles: async (_symbol, tf) => {
      state.candleReads++;
      const ms = TF_SECONDS[tf] * 1000,
        forming = Math.floor(state.clock / ms) * ms;
      return Array.from({ length: 301 }, (_, i) => ({
        time: forming - (300 - i) * ms,
        open: 100,
        high: 101,
        low: 99,
        close: 100,
        volume: 10,
      }));
    },
    run: async (job) => {
      state.jobs.push(job);
      if (gate) await new Promise<void>((r) => state.gates.push(r));
      else await tick();
      const last = job.bars.length - 1;
      return {
        id: 1,
        ok: true,
        ms: 1,
        bars: job.bars.length,
        lastBarTime: job.bars.at(-1)!.time,
        warnings: 0,
        alerts: alerts(job).map(([back, message]): WorkerAlert => ({
          type: 'alert',
          barIndex: last - back,
          time: job.bars[last - back].time,
          message,
        })),
        shapes: [],
        labels: [],
        plots: [],
        ...state.result,
      };
    },
    now: () => state.clock,
    boardPauseMs: 0,
    // Pacing stands still, so a replay's own duration adds no pause; the pacing tests use the real clock.
    pace: () => 0,
    ...over,
  });
  const queue = service as unknown as { back: Map<string, unknown>; front: unknown[]; running: boolean };
  /** Lets the queue run until nothing is running or waiting (ungated), or until a run is held (gated). */
  const settle = async () => {
    for (let i = 0; i < 5000; i++) {
      await tick();
      if (gate ? state.gates.length > 0 : !queue.running && !queue.back.size && !queue.front.length) return;
      if (gate && !queue.running && !queue.back.size && !queue.front.length) return;
    }
    throw Error('queue did not settle');
  };
  const release = async () => {
    state.gates.shift()!();
    await tick();
    await settle();
  };
  return { state, service, queue, settle, release };
}
const row = (board: ReturnType<ScriptLifecycle['board']>, name: string) =>
  board.scripts.find((s) => s.name === name)!;

test('a non-author Willy script is read through its scanner own configured reading', async () => {
  // Meridian Flow is configured to trade only its long alert: `sources: ['alert'], labels: ['🟢 LONG']`.
  assert.deepEqual(specs['meridian-flow'], { sources: ['alert'], labels: ['🟢 LONG'] });
  assert.equal(willyNativeProfileId('meridian-flow'), null);
  const { service, state } = harness(() => [
    [40, LONG],
    [30, SHORT],
    [20, '🛑 SL HIT | ETHUSD | Long | Entry: 100 | SL: 99'],
    [10, LONG],
  ]);
  const body = await service.read('meridian-flow', 'ETHUSD', '5m');
  const through = Math.floor(CLOCK / (5 * MIN)) * 5 * MIN - 5 * MIN;
  const at = (back: number) => through - back * 5 * MIN;
  assert.deepEqual(
    { ...body, signals: null },
    {
      scannerId: 'meridian-flow',
      sourceScannerId: 'meridian-flow',
      symbol: 'ETHUSD',
      tf: '5m',
      status: 'ok',
      reason: null,
      from: through - 299 * 5 * MIN,
      through,
      bars: 300,
      trades: [],
      reader: 'configured',
      signals: null,
    },
  );
  // The short alert is not in the scanner's allow-list, so the bot would not read it either; exits pass.
  assert.deepEqual(body.signals, [
    {
      kind: 'entry',
      side: 'long',
      time: at(40),
      price: 100,
      stop: 99,
      targets: [101, 102, 103],
      score: null,
      label: body.signals![0].label,
      exitType: null,
    },
    {
      kind: 'exit',
      side: 'long',
      time: at(20),
      price: body.signals![1].price,
      stop: body.signals![1].stop,
      targets: [],
      score: null,
      label: body.signals![1].label,
      exitType: 'sl',
    },
    {
      kind: 'entry',
      side: 'long',
      time: at(10),
      price: 100,
      stop: 99,
      targets: [101, 102, 103],
      score: null,
      label: body.signals![0].label,
      exitType: null,
    },
  ]);
  assert.match(body.signals![0].label, /LONG/);
  // The scanner's own source and inputs ran, on closed bars, with no plots asked for and no ledger.
  assert.equal(state.jobs.length, 1);
  const job = state.jobs[0];
  assert.deepEqual(
    [job.scannerId, job.source, job.tailBars, job.plotTail, job.inputs, job.ledger],
    ['meridian-flow', '// meridian-flow', 'all', 1, undefined, undefined],
  );
  assert.ok(job.bars.every((b) => b.time + 5 * MIN <= state.clock));
});

test('the configured reading follows the merged scanner config, enabled or not', async () => {
  const scanners: Record<string, Partial<ScannerConfig>> = {
    'pulse-trend-radar': { enabled: false, sources: ['alert'], invert: true, inputs: { len: 21 } },
  };
  const { service, state } = harness(() => [[5, LONG]], { config: () => ({ scanners }) });
  const inverted = await service.read('pulse-trend-radar', 'ETHUSD', '15m');
  assert.deepEqual(
    inverted.signals!.map((s) => [s.kind, s.side]),
    [['entry', 'short']],
  );
  assert.deepEqual(state.jobs[0].inputs, { len: 21 });
  // A changed reading is a new replay, not a cache hit.
  scanners['pulse-trend-radar'] = { sources: ['alertcondition'] };
  const excluded = await service.read('pulse-trend-radar', 'ETHUSD', '15m');
  assert.equal(state.jobs.length, 2);
  assert.deepEqual(excluded.signals, []);
  // No config at all: the default reading, as the engine would read an unconfigured scanner.
  delete scanners['pulse-trend-radar'];
  const plain = await service.read('pulse-trend-radar', 'ETHUSD', '15m');
  assert.deepEqual(
    plain.signals!.map((s) => s.side),
    ['long'],
  );
});

test('a scanner that cannot run falls back to the contract first runnable scanner; signals are capped at 300', async () => {
  const { service, state } = harness(
    () => Array.from({ length: 299 }, (_, i) => [i, LONG] as [number, string]),
    {
      scanner: (id) =>
        id === 'precision-sniper'
          ? { patched: '', status: 'error', reason: 'compile' }
          : id === 'precision-sniper-upstream-6-0' || id === 'pulse-trend-radar'
            ? { patched: `// ${id}`, status: 'ok' }
            : undefined,
      config: () => ({
        historyBars: 4000,
        scanners: { 'precision-sniper-upstream-6-0': { sources: ['alert'] } },
      }),
      candles: async (_s, tf) => {
        const ms = TF_SECONDS[tf] * 1000,
          forming = Math.floor(CLOCK / ms) * ms;
        return Array.from({ length: 700 }, (_, i) => ({
          time: forming - (699 - i) * ms,
          open: 1,
          high: 1,
          low: 1,
          close: 1,
          volume: 1,
        }));
      },
    },
  );
  const body = await service.read('precision-sniper', 'ETHUSD', '15m');
  assert.equal(body.sourceScannerId, 'precision-sniper-upstream-6-0');
  assert.equal(state.jobs[0].scannerId, 'precision-sniper-upstream-6-0');
  assert.equal(body.signals!.length, 299);
  // Alternate sides so every bar is a distinct entry, then ask for more than the cap.
  const dense = harness((job) =>
    job.bars
      .slice(0, 299)
      .flatMap((_, i) => [
        [i, i % 2 ? LONG : SHORT] as [number, string],
        [i, '🛑 SL HIT | ETHUSD | SL: 99'] as [number, string],
      ]),
  );
  const big = await dense.service.read('pulse-trend-radar', 'ETHUSD', '15m');
  assert.equal(big.signals!.length, 300, 'the newest 300 only');
  assert.ok(big.signals!.every((x, i) => i === 0 || x.time >= big.signals![i - 1].time));
  assert.equal(big.signals!.at(-1)!.time, big.through);
  const board = dense.service.board('ETHUSD', '15m');
  assert.ok(
    row(board, 'Pulse Trend Radar').entries >= 150,
    'entries count the whole window, not the capped list',
  );
});

test('the board answers at once from memory: 48 rows in name order, pending rows queued, nothing run synchronously', async () => {
  const { service, state, queue, settle } = harness(() => [[3, LONG]], {}, true);
  const board = service.board('ETHUSD', '5m');
  // Returned before any candle read or worker call was made.
  assert.equal(state.jobs.length + state.candleReads, 0);
  assert.deepEqual([board.symbol, board.tf, board.at], ['ETHUSD', '5m', CLOCK]);
  assert.equal(board.scripts.length, 48);
  assert.deepEqual(
    board.scripts.map((s) => s.name),
    WILLY_CONTRACTS.map((c) => c.name).sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1)),
  );
  assert.deepEqual(new Set(board.scripts.map((s) => s.publication)).size, 48);
  for (const s of board.scripts) {
    assert.deepEqual(Object.keys(s).sort(), [
      'bars',
      'entries',
      'latest',
      'name',
      'publication',
      'reader',
      'reason',
      'role',
      'scannerId',
      'state',
      'through',
    ]);
    const contract = WILLY_CONTRACTS.find((c) => c.publication === s.publication)!;
    assert.equal(s.role, contract.role);
    if (willyReplayable(contract.role)) {
      assert.equal(s.state, 'pending');
      assert.equal(s.reason, null);
      const profile = willyNativeProfileId(contract.scannerIds[0]);
      assert.equal(s.scannerId, profile ?? contract.scannerIds[0]);
      assert.equal(s.reader, profile ? 'author' : 'configured');
    } else {
      assert.equal(s.state, 'unsupported');
      assert.match(s.reason!, /reports no trade signals/);
      assert.deepEqual([s.scannerId, s.reader], [null, null]);
    }
    assert.deepEqual([s.through, s.bars, s.entries, s.latest], [null, 0, 0, null]);
  }
  assert.equal(board.scripts.filter((s) => s.state === 'pending').length, RUNNABLE);
  assert.deepEqual(board.queue, { running: false, waiting: RUNNABLE });
  await settle();
  assert.equal(state.jobs.length, 1, 'one replay at a time');
  // A second request while the first replay runs queues nothing twice.
  const again = service.board('ETHUSD', '5m');
  assert.deepEqual(again.queue, { running: true, waiting: RUNNABLE - 1 });
  assert.equal(queue.back.size, RUNNABLE - 1);
  await service.close();
  state.gates.shift()!();
});

test('one board pass reads the frame candles once and fills every row; the author rows carry their trade outcome', async () => {
  const { service, state, settle } = harness((job) =>
    job.scannerId === 'liquidity-trail-matrix-author-native'
      ? [
          [20, LONG],
          [12, '🛑 SL HIT | ETHUSD | Long | Entry: 100 | SL: 99'],
        ]
      : job.scannerId === 'synapse-trail-pro-author-native'
        ? []
        : job.scannerId === 'reactive-trail-system-author-native'
          ? [[4, SHORT]]
          : job.scannerId === 'structure-anchored-vwap-upstream-2-0'
            ? [
                [9, LONG],
                [6, '🎯 TP1 HIT | ETHUSD | TP1: 101'],
              ]
            : [[3, LONG]],
  );
  service.board('ETHUSD', '5m');
  await settle();
  assert.equal(state.jobs.length, RUNNABLE);
  assert.equal(state.candleReads, 1, 'one candle window for the whole pass');
  assert.equal(new Set(state.jobs.map((j) => j.scannerId)).size, RUNNABLE);
  const jobs = state.jobs.length;
  const board = service.board('ETHUSD', '5m');
  assert.deepEqual(board.queue, { running: false, waiting: 0 });
  const through = Math.floor(CLOCK / (5 * MIN)) * 5 * MIN - 5 * MIN;
  for (const s of board.scripts.filter((x) => x.state !== 'unsupported')) {
    assert.equal(s.state, 'ready', s.name);
    assert.deepEqual([s.through, s.bars], [through, 300]);
  }
  const ltm = row(board, 'Liquidity Trail Matrix');
  assert.deepEqual([ltm.reader, ltm.entries], ['author', 1]);
  assert.deepEqual(
    { ...ltm.latest, label: null },
    {
      side: 'long',
      time: through - 20 * 5 * MIN,
      price: 100,
      stop: 99,
      targets: [101, 102, 103],
      score: null,
      label: null,
      outcome: 'sl',
    },
  );
  assert.equal(row(board, 'Reactive Trail System').latest!.outcome, 'open');
  // A trade still open after its first target is reported at that target, not as merely open.
  assert.equal(row(board, 'Structure-Anchored VWAP').latest!.outcome, 'tp1');
  assert.deepEqual(
    [row(board, 'Synapse Trail Pro').latest, row(board, 'Synapse Trail Pro').entries],
    [null, 0],
  );
  const pulse = row(board, 'Pulse Trend Radar');
  assert.deepEqual(
    [
      pulse.reader,
      pulse.scannerId,
      pulse.entries,
      pulse.latest!.side,
      pulse.latest!.time,
      pulse.latest!.outcome,
    ],
    ['configured', 'pulse-trend-radar', 1, 'long', through - 3 * 5 * MIN, null],
  );
  await tick();
  assert.equal(state.jobs.length, jobs, 'a fresh board queues nothing');
  // The chart's request for a script the board already replayed is served from the same cache.
  const chart = await service.read('pulse-trend-radar', 'ETHUSD', '5m');
  assert.equal(chart.signals!.length, 1);
  assert.equal(state.jobs.length, jobs);
});

test('a chart request overtakes queued board replays and takes over a queued one of the same script', async () => {
  const { service, state, queue, release, settle } = harness(() => [], {}, true);
  service.board('ETHUSD', '5m');
  await settle();
  const first = state.jobs[0].scannerId;
  const queued = [...(queue.back as Map<string, { flight: string }>).values()].map((j) => j.flight);
  assert.equal(queued.length, RUNNABLE - 1);
  // Another frame of one script (not on the board's queue), and a script the board has queued but not started.
  const other = service.read('pulse-trend-radar', 'ETHUSD', '15m');
  const taken = service.read('wyckoff-range-engine', 'ETHUSD', '5m');
  assert.equal(queue.back.size, RUNNABLE - 2, 'the queued board replay moved to the front, not duplicated');
  assert.equal(queue.front.length, 2);
  await release();
  assert.deepEqual([state.jobs[1].scannerId, state.jobs[1].tf], ['pulse-trend-radar', '15m']);
  await release();
  assert.deepEqual([state.jobs[2].scannerId, state.jobs[2].tf], ['wyckoff-range-engine', '5m']);
  assert.equal((await other).status, 'ok');
  await release();
  assert.equal((await taken).reader, 'configured');
  assert.notEqual(state.jobs[3].scannerId, first);
  assert.equal(state.jobs.filter((j) => j.scannerId === 'wyckoff-range-engine').length, 1);
  await service.close();
  state.gates.shift()?.();
});

test('a board result is fresh for max(one bar, 5 minutes); a stale one is still shown with its older through', async () => {
  const { service, state, settle } = harness(() => [[2, LONG]]);
  state.only = new Set(['pulse-trend-radar']);
  const pulse = (tf: string) => row(service.board('ETHUSD', tf), 'Pulse Trend Radar');
  assert.equal(pulse('1m').state, 'pending');
  await settle();
  const through = Math.floor(CLOCK / MIN) * MIN - MIN;
  assert.deepEqual([pulse('1m').state, pulse('1m').through], ['ready', through]);
  assert.equal(state.jobs.length, 1);
  // Four 1m bars later the result is older than the last closed bar but inside the five-minute window.
  state.clock += 4 * MIN + 30_000;
  assert.deepEqual([pulse('1m').state, pulse('1m').through], ['ready', through]);
  await settle();
  assert.equal(state.jobs.length, 1, 'not refreshed every bar on a one-minute frame');
  // Past five minutes it is stale: still answered with the old through, and refreshed in the background.
  state.clock += 31_000;
  const stale = service.board('ETHUSD', '1m');
  assert.deepEqual(
    [row(stale, 'Pulse Trend Radar').state, row(stale, 'Pulse Trend Radar').through],
    ['ready', through],
  );
  assert.equal(stale.queue.waiting, 1);
  await settle();
  assert.equal(state.jobs.length, 2);
  assert.equal(pulse('1m').through, through + 5 * MIN);

  // On 15m the bar is the longer bound: nothing new within the bar, nor within 15 minutes of the run.
  const m15 = 15 * MIN;
  assert.equal(pulse('15m').state, 'pending');
  await settle();
  assert.equal(state.jobs.length, 3);
  const through15 = Math.floor(state.clock / m15) * m15 - m15;
  state.clock += 10 * MIN;
  pulse('15m');
  await settle();
  assert.equal(state.jobs.length, 3);
  state.clock = through15 + 2 * m15 + 5_000;
  assert.equal(pulse('15m').through, through15, 'a new bar closed, yet the run is under a bar old');
  await settle();
  assert.equal(state.jobs.length, 3);
  state.clock += m15;
  assert.equal(pulse('15m').through, through15);
  await settle();
  assert.equal(state.jobs.length, 4);
  assert.equal(pulse('15m').through, Math.floor(state.clock / m15) * m15 - m15);
});

test('without a viewer for two minutes the queued board replays are discarded; another frame viewer keeps its own', async () => {
  const { service, state, queue, release, settle } = harness(() => [], {}, true);
  service.board('ETHUSD', '5m');
  await settle();
  assert.equal(state.jobs.length, 1);
  assert.equal(queue.back.size, RUNNABLE - 1);
  state.clock += 90_000;
  // Someone else is looking at another frame; nobody asks for 5m again.
  state.only = new Set(['pulse-trend-radar']);
  service.board('ETHUSD', '15m');
  state.clock += 31_000;
  await release();
  // The 5m replays are gone; only the 15m frame's replay ran.
  assert.equal(state.jobs.length, 2);
  assert.deepEqual([state.jobs[1].scannerId, state.jobs[1].tf], ['pulse-trend-radar', '15m']);
  assert.equal(queue.back.size, 0);
  state.clock += 121_000;
  state.gates.shift()!();
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(queue.running, false);
  assert.equal(state.jobs.length, 2, 'the drain stopped');
  // A viewer coming back queues the missing rows again.
  state.only = null;
  assert.equal(service.board('ETHUSD', '5m').queue.waiting, RUNNABLE - 1);
  await service.close();
});

test('a failed, timed-out or memory-killed script is an error row and is not retried inside its failure window', async () => {
  const errors: Record<string, Partial<WorkerResult>> = {
    'pulse-trend-radar': { ok: false, ms: 45_000, error: 'timeout after 45000ms' },
    'meridian-flow': { ok: false, ms: 900, error: 'worker exited with 134' },
    'stealthtrail-supertrend': {
      ok: false,
      ms: 30,
      error: 'Error: Undeclared identifier foo\n    at Interpreter.run (/srv/app/pine.js:10:3)',
    },
  };
  const failing = harness(() => [], {
    run: async (job) => {
      failing.state.jobs.push(job);
      await tick();
      return {
        id: 1,
        ok: true,
        ms: 1,
        bars: job.bars.length,
        lastBarTime: 0,
        warnings: 0,
        alerts: [],
        shapes: [],
        labels: [],
        plots: [],
        ...errors[job.scannerId],
      };
    },
  });
  failing.state.only = new Set(['pulse-trend-radar', 'meridian-flow', 'stealthtrail-supertrend']);
  failing.service.board('ETHUSD', '5m');
  await failing.settle();
  assert.equal(failing.state.jobs.length, 3);
  const board = failing.service.board('ETHUSD', '5m');
  assert.deepEqual(
    ['Pulse Trend Radar', 'Meridian Flow', 'StealthTrail SuperTrend'].map((n) => [
      row(board, n).state,
      row(board, n).reason,
    ]),
    [
      ['error', 'The script timed out.'],
      ['error', 'The script ran out of memory or its worker stopped.'],
      ['error', 'Script error: Error: Undeclared identifier foo'],
    ],
  );
  assert.deepEqual([row(board, 'Meridian Flow').latest, row(board, 'Meridian Flow').through], [null, null]);
  assert.equal(board.queue.waiting, 0);
  failing.state.clock += 4 * MIN;
  failing.service.board('ETHUSD', '5m');
  await failing.settle();
  assert.equal(failing.state.jobs.length, 3, 'not retried within five minutes');
  // The chart endpoint answers the same remembered failure.
  await assert.rejects(
    failing.service.read('pulse-trend-radar', 'ETHUSD', '5m'),
    (e: Error) => status(e) === 503 && /timeout/.test(e.message),
  );
  for (const id of Object.keys(errors)) delete errors[id];
  failing.state.clock += MIN + 1000;
  assert.equal(row(failing.service.board('ETHUSD', '5m'), 'Pulse Trend Radar').state, 'pending');
  await failing.settle();
  assert.equal(failing.state.jobs.length, 6);
  assert.equal(row(failing.service.board('ETHUSD', '5m'), 'Pulse Trend Radar').state, 'ready');

  // A candle read that throws is remembered for a minute instead of being repeated by every poll.
  let reads = 0;
  const offline = harness(() => [], {
    candles: async () => {
      reads++;
      throw Error('ECONNRESET\n    at Socket.emit');
    },
  });
  offline.state.only = new Set(['pulse-trend-radar']);
  offline.service.board('ETHUSD', '5m');
  await offline.settle();
  const down = row(offline.service.board('ETHUSD', '5m'), 'Pulse Trend Radar');
  assert.deepEqual([down.state, down.reason], ['error', 'Script error: ECONNRESET']);
  await offline.settle();
  assert.equal(reads, 1);
  assert.equal(offline.state.jobs.length, 0);
});

test('board replays pause between runs; a chart request does not wait out the pause', async () => {
  const starts: Array<[string, number]> = [];
  const { service, state } = harness(() => [], { boardPauseMs: 60, pace: undefined });
  state.only = new Set(['pulse-trend-radar', 'meridian-flow', 'stealthtrail-supertrend']);
  const run = state.jobs;
  const seen = () => {
    for (let i = starts.length; i < run.length; i++) starts.push([run[i].scannerId, performance.now()]);
  };
  const watch = setInterval(seen, 1);
  service.board('ETHUSD', '5m');
  await new Promise((r) => setTimeout(r, 30));
  seen();
  assert.equal(starts.length, 1, 'the second board replay is held back');
  // Asked during the pause: runs at once, ahead of the two board replays still waiting.
  const chart = await service.read('pulse-trend-radar', 'ETHUSD', '15m');
  assert.equal(chart.status, 'ok');
  assert.equal(run[1].tf, '15m', 'the chart replay ran second, before the paused board replays');
  await new Promise((r) => setTimeout(r, 220));
  clearInterval(watch);
  seen();
  assert.equal(starts.length, 4);
  assert.ok(starts[2][1] - starts[0][1] >= 55, 'at least the pause after the first board replay');
  assert.ok(starts[3][1] - starts[2][1] >= 55, 'and again before the third');
});

/** A worker result with no outputs; `over` makes it a failure. */
const answer = (job: Omit<WorkerJob, 'id'>, over: Partial<WorkerResult> = {}): WorkerResult => ({
  id: 1,
  ok: true,
  ms: 1,
  bars: job.bars.length,
  lastBarTime: job.bars.at(-1)?.time ?? 0,
  warnings: 0,
  alerts: [],
  shapes: [],
  labels: [],
  plots: [],
  ...over,
});
const FRAMES = ['1m', '3m', '5m', '15m', '30m'];

test('a board replay is followed by a pause at least as long as it took: board duty stays under half', async () => {
  const starts: number[] = [];
  const h = harness(() => [], {
    // Each replay takes 80 ms; the configured pause is far shorter.
    boardPauseMs: 5,
    pace: undefined,
    run: async (job) => {
      starts.push(performance.now());
      await new Promise((r) => setTimeout(r, 80));
      return answer(job);
    },
  });
  h.state.only = new Set(['pulse-trend-radar', 'meridian-flow', 'stealthtrail-supertrend']);
  h.service.board('ETHUSD', '5m');
  for (let i = 0; i < 200 && starts.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(starts.length, 3);
  assert.ok(
    starts[1] - starts[0] >= 150,
    `80 ms of work then at least 80 ms of rest, got ${starts[1] - starts[0]}`,
  );
  assert.ok(
    starts[2] - starts[1] >= 150,
    `80 ms of work then at least 80 ms of rest, got ${starts[2] - starts[1]}`,
  );
  await h.service.close();
});

test('the board backs off a script that keeps failing: 5, 10, 20 … 160 minutes; a chart may ask after 5', async () => {
  let broken = true;
  const h = harness(() => [], {
    run: async (job) => {
      h.state.jobs.push(job);
      await tick();
      return answer(job, broken ? { ok: false, ms: 30, error: 'Error: boom' } : {});
    },
  });
  h.state.only = new Set(['pulse-trend-radar']);
  const poll = async () => {
    const r = row(h.service.board('ETHUSD', '5m'), 'Pulse Trend Radar');
    await h.settle();
    return r.state;
  };
  assert.equal(await poll(), 'pending');
  let runs = 1;
  assert.equal(h.state.jobs.length, runs);
  for (const minutes of [5, 10, 20, 40, 80, 160, 160]) {
    h.state.clock += minutes * MIN - 1000;
    assert.equal(await poll(), 'error', `still backing off just under ${minutes} minutes`);
    assert.equal(h.state.jobs.length, runs, `no retry inside ${minutes} minutes`);
    h.state.clock += 2000;
    assert.equal(await poll(), 'pending', `retried after ${minutes} minutes`);
    assert.equal(h.state.jobs.length, ++runs);
  }
  // Inside the board's back-off an explicit chart request still runs once the base five minutes passed.
  h.state.clock += 5 * MIN + 1000;
  assert.equal(await poll(), 'error');
  assert.equal(h.state.jobs.length, runs);
  await assert.rejects(h.service.read('pulse-trend-radar', 'ETHUSD', '5m'), /boom/);
  assert.equal(h.state.jobs.length, ++runs);
  // A run that works clears the count: the next failure waits five minutes again.
  broken = false;
  h.state.clock += 160 * MIN + 1000;
  await poll();
  assert.equal(await poll(), 'ready');
  assert.equal(h.state.jobs.length, ++runs);
  broken = true;
  h.state.clock += 5 * MIN + 1000;
  await poll();
  assert.equal(h.state.jobs.length, ++runs);
  assert.equal(await poll(), 'error');
  h.state.clock += 5 * MIN + 1000;
  assert.equal(await poll(), 'pending');
  assert.equal(h.state.jobs.length, ++runs);
});

test('a script that times out on one frame is not run on the other frames of the symbol until its retry', async () => {
  let hung = true;
  const h = harness(() => [], {
    run: async (job) => {
      h.state.jobs.push(job);
      await tick();
      return answer(job, hung ? { ok: false, ms: 45_000, error: 'timeout after 45000ms' } : {});
    },
  });
  h.state.only = new Set(['pulse-trend-radar']);
  const pass = async () => {
    const rows = FRAMES.map((tf) => row(h.service.board('ETHUSD', tf), 'Pulse Trend Radar'));
    await h.settle();
    return rows;
  };
  // Five frames are queued together; the first one hangs and the other four are not run.
  await pass();
  assert.equal(h.state.jobs.length, 1, 'one 45 s timeout, not five');
  assert.equal(h.state.jobs[0].tf, '1m');
  assert.deepEqual(
    (await pass()).map((r) => [r.state, r.reason]),
    [
      ['error', 'The script timed out.'],
      ...FRAMES.slice(1).map(() => ['error', 'The script timed out on 1m; this frame waits for that retry.']),
    ],
  );
  assert.equal(h.state.jobs.length, 1);
  // Another symbol is not held back by it.
  h.service.board('BTCUSD', '5m');
  await h.settle();
  assert.equal(h.state.jobs.length, 2);
  // After the first window one frame retries, hangs again, and the wait doubles for all five.
  h.state.clock += 5 * MIN + 1000;
  await pass();
  assert.equal(h.state.jobs.length, 3, 'one retry for five frames');
  h.state.clock += 9 * MIN;
  await pass();
  assert.equal(h.state.jobs.length, 3, 'the second wait is ten minutes');
  // A chart asking for one of the held frames is not held back.
  await assert.rejects(h.service.read('pulse-trend-radar', 'ETHUSD', '15m'), /timeout/);
  assert.equal(h.state.jobs.length, 4);
  // Once the script runs again every frame is replayed.
  hung = false;
  h.state.clock += 20 * MIN + 1000;
  await pass();
  assert.deepEqual(
    (await pass()).map((r) => r.state),
    FRAMES.map(() => 'ready'),
  );
  assert.equal(h.state.jobs.length, 9);
});

test('a board poll derives each reading once: no hashing or signature work until config or source changes', async () => {
  let derived = 0;
  // `sources` is read whenever a reading is derived; it is not enumerable, so comparing configs skips it.
  const counted = (labels: string[]) =>
    Object.defineProperty({ labels } as Partial<ScannerConfig>, 'sources', {
      get: () => (derived++, ['alert']),
    });
  let scanners: Record<string, Partial<ScannerConfig>> = { ...specs, 'meridian-flow': counted(['🟢 LONG']) };
  const h = harness(() => [[3, LONG]], { config: () => ({ historyBars: 1000, scanners }) });
  h.state.only = new Set(['meridian-flow']);
  h.service.board('ETHUSD', '5m');
  await h.settle();
  const once = derived;
  assert.ok(once > 0);
  for (let i = 0; i < 5; i++) h.service.board('ETHUSD', '5m');
  await h.service.read('meridian-flow', 'ETHUSD', '5m');
  assert.equal(derived, once, 'polls reuse the derived reading');
  assert.equal(row(h.service.board('ETHUSD', '5m'), 'Meridian Flow').entries, 1);
  // A config change is seen (a change in place too): the reading is derived again, once.
  scanners = { ...specs, 'meridian-flow': counted(['🟢 LONG', '🔴 SHORT']) };
  h.service.board('ETHUSD', '5m');
  const again = derived;
  assert.ok(again > once);
  h.service.board('ETHUSD', '5m');
  assert.equal(derived, again);
  await h.settle();
});

test('reading a replay on the main thread is timed and reported when slow', async () => {
  const warnings: string[] = [];
  const slow = harness(() => [[3, LONG]], { slowReadMs: -1, warn: (m) => warnings.push(m) });
  await slow.service.read('pulse-trend-radar', 'ETHUSD', '5m');
  assert.equal(warnings.length, 1);
  assert.match(
    warnings[0],
    /pulse-trend-radar ETHUSD 5m replay held the main thread for \d+ ms \(300 bars, 1 alerts/,
  );
  const quick = harness(() => [[3, LONG]], { warn: (m) => warnings.push(m) });
  await quick.service.read('pulse-trend-radar', 'ETHUSD', '5m');
  assert.equal(warnings.length, 1, 'a read under 50 ms is not reported');
});

test('board replays never enter the engine pool: a combined process runs them in the capped worker too', async () => {
  const job = { scannerId: 'x', bars: [] } as unknown as Omit<WorkerJob, 'id'>;
  for (const combined of [true, false]) {
    const seen: string[] = [];
    let made = 0,
      stopped = 0;
    const runner = lifecycleRunner({
      combined,
      engine: async (j) => (seen.push('engine'), answer(j)),
      pool: () => {
        made++;
        return {
          run: async (j: Omit<WorkerJob, 'id'>) => (seen.push('worker'), answer(j)),
          stop: async () => void stopped++,
        };
      },
    });
    await runner.run(job, true);
    await runner.run(job, false);
    await runner.run(job, true);
    // A chart's replay keeps its place behind the engine's scans in a combined process (decision 361).
    assert.deepEqual(seen, combined ? ['worker', 'engine', 'worker'] : ['worker', 'worker', 'worker']);
    assert.equal(made, 1, 'one disposable worker, reused');
    await runner.stop();
    assert.equal(stopped, 1);
  }
});

test('the board queue is bounded at 64 waiting; the excess stays pending for a later request', async () => {
  const { service, state, queue, settle } = harness(() => [], {}, true);
  for (const tf of ['1m', '3m', '5m', '15m', '30m']) service.board('ETHUSD', tf);
  assert.ok(RUNNABLE * 5 > 64);
  assert.equal(queue.back.size, 64);
  await settle();
  assert.equal(queue.back.size, 63);
  const board = service.board('ETHUSD', '30m');
  assert.equal(board.queue.waiting, 64, 'topped up to the bound, never past it');
  assert.equal(board.scripts.filter((s) => s.state === 'pending').length, RUNNABLE);
  assert.equal(state.jobs.length, 1);
  await service.close();
  assert.equal(queue.back.size, 0);
  state.gates.shift()!();
  await tick();
  assert.equal(service.board('ETHUSD', '5m').queue.waiting, 0, 'a closed service queues nothing');
});

test('an unlisted symbol costs one exchange lookup for the whole board, then answers 400', async () => {
  let lookups = 0;
  const { service, state, settle } = harness(() => [], {
    tickSize: async () => {
      lookups++;
      return undefined;
    },
  });
  assert.equal(service.board('NOPEUSD', '5m').scripts.length, 48);
  await settle();
  assert.equal(lookups, 1);
  assert.equal(state.jobs.length + state.candleReads, 0);
  assert.throws(
    () => service.board('NOPEUSD', '5m'),
    (e: Error) => status(e) === 400 && /Unknown symbol/.test(e.message),
  );
  for (const [symbol, tf, message] of [
    ['', '5m', /symbol/],
    ['eth usd', '5m', /symbol/],
    ['ETHUSD', '', /timeframe/],
    ['ETHUSD', '7m', /timeframe/],
    ['ETHUSD', 'constructor', /timeframe/],
  ] as const)
    assert.throws(
      () => service.board(symbol, tf),
      (e: Error) => status(e) === 400 && message.test(e.message),
    );
});

test('GET /api/chart/willy-board: session required, 400 for bad queries, 200 at once with the contract body', async (t) => {
  const { service, state, settle } = harness(() => [[3, LONG]], {}, true);
  state.only = new Set(['pulse-trend-radar', 'liquidity-trail-matrix-author-native']);
  const lane = new ReportLane();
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
    add(method: string, route: string, handler: ReturnType<typeof willyBoardRoute>): void;
    dispatch(req: http.IncomingMessage, res: http.ServerResponse): Promise<void>;
  };
  internals.add('GET', '/api/chart/willy-board', willyBoardRoute(service));
  const server = http.createServer((req, res) => void internals.dispatch(req, res));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    lane.close();
    server.close();
    await service.close();
    state.gates.splice(0).forEach((g) => g());
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/chart/willy-board`;
  const get = async (query: string) => {
    const r = await fetch(base + query);
    return { status: r.status, body: (await r.json()) as any };
  };
  assert.equal((await get('?symbol=ETHUSD&tf=5m')).status, 401);
  user = { username: 'viewer', role: 'viewer' };
  for (const query of ['', '?tf=5m', '?symbol=ETHUSD', '?symbol=ETHUSD&tf=2m', '?symbol=ethusd&tf=5m']) {
    const r = await get(query);
    assert.equal(r.status, 400, query);
    assert.equal(typeof r.body.error, 'string');
  }
  assert.equal(state.jobs.length, 0);
  // The response arrives while the only replay is still held: the handler never waits for the worker.
  const first = await get('?symbol=ETHUSD&tf=5m');
  assert.equal(first.status, 200);
  assert.deepEqual(Object.keys(first.body).sort(), ['at', 'queue', 'scripts', 'symbol', 'tf']);
  assert.deepEqual([first.body.symbol, first.body.tf, first.body.at], ['ETHUSD', '5m', CLOCK]);
  assert.equal(first.body.scripts.length, 48);
  assert.deepEqual(first.body.queue, { running: false, waiting: 2 });
  const by = (body: any, name: string) => body.scripts.find((s: any) => s.name === name);
  assert.equal(by(first.body, 'Pulse Trend Radar').state, 'pending');
  assert.equal(by(first.body, 'Liquidity Trail Matrix').state, 'pending');
  assert.equal(by(first.body, 'Meridian Flow').state, 'unsupported');
  assert.match(by(first.body, 'Meridian Flow').reason, /No registered scanner/);
  await settle();
  assert.equal(state.jobs.length, 1);
  assert.deepEqual((await get('?symbol=ETHUSD&tf=5m')).body.queue, { running: true, waiting: 1 });
  state.gates.shift()!();
  await tick();
  await settle();
  state.gates.shift()!();
  for (let i = 0; i < 20; i++) await tick();
  const done = await get('?symbol=ETHUSD&tf=5m');
  const pulse = by(done.body, 'Pulse Trend Radar');
  assert.deepEqual(
    [
      pulse.state,
      pulse.reader,
      pulse.scannerId,
      pulse.entries,
      pulse.bars,
      pulse.latest.side,
      pulse.latest.outcome,
    ],
    ['ready', 'configured', 'pulse-trend-radar', 1, 300, 'long', null],
  );
  assert.deepEqual(Object.keys(pulse.latest).sort(), [
    'label',
    'outcome',
    'price',
    'score',
    'side',
    'stop',
    'targets',
    'time',
  ]);
  assert.equal(by(done.body, 'Liquidity Trail Matrix').latest.outcome, 'open');
});

test(
  'the real Pulse Trend Radar source replays through its configured reading into contract-shaped signals',
  { timeout: 60000 },
  async (t) => {
    const id = 'pulse-trend-radar';
    assert.equal(willyNativeProfileId(id), null);
    assert.equal(
      WILLY_CONTRACTS.find((c) => (c.scannerIds as readonly string[]).includes(id))!.role,
      'Trade setup',
    );
    const source = fs.readFileSync(
      new URL('scripts/pine/qieolCzm-Pulse-Trend-Radar-WillyAlgoTrader.pine', root),
      'utf8',
    );
    const TF = 900_000,
      start = 1_700_000_000_000;
    // The same synthetic 15m series the Liquidity Trail Matrix replay test uses.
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
    const pool = new PinePool(1, 20000, (index) => processWorker(index, LIFECYCLE_WORKER_HEAP_MB));
    t.after(() => pool.stop());
    const service = new ScriptLifecycle({
      scanner: (x) => (x === id ? { patched: source, status: 'ok' } : undefined),
      config: () => ({ historyBars: 1000, scanners: specs }),
      tickSize: async () => 0.01,
      candles: async () => bars,
      run: (job) => pool.run(job),
      now: () => bars.at(-1)!.time + TF / 2,
      boardPauseMs: 0,
    });
    const body = await service.read(id, 'BTCUSD', '15m');
    assert.deepEqual(
      [body.status, body.reader, body.sourceScannerId, body.bars, body.from, body.through],
      ['ok', 'configured', id, 699, bars[0].time, bars.at(-2)!.time],
    );
    assert.deepEqual(body.trades, [], 'no lifecycle is folded for a configured reading');
    const signals = body.signals!;
    assert.ok(signals.length > 0 && signals.length <= 300, 'the fixture produces signals');
    assert.ok(
      signals.some((x) => x.kind === 'entry'),
      'including entries',
    );
    const opens = new Set(bars.slice(0, -1).map((b) => b.time));
    const price = (x: unknown) => x === null || (typeof x === 'number' && Number.isFinite(x) && x > 0);
    let last = 0;
    for (const x of signals) {
      assert.ok(x.kind === 'entry' || x.kind === 'exit');
      assert.ok(x.side === 'long' || x.side === 'short' || x.side === null);
      assert.ok(opens.has(x.time) && x.time >= last);
      last = x.time;
      assert.ok(price(x.price) && price(x.stop));
      assert.ok(Array.isArray(x.targets) && x.targets.every((n) => Number.isFinite(n) && n > 0));
      assert.ok(x.score === null || Number.isFinite(x.score));
      assert.equal(typeof x.label, 'string');
      assert.ok(x.kind === 'exit' ? typeof x.exitType === 'string' : x.exitType === null);
    }
    // The board row is built from the same replay, without running the script again.
    const pulse = row(service.board('BTCUSD', '15m'), 'Pulse Trend Radar');
    const entries = signals.filter((x) => x.kind === 'entry');
    const newest = entries.filter((x) => x.side).at(-1)!;
    assert.deepEqual(
      [pulse.state, pulse.reader, pulse.through, pulse.bars, pulse.entries],
      ['ready', 'configured', body.through, 699, entries.length],
    );
    assert.deepEqual(pulse.latest, {
      side: newest.side,
      time: newest.time,
      price: newest.price,
      stop: newest.stop,
      targets: newest.targets,
      score: newest.score,
      label: newest.label,
      outcome: null,
    });
  },
);
