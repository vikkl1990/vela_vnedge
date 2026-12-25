import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PinePool } from './pool.ts';
import { workerBudget } from './pool.ts';
import type { WorkerJob, WorkerResult } from './worker.ts';

class FakeWorker extends EventEmitter {
  jobs: WorkerJob[] = [];
  startedAt = new Map<string, number>();
  terminated = 0;
  postMessage(job: WorkerJob) {
    this.jobs.push(job);
    this.startedAt.set(job.scannerId, Date.now());
  }
  async terminate() {
    this.terminated++;
    return 1;
  }
  ready() {
    this.emit('message', { ready: true });
  }
  finish() {
    const job = this.jobs.at(-1)!;
    this.emit('message', { id: job.id, ok: true });
  }
}
const job: Omit<WorkerJob, 'id'> = {
  scannerId: 's',
  source: '',
  symbol: 'BTCUSD',
  tf: '1m',
  tickSize: 0.5,
  bars: [],
  tailBars: 1,
  plotTail: 1,
};

test('pre-close drain leaves eight workers for a live burst rather than two, without cancelling research', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 900000 - 16000 });
  const sets = [false, true].map((guard) => {
    const workers: FakeWorker[] = [];
    const pool = new PinePool(8, 90000, () => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    });
    if (guard) pool.setLivePeriods(() => [900000]);
    for (const w of workers) w.ready();
    for (let i = 0; i < 12; i++) void pool.run({ ...job, scannerId: `background-${i}` });
    return { pool, workers };
  });
  t.after(async () => {
    for (const x of sets) await x.pool.stop();
  });
  assert.deepEqual(
    sets.map((x) => x.pool.stats.busy),
    [6, 6],
  );
  t.mock.timers.tick(2000);
  for (const x of sets) for (const w of x.workers.slice(0, 6)) w.finish();
  assert.deepEqual(
    sets.map((x) => x.pool.stats.busy),
    [6, 0],
  );
  t.mock.timers.tick(15000);
  for (const x of sets)
    for (let i = 0; i < 10; i++)
      void x.pool.run({ ...job, scannerId: `live-${i}` }, { priority: 'live', rank: 900 });
  assert.deepEqual(
    sets.map((x) => x.workers.filter((w) => w.jobs.at(-1)?.scannerId.startsWith('live-')).length),
    [2, 8],
  );
  const close = Date.now();
  for (let wave = 0; wave < 5; wave++) {
    t.mock.timers.tick(500);
    for (const x of sets)
      for (const w of x.workers) if (w.jobs.at(-1)?.scannerId.startsWith('live-')) w.finish();
  }
  assert.deepEqual(
    sets.map((x) =>
      Math.max(
        ...x.workers.flatMap((w) =>
          [...w.startedAt].filter(([id]) => id.startsWith('live-')).map(([, at]) => at - close),
        ),
      ),
    ),
    [2000, 500],
  );
  assert.ok(sets.every((x) => x.workers.every((w) => w.terminated === 0)));
  assert.deepEqual(
    sets.map((x) => x.pool.stats.reserved),
    [2, 2],
  );
});
test('quiet window does not block live or mirror work, wakes research without another event and stops cleanly', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 890000 });
  const workers: FakeWorker[] = [];
  const pool = new PinePool(8, 90000, () => {
    const w = new FakeWorker();
    workers.push(w);
    return w;
  });
  t.after(() => pool.stop());
  pool.setLivePeriods(() => [900000]);
  for (const w of workers) w.ready();
  const bg = pool.run({ ...job, scannerId: 'research' });
  assert.equal(pool.stats.busy, 0);
  const live = pool.run({ ...job, scannerId: 'live' }, { priority: 'live' });
  const mirror = pool.run({ ...job, scannerId: 'mirror' }, { priority: 'mirror' });
  assert.equal(pool.stats.busy, 2);
  workers[0].finish();
  workers[1].finish();
  await Promise.all([live, mirror]);
  assert.equal(pool.stats.busy, 0);
  t.mock.timers.tick(15002);
  assert.equal(pool.stats.busy, 1);
  workers[0].finish();
  await bg;
  pool.setLivePeriods(() => [60000]);
  t.mock.timers.tick(45000);
  const pending = pool.run({ ...job, scannerId: 'stop' });
  await pool.stop();
  await pending;
  const n = workers.reduce((n, w) => n + w.jobs.length, 0);
  t.mock.timers.tick(60000);
  assert.equal(
    workers.reduce((n, w) => n + w.jobs.length, 0),
    n,
  );
});
function setup() {
  const workers: FakeWorker[] = [];
  const pool = new PinePool(1, 100, () => {
    const w = new FakeWorker();
    workers.push(w);
    return w;
  });
  return { pool, workers };
}

test('crash plus exit creates one replacement and preserves queued jobs', async (t) => {
  const { pool, workers } = setup();
  t.after(() => pool.stop());
  const first = pool.run(job),
    second = pool.run(job);
  assert.equal(workers[0].jobs.length, 0, 'waits for readiness');
  workers[0].ready();
  workers[0].emit('error', new Error('crash'));
  assert.equal((await first).ok, false);
  assert.equal(workers.length, 1, 'replacement waits for exit');
  workers[0].emit('exit', 1);
  workers[0].emit('exit', 1);
  assert.equal(workers.length, 2);
  workers[1].ready();
  workers[1].finish();
  assert.equal((await second).ok, true);
  assert.equal(pool.stats.queued, 0);
});

test('timeout retires slot until exit and cannot spawn twice', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1_000 });
  const { pool, workers } = setup();
  t.after(() => pool.stop());
  workers[0].ready();
  const first = pool.run(job);
  t.mock.timers.tick(5_001);
  assert.match((await first).error!, /timeout/);
  const second = pool.run(job);
  assert.equal(workers[0].jobs.length, 1, 'retired worker receives no new work');
  workers[0].emit('exit', 1);
  assert.equal(workers.length, 2);
  workers[1].ready();
  workers[1].finish();
  assert.equal((await second).ok, true);
});

test('unexpected clean exit settles busy work; stop settles all pending work without respawn', async () => {
  const { pool, workers } = setup();
  workers[0].ready();
  const first = pool.run(job);
  workers[0].emit('exit', 0);
  assert.equal((await first).ok, false);
  workers[1].ready();
  const busy = pool.run(job),
    queued = pool.run(job);
  await pool.stop();
  for (const result of await Promise.all([busy, queued, pool.run(job)]))
    assert.match(result.error!, /stopped/);
  workers[1].emit('exit', 1);
  assert.equal(workers.length, 2);
});

test('real worker becomes ready and executes a Pine job', { timeout: 30_000 }, async (t) => {
  const pool = new PinePool(1, 20_000);
  t.after(() => pool.stop());
  const result = await pool.run({
    ...job,
    source: '//@version=5\nindicator("Smoke")\nplot(close)',
    bars: Array.from({ length: 60 }, (_, i) => ({
      time: i * 60_000,
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volume: 10,
    })),
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.bars, 60);
});

test('live jobs dispatch before queued background work', async (t) => {
  const { pool, workers } = setup();
  t.after(() => pool.stop());
  const bg1 = pool.run({ ...job, scannerId: 'bg1' }),
    bg2 = pool.run({ ...job, scannerId: 'bg2' });
  const live = pool.run({ ...job, scannerId: 'live' }, { priority: 'live' });
  assert.equal(pool.stats.queuedLive, 1);
  workers[0].ready();
  assert.equal(
    workers[0].jobs[0].scannerId,
    'live',
    'the live job overtakes background work queued before it',
  );
  workers[0].finish();
  assert.equal((await live).ok, true);
  workers[0].finish();
  workers[0].finish();
  assert.deepEqual(
    workers[0].jobs.map((j) => j.scannerId),
    ['live', 'bg1', 'bg2'],
  );
  await Promise.all([bg1, bg2]);
});

test('decision 268: a higher-ranked live job overtakes queued lower-ranked ones; equal ranks keep arrival order', async (t) => {
  const { pool, workers } = setup();
  t.after(() => pool.stop());
  const run = (id: string, rank?: number) =>
    pool.run({ ...job, scannerId: id }, { priority: 'live', ...(rank === undefined ? {} : { rank }) });
  // a bar close queues every timeframe that ended at that instant, the shortest first: 15m, 15m, 1h, unranked, 4h, 1h
  const all = [
    run('a15', 900),
    run('b15', 900),
    run('c1h', 3600),
    run('plain'),
    run('d4h', 14400),
    run('e1h', 3600),
  ];
  workers[0].ready();
  for (let i = 0; i < 6; i++) workers[0].finish();
  await Promise.all(all);
  assert.deepEqual(
    workers[0].jobs.map((j) => j.scannerId),
    ['d4h', 'c1h', 'e1h', 'a15', 'b15', 'plain'],
  );
});

test('decision 268: rank does not lift a live job past its deadline, nor past the mirror and background queues', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1_000 });
  const { pool, workers } = setup();
  t.after(() => pool.stop());
  const bg = pool.run({ ...job, scannerId: 'bg' });
  const mirror = pool.run({ ...job, scannerId: 'mirror' }, { priority: 'mirror' });
  const old = pool.run({ ...job, scannerId: 'old4h' }, { priority: 'live', rank: 14400, deadlineMs: 5_000 });
  t.mock.timers.tick(6_000);
  const fresh = pool.run({ ...job, scannerId: 'fresh15m' }, { priority: 'live', rank: 900 });
  workers[0].ready();
  assert.equal((await old).ok, false, 'the old job was dropped, not run late');
  assert.equal(workers[0].jobs[0].scannerId, 'fresh15m', 'live still precedes mirror and background');
  workers[0].finish();
  workers[0].finish();
  workers[0].finish();
  await Promise.all([bg, mirror, fresh]);
  assert.deepEqual(
    workers[0].jobs.map((j) => j.scannerId),
    ['fresh15m', 'mirror', 'bg'],
  );
});

test('a live job that waited past its deadline is dropped, not run late', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1_000 });
  const { pool, workers } = setup();
  t.after(() => pool.stop());
  const live = pool.run(job, { priority: 'live' });
  t.mock.timers.tick(241_000);
  workers[0].ready();
  const r = await live;
  assert.equal(r.ok, false);
  assert.match(r.error ?? '', /expired/);
  assert.equal(workers[0].jobs.length, 0);
  assert.equal(pool.stats.expiredLive, 1);
});

test('mirror ranking serves account exits and eligible copies before shadow positions across symbols', async (t) => {
  const { pool, workers } = setup();
  t.after(() => pool.stop());
  const jobs: Array<[string, 'live' | 'mirror' | 'shadow' | 'background', number?]> = [
    ['research', 'background'],
    ['shadow-scan', 'shadow'],
    ['shadow-held-a', 'mirror', 1],
    ['copy-a', 'mirror', 2],
    ['shadow-held-b', 'mirror', 1],
    ['copy-b', 'mirror', 2],
    ['account-exit', 'mirror', 3],
    ['account-direct', 'live'],
  ];
  const pending = jobs.map(([id, priority, rank]) =>
    pool.run({ ...job, scannerId: id, symbol: id.toUpperCase() }, { priority, rank }),
  );
  workers[0].ready();
  for (const _ of jobs) workers[0].finish();
  assert.deepEqual(
    workers[0].jobs.map((j) => j.scannerId),
    [
      'account-direct',
      'account-exit',
      'copy-a',
      'copy-b',
      'shadow-held-a',
      'shadow-held-b',
      'shadow-scan',
      'research',
    ],
  );
  assert.ok(
    (await Promise.all(pending)).every((r) => r.ok),
    'all shadow exits still run',
  );
});

test('a ranked mirror job cannot survive its original freshness deadline', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1_000 });
  const { pool, workers } = setup();
  t.after(() => pool.stop());
  const stale = pool.run(
    { ...job, scannerId: 'old-copy' },
    { priority: 'mirror', rank: 3, deadlineMs: 1_000 },
  );
  t.mock.timers.tick(2_000);
  const fresh = pool.run(
    { ...job, scannerId: 'fresh-held' },
    { priority: 'mirror', rank: 1, deadlineMs: 1_000 },
  );
  workers[0].ready();
  workers[0].finish();
  assert.equal((await stale).ok, false);
  assert.equal((await fresh).ok, true);
  assert.deepEqual(
    workers[0].jobs.map((j) => j.scannerId),
    ['fresh-held'],
  );
  assert.equal(pool.stats.expiredMirror, 1);
});

test('background work never takes the reserved workers', async (t) => {
  const workers: FakeWorker[] = [];
  const pool = new PinePool(4, 100, () => {
    const w = new FakeWorker();
    workers.push(w);
    return w;
  });
  t.after(() => pool.stop());
  assert.equal(pool.reserved, 1, 'a quarter of four workers, at least one');
  for (const w of workers) w.ready();

  const dispatched = () => workers.reduce((n, w) => n + w.jobs.length, 0);
  for (let i = 0; i < 12; i++) void pool.run(job);
  assert.equal(dispatched(), 3, 'three of four workers on background work; one stays free for a bar close');

  // a live job takes the reserved worker immediately, without waiting for background work to finish
  void pool.run(job, { priority: 'live' });
  assert.equal(dispatched(), 4);

  workers.find((w) => w.jobs.length)!.finish();
  await new Promise((r) => setImmediate(r));
  assert.equal(dispatched(), 5, 'the freed worker picks up the next background job');
});

test('a background job whose deadline passes while queued is dropped unrun', async (t) => {
  const workers: FakeWorker[] = [];
  const pool = new PinePool(2, 100, () => {
    const w = new FakeWorker();
    workers.push(w);
    return w;
  });
  t.after(() => pool.stop());
  for (const w of workers) w.ready();

  void pool.run(job);
  void pool.run(job); // both workers busy, so the next job waits
  const late = pool.run(job, { deadlineMs: 1 });
  const before = workers.reduce((n, w) => n + w.jobs.length, 0);
  await new Promise((r) => setTimeout(r, 10));
  workers.find((w) => w.jobs.length)!.finish(); // pumps the queue after the deadline passed

  const r = await late;
  assert.equal(r.ok, false);
  assert.match(String((r as any).error), /too late to be useful/);
  assert.equal(
    workers.reduce((n, w) => n + w.jobs.length, 0),
    before,
    'it never reached a worker',
  );
  assert.equal(pool.stats.expiredBackground, 1);
});

test('a worker is recycled after maxRuns jobs: terminated once, replaced on exit, the next job runs on the replacement', async () => {
  const workers: FakeWorker[] = [];
  const pool = new PinePool(
    1,
    100,
    () => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    },
    3,
  );
  workers[0].ready();
  for (let i = 0; i < 3; i++) {
    const p = pool.run({ ...job });
    await Promise.resolve();
    workers[0].finish();
    await p;
  }
  assert.equal(workers[0].terminated, 1, 'retired after the third job');
  assert.equal(pool.stats.recycled, 1);
  workers[0].emit('exit', 0);
  assert.equal(workers.length, 2, 'the exit spawned a replacement');
  workers[1].ready();
  const p4 = pool.run({ ...job });
  await Promise.resolve();
  assert.equal(workers[1].jobs.length, 1, 'the fourth job went to the new worker');
  workers[1].finish();
  await p4;
  await pool.stop();
});

test('decision 78: the worker count fits 60% of the memory limit at the heap cap', () => {
  const G = 1_073_741_824;
  assert.deepEqual(workerBudget(10 * G, 1024, 8), { workers: 6, heapMb: 1024, limitMb: 10240 }); // the VM: 10 GB cgroup, 8 cores
  assert.equal(workerBudget(4 * G, 1024, 8).workers, 2, 'never fewer than two');
  assert.equal(workerBudget(64 * G, 1024, 4).workers, 4, 'never more than the cores');
  assert.equal(workerBudget(64 * G, 1024, 32).workers, 12, 'capped at twelve');
  assert.equal(
    workerBudget(10 * G, 1536, 8).workers,
    4,
    'a bigger heap means fewer workers, not a bigger sum',
  );
});

test('memory watchdog: aggregate pressure with one busy worker retires it without blaming its script', async (t) => {
  const { pool, workers } = setup();
  t.after(() => pool.stop());
  pool.memoryGuardBytes = 1000;
  let rss = 500;
  pool.rssReader = () => rss;
  const p = pool.run(job);
  workers[0].ready();
  pool.reapMemory();
  assert.equal(workers[0].terminated, 0, 'under the guard nothing happens');
  rss = 5000;
  pool.reapMemory();
  const r = await p;
  assert.equal(r.ok, false);
  assert.match(r.error ?? '', /^memory-shared: resident 0 MB over the guard/);
  const { ScriptHealth } = await import('../scanners/health.ts');
  const { Db } = await import('../db.ts');
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const health = new ScriptHealth(db);
  assert.equal(health.record('s', r.error), false);
  assert.equal(health.isQuarantined('s'), false);
  assert.equal(workers[0].terminated, 1);
  assert.equal(pool.memoryRetirements, 1);
  rss = 500;
  pool.reapMemory();
  assert.equal(pool.memoryRetirements, 1, 'idle: no further retirements');
});

test('decision 140: a guard kill with several runs in progress is shared and quarantines nobody', async (t) => {
  const workers: FakeWorker[] = [];
  const pool = new PinePool(2, 100, () => {
    const w = new FakeWorker();
    workers.push(w);
    return w;
  });
  t.after(() => pool.stop());
  pool.memoryGuardBytes = 1000;
  pool.rssReader = () => 5000;
  const a = pool.run(job),
    b = pool.run({ ...job, scannerId: 'other' });
  for (const w of workers) w.ready();
  assert.equal(workers.length, 2, 'two workers, both busy');
  pool.reapMemory();
  const [ra, rb] = await Promise.all([a, b]);
  assert.match(ra.error ?? '', /^memory-shared: resident 0 MB over the guard with 2 runs in progress/);
  assert.match(rb.error ?? '', /^memory-shared: /);
  const { ScriptHealth } = await import('../scanners/health.ts');
  const { Db } = await import('../db.ts');
  const h = new ScriptHealth(new Db(':memory:'));
  assert.equal(
    h.record('s', 'memory-shared: resident 6678 MB over the guard with 6 runs in progress'),
    false,
  );
  assert.equal(h.isQuarantined('s'), false, 'a shared kill quarantines nobody');
  assert.equal(
    h.record('s', 'memory: resident 6678 MB over the guard while it ran'),
    true,
    'explicit attributed memory verdicts remain supported',
  );
});

test(
  'a process worker becomes ready, runs a Pine job, and dies at once when retired',
  { timeout: 30_000 },
  async (t) => {
    const { processWorker } = await import('./pool.ts');
    const pool = new PinePool(1, 20_000, processWorker);
    t.after(() => pool.stop());
    const result = await pool.run({
      ...job,
      source: '//@version=5\nindicator("Smoke")\nplot(close)',
      bars: Array.from({ length: 60 }, (_, i) => ({
        time: i * 60_000,
        open: 100,
        high: 101,
        low: 99,
        close: 100,
        volume: 10,
      })),
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.bars, 60);
    const before = pool.stats.recycled;
    assert.ok(pool.recycleAll() >= 1, 'the busy-free worker is recycled');
    const again = await pool.run({
      ...job,
      source: '//@version=5\nindicator("Smoke")\nplot(close)',
      bars: Array.from({ length: 30 }, (_, i) => ({
        time: i * 60_000,
        open: 100,
        high: 101,
        low: 99,
        close: 100,
        volume: 10,
      })),
    });
    assert.equal(again.ok, true, again.error);
    assert.ok(pool.stats.recycled > before);
  },
);

test('decision 165: queued work runs live first, then mirror, then background; mirror is not counted as live', async (t) => {
  const { pool, workers } = setup();
  t.after(() => pool.stop());
  workers[0].ready();
  void pool.run({ ...job, scannerId: 'busy' }); // occupies the only worker
  const order: string[] = [];
  const run = (id: string, priority: 'live' | 'mirror' | 'background') =>
    pool.run({ ...job, scannerId: id }, { priority }).then(() => order.push(id));
  const all = [
    run('bg', 'background'),
    run('mirror-1', 'mirror'),
    run('live-1', 'live'),
    run('mirror-2', 'mirror'),
    run('live-2', 'live'),
  ];
  assert.equal(pool.stats.queuedLive, 2, 'the live backlog guard sees only live work');
  assert.equal(pool.stats.queuedMirror, 2);
  for (let i = 0; i < 6; i++) {
    workers[0].finish();
    await new Promise((r) => setImmediate(r));
  }
  await Promise.all(all);
  assert.deepEqual(order, ['live-1', 'live-2', 'mirror-1', 'mirror-2', 'bg']);
});

test('fresh shadow scans beat research while preserving reserved account capacity', () => {
  const { pool, workers } = setup();
  void pool.run({ ...job, scannerId: 'research' });
  void pool.run({ ...job, scannerId: 'shadow' }, { priority: 'shadow' });
  void pool.run({ ...job, scannerId: 'live' }, { priority: 'live' });
  workers[0].ready();
  assert.equal(workers[0].jobs[0].scannerId, 'live');
  workers[0].finish();
  assert.equal(workers[0].jobs[1].scannerId, 'shadow');
  workers[0].finish();
  assert.equal(workers[0].jobs[2].scannerId, 'research');
  workers[0].finish();
  void pool.stop();
});

test('footprint data waits outside workers and settlement time counts toward the deadline', async (t) => {
  const { pool, workers } = setup();
  t.after(() => pool.stop());
  workers[0].ready();
  let release!: (value: []) => void;
  pool.footprintLoader = () =>
    new Promise<[]>((resolve) => {
      release = resolve;
    });
  const waiting = pool.run({ ...job, source: 'request.footprint(1)' }, { priority: 'live', deadlineMs: 1 });
  const ordinary = pool.run(job);
  assert.equal(workers[0].jobs.length, 1, 'ordinary scans run while the footprint settles');
  workers[0].finish();
  await ordinary;
  await new Promise((resolve) => setTimeout(resolve, 10));
  release([]);
  assert.match((await waiting).error!, /expired/);
  assert.equal(workers[0].jobs.length, 1, 'expired footprint job never reaches a worker');
});

test('learned long live scans start earlier only among peers at the same close', async (t) => {
  const { pool, workers } = setup();
  t.after(() => pool.stop());
  const w = workers[0];
  w.ready();
  const run = (scannerId: string, time: number, rank = 900) =>
    pool.run(
      { ...job, scannerId, bars: [{ time, open: 1, high: 1, low: 1, close: 1, volume: 1 }] },
      { priority: 'live', rank },
    );
  const first = run('slow', 1);
  w.emit('message', { id: w.jobs[0].id, ok: true, ms: 4400 });
  await first;
  const all = [run('busy', 2), run('older', 2), run('short', 3), run('slow', 3), run('higher', 3, 3600)];
  for (let i = 0; i < 5; i++) w.finish();
  await Promise.all(all);
  assert.deepEqual(
    w.jobs.map((j) => j.scannerId),
    ['slow', 'busy', 'higher', 'older', 'slow', 'short'],
  );
});

test('early shadow mirror arrivals leave room for account jobs at the hourly close', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 3600000 - 2000 });
  const { pool, workers } = setup();
  t.after(() => pool.stop());
  pool.setLivePeriods(() => [3600000]);
  workers[0].ready();
  const run = (scannerId: string, priority: 'live' | 'mirror', rank: number) =>
    pool.run({ ...job, scannerId }, { priority, rank });
  const shadow = run('shadow-held', 'mirror', 1);
  assert.equal(workers[0].jobs.length, 0);
  const exit = run('account-exit', 'mirror', 3);
  workers[0].finish();
  await exit;
  const live = run('account', 'live', 3600);
  workers[0].finish();
  await live;
  t.mock.timers.tick(7001);
  workers[0].finish();
  await shadow;
  assert.deepEqual(
    workers[0].jobs.map((j) => j.scannerId),
    ['account-exit', 'account', 'shadow-held'],
  );
});

test('an hourly burst can run a short peer while half the pool is serving long live jobs', async (t) => {
  const ws: FakeWorker[] = [];
  const pool = new PinePool(2, 90000, () => {
    const w = new FakeWorker();
    ws.push(w);
    return w;
  });
  t.after(() => pool.stop());
  for (const w of ws) w.ready();
  const run = (scannerId: string, time: number) =>
    pool.run(
      { ...job, scannerId, bars: [{ time, open: 1, high: 1, low: 1, close: 1, volume: 1 }] },
      { priority: 'live', rank: 3600 },
    );
  const training = [run('slowA', 0), run('slowB', 0)];
  for (const w of ws) w.emit('message', { id: w.jobs[0].id, ok: true, ms: 4000 });
  await Promise.all(training);
  const work = [run('slowA', 1), run('busy', 1), run('slowB', 1), run('short', 1)];
  ws[1].finish();
  assert.equal(ws[1].jobs.at(-1)?.scannerId, 'short');
  ws[1].finish();
  ws[0].finish();
  ws[1].finish();
  await Promise.all(work);
});

test('ETH closes reserve first picks for exposed and 1m scans, then drain longer frames without a new tick', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1800000 });
  const workers: FakeWorker[] = [];
  const pool = new PinePool(2, 90000, () => {
    const w = new FakeWorker();
    workers.push(w);
    return w;
  });
  t.after(() => pool.stop());
  workers.forEach((w) => w.ready());
  const started: Array<[string, number]> = [];
  const run = (scannerId: string, tf: string, exposed = false, at = 1800000) =>
    pool.run(
      { ...job, scannerId, symbol: 'ETHUSD', tf },
      {
        priority: 'live',
        rank: parseInt(tf) * 60,
        ethClose: { at, exposed },
        dispatched: (ms) => started.push([scannerId, ms]),
      },
    );
  const work = [run('slow', '30m'), run('slow2', '15m')];
  t.mock.timers.tick(20);
  work.push(run('open', '5m', true));
  t.mock.timers.tick(40);
  work.push(run('fast', '1m'));
  assert.deepEqual(started, [
    ['open', 0],
    ['fast', 0],
  ]);
  workers.forEach((w) => w.finish());
  t.mock.timers.tick(60);
  assert.deepEqual(started.slice(2), [
    ['slow', 120],
    ['slow2', 120],
  ]);
  work.push(run('older', '15m'), run('newer', '1m', true, 1860000));
  workers.forEach((w) => w.finish());
  assert.deepEqual(
    started.slice(4).map((r) => r[0]),
    ['older', 'newer'],
  );
  workers.forEach((w) => w.finish());
  assert.ok((await Promise.all(work)).every((r) => r.ok));
});

function sharedClose(t: import('node:test').TestContext, size: number) {
  const at = 1800000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: at });
  const workers: FakeWorker[] = [];
  const pool = new PinePool(
    size,
    90000,
    () => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    },
    100,
  );
  t.after(() => pool.stop());
  workers.forEach((w) => w.ready());
  const starts: Array<{ tf: string; scannerId: string; ms: number }> = [];
  const run = (tf: string, scannerId: string, exposed = false, deadlineMs?: number, close = at) =>
    pool.run(
      { ...job, symbol: 'ETHUSD', scannerId, tf },
      {
        priority: 'live',
        ethClose: { at: close, exposed },
        dispatched: (ms) => starts.push({ tf, scannerId, ms }),
        deadlineMs,
      },
    );
  return { workers, starts, run, at };
}

test('all five ETH frames get workers before any completion even when the 66 scans arrive in bursts', async (t) => {
  const { workers, starts, run } = sharedClose(t, 8);
  const work = [];
  // First arrivals relative to 1m on the 22:30 IST close. No worker finishes during admission.
  const arrivals = [
    ['1m', 0, 12],
    ['3m', 29, 12],
    ['30m', 42, 6],
    ['5m', 47, 12],
    ['15m', 246, 24],
  ] as const;
  let elapsed = 0;
  for (const [tf, delay, count] of arrivals) {
    t.mock.timers.tick(delay - elapsed);
    elapsed = delay;
    for (let i = 0; i < count; i++) work.push(run(tf, 'scanner' + i, i === count - 1));
    await Promise.resolve();
    assert.deepEqual(
      starts.find((s) => s.tf === tf),
      { tf, scannerId: 'scanner' + (count - 1), ms: 0 },
    );
  }
  assert.equal(starts.length, 8);
  assert.equal(new Set(workers.map((w) => w.jobs[0].tf)).size, 5);
  for (let i = 0; i < 9; i++) workers.forEach((w) => w.finish());
  assert.equal(starts.length, 66);
  assert.equal(new Set(starts.map((s) => s.tf + '/' + s.scannerId)).size, 66);
  assert.ok((await Promise.all(work)).every((r) => r.ok));
});

test('ETH reserves only due frames and releases absent ones on the timer without reviving expired work', async (t) => {
  const { workers, starts, run, at } = sharedClose(t, 5);
  // Three minutes after the half hour only the 1m and 3m candles close.
  t.mock.timers.tick(180000);
  const work = Array.from({ length: 6 }, (_, i) =>
    run('1m', String(i), false, i === 4 ? 50 : undefined, at + 180000),
  );
  await Promise.resolve();
  assert.equal(starts.length, 4);
  t.mock.timers.tick(399);
  assert.equal(starts.length, 4);
  t.mock.timers.tick(1);
  assert.deepEqual(starts.at(-1), { tf: '1m', scannerId: '5', ms: 400 });
  assert.match((await work[4]).error!, /expired/);
  workers.forEach((w) => w.finish());
  await Promise.all(work);
});

test('ETH rotates through unseen frames on a constrained pool and gives a late candle the next free slot', async (t) => {
  const { workers, starts, run } = sharedClose(t, 2);
  const work = ['1m', '3m', '5m', '15m'].flatMap((tf) => [run(tf, 'a'), run(tf, 'b')]);
  t.mock.timers.tick(500);
  workers.forEach((w) => w.finish());
  assert.equal(new Set(starts.slice(0, 4).map((s) => s.tf)).size, 4);
  work.push(run('30m', 'late'));
  workers[0].finish();
  assert.equal(starts[4].tf, '30m');
  for (let i = 0; i < 3; i++) workers.forEach((w) => w.finish());
  assert.ok((await Promise.all(work)).every((r) => r.ok));
});

test('a busy 15m close reserves no slot for 30m and never delays a single-frame minute', async (t) => {
  const { workers, starts, run, at } = sharedClose(t, 5);
  const work = ['15m', '1m', '3m', '5m', '15m'].map((tf, i) =>
    run(tf, String(i), false, undefined, at + 900000),
  );
  await Promise.resolve();
  assert.equal(starts.length, 5);
  workers.forEach((w) => w.finish());
  await Promise.all(work);
  const minute = workers.map((_, i) => run('1m', String(i), false, undefined, at + 960000));
  assert.equal(starts.length, 10);
  workers.forEach((w) => w.finish());
  await Promise.all(minute);
});

test('ETH reuses an available warm worker but never waits for a busy worker', async (t) => {
  const workers: FakeWorker[] = [];
  const pool = new PinePool(2, 90000, () => {
    const w = new FakeWorker();
    workers.push(w);
    return w;
  });
  t.after(() => pool.stop());
  workers.forEach((w) => w.ready());
  const run = (scannerId: string, tf: string) =>
    pool.run(
      { ...job, scannerId, symbol: 'ETHUSD', tf },
      { priority: 'live', rank: 60, ethClose: { at: 1800000, exposed: true } },
    );
  const jobs = [run('first', '1m'), run('strat', '1m')];
  workers.forEach((w) => w.finish());
  await Promise.all(jobs);
  const next = [run('strat', '5m'), run('strat', '3m')];
  assert.equal(workers[1].jobs.at(-1)?.tf, '5m');
  assert.equal(workers[0].jobs.at(-1)?.tf, '3m');
  workers.forEach((w) => w.finish());
  await Promise.all(next);
});

test('only idle ETH workers approaching the cap rotate before half-hour; source preparation is bounded and never counts as a scan', async (t) => {
  const at = 1800000 - 60000;
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: at });
  const workers: FakeWorker[] = [];
  const payloads: unknown[] = [];
  const pool = new PinePool(
    4,
    90000,
    (_i, _heapMb, warm) => {
      const w = new FakeWorker();
      workers.push(w);
      payloads.push(warm);
      return w;
    },
    12,
  );
  t.after(() => pool.stop());
  pool.rssReader = () => pool.memoryGuardBytes;
  workers.forEach((w) => w.ready());
  const run = (i: number) =>
    pool.run(
      { ...job, scannerId: 'id' + i, symbol: 'ETHUSD', source: 'script' + i, inputs: { test: i } },
      { priority: 'live', ethClose: { at, exposed: true } },
    );
  const finish = (w: FakeWorker, ms: number) => w.emit('message', { id: w.jobs.at(-1)!.id, ok: true, ms });
  for (let i = 0; i < 6; i++) {
    const assigned = run(i);
    finish(workers[0], i + 1);
    assert.ok((await assigned).ok);
  }
  t.mock.timers.tick(18000);
  assert.equal(pool.recycled, 0, 'no precompilation under memory pressure');
  pool.rssReader = () => 1;
  const inFlight = run(6);
  t.mock.timers.tick(2000);
  assert.equal(pool.recycled, 0, 'no rotation while the pool is busy');
  finish(workers[0], 7);
  assert.ok((await inFlight).ok);
  t.mock.timers.tick(1000);
  assert.equal(pool.recycled, 1);
  assert.equal(workers[0].terminated, 1);
  workers[0].emit('exit', 0);
  assert.deepEqual(
    payloads[4],
    [6, 5, 4, 3].map((i) => ({
      scannerId: 'id' + i,
      source: 'script' + i,
      inputs: { test: i },
      symbol: 'ETHUSD',
    })),
  );
  assert.equal(workers[4].jobs.length, 0);
  t.mock.timers.tick(5000);
  assert.equal(workers[4].terminated, 1, 'a stuck preparation is retired');
  workers[4].emit('exit', 1);
  assert.equal(payloads[5], undefined, 'the replacement starts cold');
  workers[5].ready();
  t.mock.timers.tick(20000);
  for (let i = 0; i < 6; i++) {
    const assigned = run(i);
    finish(workers[5], i + 1);
    await assigned;
  }
  t.mock.timers.tick(10000);
  assert.equal(pool.recycled, 1, 'no optional recycling near the bar boundary');
});

import { ethBurstBudget } from './pool.ts';
test('ETH Paper uses the burst lanes only on busy closes within the original aggregate heap bound', async (t) => {
  const at = 1800000;
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: at });
  const burst = ethBurstBudget(8, 1024, 8, 10 * 1024 ** 3)!;
  assert.equal(ethBurstBudget(8, 1024, 8, 8 * 1024 ** 3), undefined);
  assert.equal(ethBurstBudget(8, 1024, 4, 10 * 1024 ** 3), undefined);
  assert.equal(ethBurstBudget(6, 1024, 8, 10 * 1024 ** 3), undefined);
  assert.ok(burst.size * burst.heapMb <= 8192);
  const workers: FakeWorker[] = [];
  const pool = new PinePool(
    burst.size,
    90000,
    (_index, heap) => {
      assert.equal(heap, burst.heapMb);
      const w = new FakeWorker();
      workers.push(w);
      return w;
    },
    100,
    { ...burst, programs: () => [] },
  );
  t.after(() => pool.stop());
  workers.forEach((w) => w.ready());
  const run = (i: number, close = at) =>
    pool.run(
      {
        ...job,
        symbol: 'ETHUSD',
        tf: close === at ? ['1m', '3m', '5m', '15m', '30m'][i % 5] : '1m',
        scannerId: 'scan' + i,
      },
      { priority: 'live', ethClose: { at: close, exposed: i < 5 } },
    );
  const wave = Array.from({ length: 66 }, (_, i) => run(i));
  await Promise.resolve();
  assert.equal(workers.filter((w) => w.jobs.length === 1).length, 12);
  assert.equal(new Set(workers.map((w) => w.jobs[0].tf)).size, 5);
  for (let n = 0; n < 6; n++) workers.forEach((w) => w.finish());
  assert.equal((await Promise.all(wave)).length, 66);
  const old = workers.slice(8).map((w) => w.jobs.length);
  t.mock.timers.tick(60000);
  const ordinary = Array.from({ length: 12 }, (_, i) => run(i, at + 60000));
  await Promise.resolve();
  assert.deepEqual(
    workers.slice(8).map((w) => w.jobs.length),
    old,
  );
  for (let n = 0; n < 2; n++) workers.forEach((w) => w.finish());
  await Promise.all(ordinary);
});

test('a staggered 3m arrival keeps a real base slot when quarterly workers are idle', async (t) => {
  const at = 1800000 + 180000;
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: at });
  const burst = ethBurstBudget(8, 1024, 8, 10 * 1024 ** 3)!;
  const workers: FakeWorker[] = [];
  const pool = new PinePool(
    burst.size,
    90000,
    () => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    },
    100,
    { ...burst, programs: () => [] },
  );
  t.after(() => pool.stop());
  workers.forEach((w) => w.ready());
  const run = (tf: string, i: number) =>
    pool.run(
      { ...job, symbol: 'ETHUSD', tf, scannerId: 'scan' + i },
      { priority: 'live', ethClose: { at, exposed: false } },
    );
  const wave = Array.from({ length: 12 }, (_, i) => run('1m', i));
  await Promise.resolve();
  assert.equal(workers.filter((w) => w.jobs.length).length, 7);
  t.mock.timers.tick(120);
  wave.push(run('3m', 12));
  await Promise.resolve();
  assert.ok(workers.slice(0, 8).some((w) => w.jobs[0]?.tf === '3m'));
  assert.ok(workers.slice(8).every((w) => !w.jobs.length));
  for (let n = 0; n < 2; n++) workers.slice(0, 8).forEach((w) => w.finish());
  await Promise.all(wave);
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PINE_DIR } from '../config.ts';
import { applyPatches } from './patches.ts';

test('shared ETH closes stagger eligible prefix requests across frames and immediately refill a free slot', async (t) => {
  const file = 'E31jKiTS-Structure-Anchored-VWAP-WillyAlgoTrader-v2.0.pine';
  const source = applyPatches(readFileSync(join(PINE_DIR, file), 'utf8'), file).source;
  const at = 1800000000000;
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: at });
  const workers: FakeWorker[] = [];
  const burst = ethBurstBudget(8, 1024, 8, 10 * 1024 ** 3)!;
  const pool = new PinePool(
    12,
    90000,
    () => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    },
    100,
    { ...burst, programs: () => [] },
  );
  t.after(() => pool.stop());
  workers.forEach((w) => w.ready());
  const frames = ['1m', '3m', '5m', '15m', '30m'];
  const run = (tf: string, i: number) =>
    pool.run(
      {
        ...job,
        symbol: 'ETHUSD',
        tf,
        scannerId: i === 0 ? 'structure-anchored-vwap-upstream-2-0' : 'full' + i,
        source: i === 0 ? source : '',
        bars: Array.from({ length: 1000 }, (_, k) => ({
          time: at - (1000 - k) * parseInt(tf, 10) * 60000,
          open: 1300,
          low: 1299,
          high: 1301,
          close: 1300,
          volume: 3,
        })),
      },
      { priority: 'live', ethClose: { at, exposed: i === 1 } },
    );
  const wave = frames.flatMap((tf) => [0, 1, 2, 3, 4].map((i) => run(tf, i)));
  await Promise.resolve();
  const first = workers.map((w) => w.jobs[0]);
  assert.equal(first.filter((j) => j.scannerId === 'full1').length, 5);
  assert.equal(first.filter((j) => j.source === source).length, 3);
  const released = workers.find((w) => w.jobs[0].source === source)!;
  released.finish();
  assert.equal(released.jobs[1].source, source);
  for (let n = 0; n < 3; n++) workers.forEach((w) => w.finish());
  assert.equal((await Promise.all(wave)).length, 25);
});

test('ETH idle preparation preserves warmed workers with room for a whole burst but still rotates cold or nearly exhausted slots', async (t) => {
  const at = 1800000000000 - 60000;
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: at });
  const burst = ethBurstBudget(8, 1024, 8, 10 * 1024 ** 3)!;
  const workers: FakeWorker[] = [];
  const pool = new PinePool(
    12,
    90000,
    () => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    },
    12,
    { ...burst, programs: () => [] },
  );
  t.after(() => pool.stop());
  pool.rssReader = () => 1;
  workers.forEach((w) => w.ready());
  // A one-minute close uses only the base workers.
  const wave = Array.from({ length: 8 }, (_, i) =>
    pool.run(
      { ...job, scannerId: 'cold-' + i, symbol: 'ETHUSD' },
      { priority: 'live', ethClose: { at, exposed: false } },
    ),
  );
  await Promise.resolve();
  for (let i = 0; i < 8; i++) {
    const j = workers[i].jobs[0];
    workers[i].emit('message', { id: j.id, ok: true, ms: 20, ...(i === 0 ? { prefixHit: true } : {}) });
  }
  const results = await Promise.all(wave);
  assert.ok(results.every((r) => r.ok && !('prefixHit' in r)));
  t.mock.timers.tick(17000);
  assert.equal(workers[0].terminated, 1, 'a prepared result did not warm a full worker');
  assert.ok(workers.slice(1, 8).every((w) => !w.terminated));
});

test('warm ETH workers do not share an incomplete higher candle across close times or lookbacks', async () => {
  const { higherWindowKey } = await import('./worker.ts');
  const key = (bars: number, end: number) => higherWindowKey('ETHUSD', '1d', bars, end, 86400);
  assert.notEqual(key(310, 1800000000000), key(310, 1800000060000));
  assert.notEqual(key(310, 1800000000000), key(400, 1800000000000));
  assert.equal(key(310, 1800000000000), key(310, 1800000000000));
});

function preparedJob(at: number, tf: string) {
  const file = 'E31jKiTS-Structure-Anchored-VWAP-WillyAlgoTrader-v2.0.pine';
  const source = applyPatches(readFileSync(join(PINE_DIR, file), 'utf8'), file).source;
  return {
    ...job,
    symbol: 'ETHUSD',
    tf,
    scannerId: 'structure-anchored-vwap-upstream-2-0',
    source,
    bars: Array.from({ length: 1000 }, (_, k) => ({
      time: at - (1000 - k) * parseInt(tf, 10) * 60000,
      open: 1300,
      low: 1299,
      high: 1301,
      close: 1300,
      volume: 3,
    })),
  };
}

test('ETH burst reads prepared results serially while all workers are busy and dispatches misses once with the original queue age', async (t) => {
  const at = 1800000000000;
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: at });
  const workers: FakeWorker[] = [];
  const waiting: { job: WorkerJob; send: (r: WorkerResult | null) => void }[] = [];
  const opts = { priority: 'live' as const, ethClose: { at, exposed: false } };
  const pool = new PinePool(
    12,
    90000,
    () => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    },
    12,
    {
      ...ethBurstBudget(8, 1024, 8, 10 * 1024 ** 3)!,
      programs: () => [],
      prepared: (j) => new Promise((send) => waiting.push({ job: j, send })),
    },
  );
  t.after(() => pool.stop());
  workers.forEach((w) => w.ready());
  const frames = ['1m', '3m', '5m', '15m', '30m'];
  const wave = Array.from({ length: 12 }, (_, i) =>
    pool.run({ ...job, symbol: 'ETHUSD', tf: frames[i % 5], scannerId: 'full' + i }, opts),
  );
  await Promise.resolve();
  assert.equal(pool.stats.busy, 12);
  const times: number[] = [];
  const reads = frames
    .slice(0, 3)
    .map((tf) => pool.run(preparedJob(at, tf), { ...opts, dispatched: (ms) => times.push(ms) }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(waiting.length, 1);
  assert.equal(pool.stats.preparedInFlight, 1);
  const result = (j: WorkerJob) => ({
    id: j.id,
    ok: true,
    ms: 9,
    bars: j.bars.length,
    lastBarTime: j.bars.at(-1)!.time,
    alerts: [],
    shapes: [],
    plots: [],
    labels: [],
    warnings: 0,
  });
  t.mock.timers.tick(12);
  waiting[0].send(result(waiting[0].job));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(waiting.length, 2);
  waiting[1].send(null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(waiting.length, 3);
  waiting[2].send({ ...result(waiting[2].job), id: -1 });
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(188);
  workers.forEach((w) => w.finish());
  for (const w of workers) if (w.jobs.length === 2) w.finish();
  assert.equal((await Promise.all([...wave, ...reads])).filter((x) => x.ok).length, 15);
  assert.equal(workers.flatMap((w) => w.jobs).filter((j) => j.prefixChecked).length, 2);
  assert.deepEqual(times, [0, 200, 200]);
  assert.equal(pool.stats.completed, 15);
  assert.equal(pool.stats.queued, 0);
});

test('ETH prepared reads respect expiry and stop, including a delayed response after shutdown', async (t) => {
  const at = 1800000000000;
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: at });
  const waiting: ((r: WorkerResult | null) => void)[] = [];
  const pool = new PinePool(12, 90000, () => new FakeWorker(), 12, {
    ...ethBurstBudget(8, 1024, 8, 10 * 1024 ** 3)!,
    programs: () => [],
    prepared: () => new Promise((send) => waiting.push(send)),
  });
  t.after(() => pool.stop());
  const wave = ['1m', '3m', '5m'].map((tf) =>
    pool.run(preparedJob(at, tf), { priority: 'live', ethClose: { at, exposed: true }, deadlineMs: 20 }),
  );
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(21);
  waiting[0](null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pool.stats.expiredLive, 3);
  assert.equal(waiting.length, 1);
  wave.push(pool.run(preparedJob(at, '15m'), { priority: 'live', ethClose: { at, exposed: true } }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(waiting.length, 2);
  await pool.stop();
  waiting[1](null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok((await Promise.all(wave)).every((x) => !x.ok));
  assert.equal(pool.stats.preparedInFlight, 0);
  assert.equal(pool.stats.queued, 0);
});

test('two ETH preparation misses return untried jobs to normal workers for this close only', async (t) => {
  const at = 1800000000000;
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: at });
  const workers: FakeWorker[] = [];
  let reads = 0;
  const pool = new PinePool(
    12,
    90000,
    () => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    },
    12,
    {
      ...ethBurstBudget(8, 1024, 8, 10 * 1024 ** 3)!,
      programs: () => [],
      prepared: async () => {
        reads++;
        throw Error('unavailable');
      },
    },
  );
  t.after(() => pool.stop());
  workers.forEach((w) => w.ready());
  const run = (tf: string, close = at) =>
    pool.run(preparedJob(close, tf), { priority: 'live', ethClose: { at: close, exposed: true } });
  const first = ['1m', '3m', '5m', '15m'].map((tf) => run(tf));
  await new Promise((resolve) => setImmediate(resolve));
  first.push(run('30m'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(reads >= 2 && reads <= 3);
  const before = reads;
  const jobs = workers.flatMap((w) => w.jobs);
  assert.equal(jobs.length, 5);
  assert.equal(jobs.filter((j) => j.prefixChecked).length, before);
  workers.forEach((w) => {
    if (w.jobs.length) w.finish();
  });
  assert.ok((await Promise.all(first)).every((r) => r.ok));
  t.mock.timers.tick(900000);
  const next = run('1m', at + 900000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, before + 1);
  workers.forEach((w) => {
    if (w.jobs.length) w.finish();
  });
  assert.ok((await next).ok);
});

for (const [label, misses] of [
  ['warm helper pause', [2, 3]],
  ['first two cold candle windows', [1, 2]],
  ['a whole cold frame ahead of a valid window', [1, 2, 3, 4]],
] as const)
  test(`ETH preparation: ${label} leaves other exact results available`, async (t) => {
    const at = 1800000000000;
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: at });
    const workers: FakeWorker[] = [];
    let calls = 0;
    const pool = new PinePool(
      12,
      90000,
      () => {
        const w = new FakeWorker();
        workers.push(w);
        return w;
      },
      12,
      {
        ...ethBurstBudget(8, 1024, 8, 10 * 1024 ** 3)!,
        programs: () => [],
        prepared: async (j) => {
          const i = ++calls;
          if (misses.some((n) => n === i)) {
            t.mock.timers.tick(6);
            return null;
          }
          return {
            id: j.id,
            ok: true,
            ms: 120,
            bars: 1000,
            lastBarTime: j.bars.at(-1)!.time,
            alerts: [],
            plots: [],
            labels: [],
            shapes: [],
            warnings: 0,
          };
        },
      },
    );
    t.after(() => pool.stop());
    workers.forEach((w) => w.ready());
    const jobs = ['1m', '3m', '5m', '15m', '30m'].map((tf) =>
      pool.run(preparedJob(at, tf), { priority: 'live', ethClose: { at, exposed: true } }),
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 5);
    assert.equal(pool.stats.preparedHits, 5 - misses.length);
    assert.equal(pool.stats.preparedFallbacks, misses.length);
    const full = workers.flatMap((w) => w.jobs);
    assert.equal(full.length, misses.length);
    assert.ok(full.every((j) => j.prefixChecked));
    workers.filter((w) => w.jobs.length).forEach((w) => w.finish());
    assert.ok((await Promise.all(jobs)).every((j) => j.ok));
    assert.equal(pool.stats.completed, 5);
  });

test('ETH preparation bounds repeated real socket timeouts even without a thrown error', async (t) => {
  const at = 1800000000000;
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: at });
  const workers: FakeWorker[] = [];
  let calls = 0;
  const pool = new PinePool(
    12,
    90000,
    () => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    },
    12,
    {
      ...ethBurstBudget(8, 1024, 8, 10 * 1024 ** 3)!,
      programs: () => [],
      prepared: () => {
        calls++;
        return new Promise((resolve) => setTimeout(() => resolve(null), 180));
      },
    },
  );
  t.after(() => pool.stop());
  workers.forEach((w) => w.ready());
  const run = (tf: string) =>
    pool.run(preparedJob(at, tf), { priority: 'live', ethClose: { at, exposed: true } });
  const jobs = ['5m', '3m', '15m', '1m'].map(run);
  await new Promise((done) => setImmediate(done));
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(180);
    await new Promise((done) => setImmediate(done));
  }
  jobs.push(run('30m'));
  await new Promise((done) => setImmediate(done));
  assert.equal(calls, 4);
  assert.equal(pool.stats.preparedFallbacks, 4);
  assert.equal(workers.flatMap((w) => w.jobs).length, 5);
  workers.filter((w) => w.jobs.length).forEach((w) => w.finish());
  assert.ok((await Promise.all(jobs)).every((j) => j.ok));
});

for (const drain of [true, false])
  test(
    'ETH full workers regain capacity on ' + (drain ? 'helper drain' : 'frame grace expiry'),
    async (t) => {
      const at = 1800000000000;
      t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: at });
      const workers: FakeWorker[] = [];
      let finish!: () => void;
      const pool = new PinePool(
        12,
        90000,
        () => {
          const w = new FakeWorker();
          workers.push(w);
          return w;
        },
        12,
        {
          ...ethBurstBudget(8, 1024, 8, 10 * 1024 ** 3)!,
          programs: () => [],
          prepared: (j) =>
            new Promise((resolve) => {
              finish = () =>
                resolve({
                  id: j.id,
                  ok: true,
                  ms: 5,
                  bars: j.bars.length,
                  lastBarTime: j.bars.at(-1)!.time,
                  alerts: [],
                  plots: [],
                  labels: [],
                  shapes: [],
                  warnings: 0,
                });
            }),
        },
      );
      t.after(() => pool.stop());
      workers.forEach((w) => w.ready());
      const opts = { priority: 'live' as const, ethClose: { at, exposed: true } };
      const frames = ['1m', '3m', '5m', '15m', '30m'];
      const req = pool.run(preparedJob(at, '5m'), opts);
      const all = Array.from({ length: 12 }, (_, i) =>
        pool.run({ ...job, symbol: 'ETHUSD', tf: frames[i % 5], scannerId: 'full' + i }, opts),
      );
      await new Promise((r) => setImmediate(r));
      assert.equal(pool.stats.busy, 6);
      assert.equal(new Set(workers.flatMap((w) => w.jobs.map((j) => j.tf))).size, 5);
      t.mock.timers.tick(drain ? 5 : 399);
      assert.equal(pool.stats.busy, 6);
      if (drain) finish();
      else t.mock.timers.tick(1);
      await new Promise((r) => setImmediate(r));
      assert.equal(pool.stats.busy, 12);
      if (!drain) finish();
      await new Promise((r) => setImmediate(r));
      workers.forEach((w) => w.finish());
      await new Promise((r) => setImmediate(r));
      if (!drain) {
        // A response that missed the cutoff must still get a full run.
        const redo = workers.find((w) => w.jobs.length === 2);
        assert.ok(redo?.jobs[1].prefixChecked);
        redo.finish();
      }
      assert.ok((await Promise.all([...all, req])).every((x) => x.ok));
      assert.equal(pool.stats.completed, 13);
    },
  );

test('real STRAT warmup spreads unmodified live requests, keeps additional lanes idle and honors the recycle limit', async (t) => {
  const end = 1800000000000;
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: end - 300000 });
  const workers: FakeWorker[] = [];
  const pool = new PinePool(
    12,
    90000,
    () => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    },
    12,
    {
      ...ethBurstBudget(8, 1024, 8, 10 * 1024 ** 3)!,
      programs: () => [],
    },
  );
  t.after(() => pool.stop());
  workers.forEach((w) => w.ready());
  const used = new Set<number>();
  for (let i = 0; i < 5; i++) {
    const at = Date.now();
    const inputs = { vnPaperState: i % 2 ? 1 : 3, vnPaperStart: i };
    const task = pool.run(
      { ...job, scannerId: 'strat-trap-vwap-engine-author-native', symbol: 'ETHUSD', tf: '1m', inputs },
      { priority: 'live', ethClose: { at, exposed: i % 2 === 0 } },
    );
    await new Promise((r) => setImmediate(r));
    const idx = workers.findIndex((w) => w.jobs.at(-1)?.inputs?.vnPaperStart === i);
    assert.ok(idx >= 0 && idx < 8);
    used.add(idx);
    assert.deepEqual(workers[idx].jobs.at(-1)?.inputs, inputs);
    workers[idx].finish();
    assert.ok((await task).ok);
    t.mock.timers.tick(60000);
  }
  assert.equal(used.size, 5);
  assert.equal(pool.stats.completed, 5);
  assert.equal(pool.maxRuns, 12);
  assert.ok(workers.slice(8).every((w) => !w.jobs.length));
});

test('ordinary ETH minutes keep verified helper results off the full workers', async (t) => {
  const at = 1800000000000 + 60000;
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: at });
  const workers: FakeWorker[] = [];
  const pool = new PinePool(
    12,
    90000,
    () => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    },
    12,
    {
      ...ethBurstBudget(8, 1024, 8, 10 * 1024 ** 3)!,
      programs: () => [],
      prepared: async (j) => ({
        id: j.id,
        ok: true,
        ms: 6,
        bars: j.bars.length,
        lastBarTime: j.bars.at(-1)!.time,
        alerts: [],
        plots: [],
        labels: [],
        shapes: [],
        warnings: 0,
      }),
    },
  );
  t.after(() => pool.stop());
  workers.forEach((w) => w.ready());
  const result = await pool.run(preparedJob(at, '1m'), {
    priority: 'live',
    ethClose: { at, exposed: false },
  });
  assert.ok(result.ok);
  assert.equal(pool.stats.preparedHits, 1);
  assert.equal(workers.flatMap((w) => w.jobs).length, 0);
});

test('ETH rotates spent base workers before the last five minutes, keeping headroom and spare lanes intact', async (t) => {
  const at = 1800000000000 - 360000;
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: at });
  const workers: FakeWorker[] = [];
  const pool = new PinePool(
    12,
    90000,
    () => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    },
    12,
    { ...ethBurstBudget(8, 1024, 8, 10 * 1024 ** 3)!, programs: () => [], prepared: async () => null },
  );
  t.after(() => pool.stop());
  pool.rssReader = () => 1;
  workers.forEach((w) => w.ready());
  const submit = (i: number) =>
    pool.run(
      { ...job, scannerId: 'reader-' + i, symbol: 'ETHUSD', source: 'source-' + i },
      { priority: 'live', ethClose: { at, exposed: false } },
    );
  const finish = (w: FakeWorker) => w.emit('message', { id: w.jobs.at(-1)!.id, ok: true, ms: 100 });
  t.mock.timers.tick(1000);
  for (let round = 0; round < 3; round++) {
    const tasks = Array.from({ length: 8 }, (_, i) => submit(i));
    await new Promise((r) => setImmediate(r));
    if (round === 0) t.mock.timers.tick(500);
    for (const w of workers.slice(0, 8)) finish(w);
    await Promise.all(tasks);
  }
  assert.ok(workers.slice(0, 8).every((w) => w.jobs.length === 3));
  t.mock.timers.tick(18000);
  assert.equal(pool.recycled, 0, 'three runs still leave room for ordinary minutes and the shared close');
  const busy = submit(0);
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(2000);
  assert.equal(pool.recycled, 0, 'no idle compilation during execution');
  const index = workers.findIndex((w) => w.jobs.length === 4);
  assert.ok(index >= 0 && index < 8);
  finish(workers[index]);
  await busy;
  pool.rssReader = () => pool.memoryGuardBytes;
  t.mock.timers.tick(2000);
  assert.equal(pool.recycled, 0);
  pool.rssReader = () => 1;
  t.mock.timers.tick(2000);
  assert.equal(pool.recycled, 1);
  assert.equal(workers[index].terminated, 1);
  workers[index].emit('exit', 0);
  workers[12].ready();
  t.mock.timers.tick(24000);
  assert.equal(pool.recycled, 1);
  assert.equal(pool.stats.completed, 25);
  assert.ok(workers.slice(8).every((w) => !w.jobs.length && !w.terminated));
});

for (const miss of [false, true])
  test('ETH shared capacity follows frame starts and two clean helper hits, miss = ' + miss, async (t) => {
    const at = 1800000000000;
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: at });
    const workers: FakeWorker[] = [];
    const replies: Array<(ok: boolean) => void> = [];
    const pump = () => new Promise((r) => setImmediate(r));
    const p = new PinePool(
      12,
      90000,
      () => {
        const w = new FakeWorker();
        workers.push(w);
        return w;
      },
      12,
      {
        ...ethBurstBudget(8, 1024, 8, 10 * 1024 ** 3)!,
        programs: () => [],
        prepared: (j) =>
          new Promise((resolve) =>
            replies.push((ok) =>
              resolve(
                ok
                  ? {
                      id: j.id,
                      ok: true,
                      ms: 1,
                      bars: j.bars.length,
                      lastBarTime: j.bars.at(-1)!.time,
                      alerts: [],
                      plots: [],
                      shapes: [],
                      labels: [],
                      warnings: 0,
                    }
                  : null,
              ),
            ),
          ),
      },
    );
    t.after(() => p.stop());
    workers.forEach((w) => w.ready());
    const opts = { priority: 'live' as const, ethClose: { at, exposed: false } };
    const tasks = ['1m', '3m', '5m', '15m'].map((tf) => p.run(preparedJob(at, tf), opts));
    const full = (i: number, tf: string) =>
      p.run({ ...job, tf, scannerId: 'job' + i, symbol: 'ETHUSD' }, opts);
    for (let i = 0; i < 11; i++) tasks.push(full(i, ['1m', '3m', '5m', '15m'][i % 4]));
    await pump();
    replies[0](!miss);
    await pump();
    assert.ok(p.stats.busy <= 6);
    replies[1](true);
    await pump();
    assert.ok(p.stats.busy <= 6, 'still waiting for 30m');
    tasks.push(full(11, '30m'));
    await pump();
    assert.equal(p.stats.busy, miss ? 6 : 12);
    assert.ok(workers.some((w) => w.jobs[0]?.tf === '30m'));
    replies[2](true);
    await pump();
    assert.equal(p.stats.busy, miss ? 6 : 12, 'a prior miss keeps the timer in control');
    replies[3](true);
    await pump();
    assert.equal(p.stats.busy, 12);
    for (const w of workers) w.finish();
    await pump();
    for (const w of workers) if (w.jobs.length === 2) w.finish();
    assert.ok((await Promise.all(tasks)).every((x) => x.ok));
    assert.equal(p.stats.preparedFallbacks, miss ? 1 : 0);
    assert.equal(p.stats.completed, tasks.length);
  });
test('STRAT keeps its frame turn after two seconds without jumping exposure or missing its original deadline', async (t) => {
  const at = 1800000000000,
    scannerId = 'strat-trap-vwap-engine-author-native';
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: at });
  const workers: FakeWorker[] = [];
  const p = new PinePool(
    12,
    90000,
    () => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    },
    12,
    { ...ethBurstBudget(8, 1024, 8, 10 * 1024 ** 3)!, programs: () => [] },
  );
  t.after(() => p.stop());
  workers.forEach((w) => w.ready());
  const ids = Array.from({ length: 13 }, (_, i) => 'long-' + i);
  p.seedEthCosts([...ids, scannerId, 'expired'].map((scannerId) => ({ scannerId, tf: '15m', ms: 4800 })));
  const start = (name: string, exposed: boolean, deadlineMs = 9000) =>
    p.run(
      { ...job, tf: '15m', scannerId: name, symbol: 'ETHUSD' },
      { priority: 'live', ethClose: { at, exposed }, deadlineMs },
    );
  const all = ids.map((id) => start(id, true));
  all.push(start(scannerId, false), start('faster', false));
  const expired = start('expired', true, 500);
  t.mock.timers.tick(400);
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(1650);
  workers[0].finish();
  assert.equal(workers[0].jobs[1].scannerId, ids[12]);
  workers[1].finish();
  assert.equal(workers[1].jobs[1].scannerId, scannerId);
  assert.equal((await expired).ok, false);
  workers[2].finish();
  assert.equal(workers[2].jobs[1].scannerId, 'faster');
  for (const w of workers) w.finish();
  assert.ok((await Promise.all(all)).every((x) => x.ok));
});

async function helperPair(t: import('node:test').TestContext) {
  const at = 1800000000000;
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: at });
  const workers: FakeWorker[] = [];
  const waiting: { job: WorkerJob; send: (r: WorkerResult | null) => void }[] = [];
  const opts = { priority: 'live' as const, ethClose: { at, exposed: false } };
  const pool = new PinePool(
    12,
    90000,
    () => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    },
    12,
    {
      ...ethBurstBudget(8, 1024, 8, 10 * 1024 ** 3)!,
      programs: () => [],
      prepared: (j) => new Promise((send) => waiting.push({ job: j, send })),
    },
  );
  t.after(() => pool.stop());
  workers.forEach((w) => w.ready());

  const { ScannerRegistry } = await import('../scanners/registry.ts');
  const { installEthPaperSources } = await import('../scanners/ethPaperSources.ts');
  const reg = new ScannerRegistry();
  installEthPaperSources(reg.all());
  const scannerId = 'harmonic-gartley-engine',
    source = reg.get(scannerId)?.patched;
  assert.ok(source);

  const result = (j: WorkerJob) => ({
    id: j.id,
    ok: true,
    ms: 9,
    bars: j.bars.length,
    lastBarTime: j.bars.at(-1)!.time,
    alerts: [],
    shapes: [],
    plots: [],
    labels: [],
    warnings: 0,
  });

  const flush = () => new Promise((r) => setImmediate(r));
  const run = (tf: string, secondary: boolean) =>
    pool.run({ ...preparedJob(at, tf), ...(secondary ? { scannerId, source } : {}) }, opts);
  const finish = async (reads: Promise<WorkerResult>[]) => {
    workers.filter((w) => w.jobs.length).forEach((w) => w.finish());
    assert.ok((await Promise.all(reads)).every((j) => j.ok));
  };
  return { pool, waiting, workers, flush, result, run, finish };
}
test('ETH reads one prepared result per independent helper concurrently', async (t) => {
  const { pool, waiting, flush, result, run, finish } = await helperPair(t);
  const reads = [run('1m', false), run('3m', false), run('5m', true)];
  await flush();
  assert.equal(waiting.length, 2);
  assert.notEqual(waiting[0].job.scannerId, waiting[1].job.scannerId);
  assert.equal(pool.stats.preparedInFlight, 2);
  for (const i of [0, 1, 2]) {
    waiting[i].send(result(waiting[i].job));
    await flush();
  }
  await finish(reads);
  assert.equal(pool.stats.preparedInFlight, 0);
});

test('four timeouts on one ETH helper do not disable its peer', async (t) => {
  const { pool, waiting, flush, result, run, finish } = await helperPair(t);
  const reads = ['1m', '3m', '5m', '15m', '30m'].map((tf) => run(tf, false));
  await flush();
  for (const i of [0, 1, 2, 3]) {
    t.mock.timers.tick(180);
    waiting[i].send(null);
    await flush();
  }
  assert.equal(waiting.length, 4);
  reads.push(run('1m', true));
  await flush();
  assert.equal(waiting.length, 5);
  waiting[4].send(result(waiting[4].job));
  await flush();
  assert.equal(pool.stats.preparedHits, 1);
  assert.equal(pool.stats.preparedFallbacks, 4);
  await finish(reads);
});

test('late callbacks never consume the next read or the other ETH helper failure budget', async (t) => {
  const { pool, waiting, workers, flush, result, run, finish } = await helperPair(t);
  const reads = ['1m', '3m', '5m'].flatMap((tf) => [run(tf, false), run(tf, true)]);
  await flush();
  assert.equal(waiting.length, 2);
  // Live trace: one turn delayed both callbacks by >400ms. Neither
  // stale answer can be used. Both next jobs must still be checked.
  t.mock.timers.tick(407);
  waiting[0].send(result(waiting[0].job));
  waiting[1].send(null);
  await flush();
  assert.equal(waiting.length, 4);
  assert.equal(pool.stats.preparedFallbacks, 2);
  assert.equal(pool.stats.preparedHits, 0);
  assert.notEqual(waiting[2].job.scannerId, waiting[3].job.scannerId);
  for (const i of [2, 3, 4, 5]) {
    waiting[i].send(result(waiting[i].job));
    await flush();
  }
  assert.equal(pool.stats.preparedHits, 4);
  const full = workers.flatMap((w) => w.jobs);
  assert.equal(full.length, 2);
  assert.ok(full.every((j) => j.prefixChecked));
  await finish(reads);
});

test('only current full ETH Paper windows on ordinary live minutes receive the reader tag', async (t) => {
  const at = 1800000000000 + 60000;
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: at });
  const workers: FakeWorker[] = [];
  const pool = new PinePool(
    12,
    90000,
    () => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    },
    12,
    { ...ethBurstBudget(8, 1024, 8, 10 * 1024 ** 3)!, programs: () => [] },
  );
  t.after(() => pool.stop());
  workers.forEach((w) => w.ready());
  const bars = Array.from({ length: 1000 }, (_, i) => ({
    time: at - (1000 - i) * 60000,
    open: 10,
    high: 11,
    low: 9,
    close: 10,
    volume: 1,
  }));
  const full = { ...job, symbol: 'ETHUSD', tailBars: 3, bars };
  const live = { priority: 'live' as const, ethClose: { at, exposed: false } };
  for (const [i, run] of [
    () => pool.run(full, live),
    () => pool.run({ ...full, bars: bars.slice(1) }, live),
    () => pool.run({ ...full, bars: bars.map((b) => ({ ...b, time: b.time - 60000 })) }, live),
    () => pool.run(full, { priority: 'live' }),
    () => pool.run(full),
  ].entries()) {
    const prev = workers.map((w) => w.jobs.length);
    const task = run();
    await new Promise((r) => setImmediate(r));
    const index = workers.findIndex((w, n) => w.jobs.length > prev[n]);
    assert.ok(index >= 0 && index < 8);
    const sent = workers[index].jobs.at(-1)!;
    assert.equal(sent.ethLiveClose, i === 0 ? at : undefined);
    assert.equal(sent.ethQuarterClose, undefined);
    workers[index].finish();
    assert.ok((await task).ok);
  }
});
