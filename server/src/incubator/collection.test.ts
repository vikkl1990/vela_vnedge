import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Db } from '../db.ts';
import { DEFAULT_CONFIG } from '../config.ts';
import { ShadowRunner } from './shadow.ts';
import { IncubatorStore } from './store.ts';

const TF = 900_000,
  CLOSE = 100 * TF;
function fixture(t: any) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: CLOSE + 30_000 });
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const store = new IncubatorStore(db);
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.incubator.enabled = true;
  cfg.incubator.mirror = { enabled: false };
  cfg.paper.maxSignalAgeSec = 300;
  const pair = store.move({ scannerId: 's', symbol: 'BTCUSD', tf: '15m' }, 'shadow', 'screen');
  let readiness: string | null = null;
  const candles: any = new EventEmitter();
  Object.assign(candles, {
    has: () => true,
    track: async () => {},
    scanReadiness: () => readiness,
    get: () => [{ time: CLOSE - TF }],
  });
  const runner: any = new ShadowRunner({
    store,
    cfgRef: () => cfg,
    candles,
    registry: { get: () => ({ status: 'ok' }) },
    paper: { openPositions: () => [], pendingEntries: () => [] },
    pool: { size: 8, reserved: 2, stats: { queuedLive: 0 }, rssReader: () => 0, memoryGuardBytes: 1 },
  } as any);
  t.after(() => runner.stop());
  const seen: number[] = [];
  runner.run = async (r: any, barAt: number) => {
    seen.push(barAt);
    runner.marks.advance(`${r.scannerId}:${r.symbol}:${r.tf}`, barAt - TF);
  };
  return {
    db,
    store,
    cfg,
    pair,
    runner,
    candles,
    seen,
    block: (v: string | null) => {
      readiness = v;
    },
  };
}
const flush = () => new Promise<void>((r) => setImmediate(r));

test('maker comparisons use bounded timely turns and still yield to paper, mirrored exits and memory pressure', async (t) => {
  const f = fixture(t),
    pool = f.runner.deps.pool;
  f.cfg.executionPlans = [
    {
      id: 'm-control',
      revision: 1,
      enabled: true,
      scannerId: 'maker',
      symbol: 'BTCUSD',
      tf: '15m',
      variant: 'current',
      referenceEquity: 1000,
      comparison: { kind: 'maker-fill', role: 'control', group: 'm' },
    },
    {
      id: 'm-candidate',
      revision: 1,
      enabled: true,
      scannerId: 'maker',
      symbol: 'BTCUSD',
      tf: '15m',
      variant: 'current',
      referenceEquity: 1000,
      comparison: { kind: 'maker-fill', role: 'candidate', group: 'm' },
      makerFill: 'tick-depth-v2',
    },
  ];
  const before = JSON.stringify(f.cfg);
  pool.stats.queuedLive = 1;
  await f.runner.sync();
  await flush();
  assert.equal(f.runner.dispatchStats.started, 0);
  const source = f.runner.active.find((r: any) => r.scannerId === 'maker');
  assert.equal(f.runner.active.filter((r: any) => r.scannerId === 'maker').length, 1);
  assert.equal(f.runner.dispatch.opts.timely({ r: source }), true);
  pool.stats.queuedLive = 0;
  pool.stats.queuedMirror = 1;
  f.runner.dispatch.drain();
  await flush();
  assert.equal(f.runner.dispatchStats.started, 0);
  pool.stats.queuedMirror = 0;
  pool.rssReader = () => 0.86;
  f.runner.dispatch.drain();
  await flush();
  assert.equal(f.runner.dispatchStats.started, 0);
  pool.rssReader = () => 0.84;
  f.runner.dispatch.drain();
  await flush();
  assert.equal(f.runner.dispatchStats.timelyTurns, 1);
  assert.equal(f.runner.deps.pool.reserved, 2);
  assert.equal(JSON.stringify(f.cfg), before);
  assert.equal(f.db.get('SELECT count(*) n FROM positions')!.n, 0);
});

test('startup recovers a fresh close once, deduplicates a concurrent WS event and repeated syncs', async (t) => {
  const f = fixture(t);
  await Promise.all([f.runner.sync(), f.runner.sync()]);
  assert.equal(f.store.shadowScanActivity(f.pair)?.status, 'scheduled');
  f.runner.onBarClosed('BTCUSD', '15m', CLOSE);
  await f.runner.sync();
  t.mock.timers.tick(20_000);
  await flush();
  assert.deepEqual(f.seen, [CLOSE]);
  await f.runner.sync();
  f.runner.onBarClosed('BTCUSD', '15m', CLOSE);
  t.mock.timers.tick(20_000);
  await flush();
  assert.deepEqual(f.seen, [CLOSE]);
  assert.equal(f.runner.dispatchStats.offered, 1);
});

test('catch-up cannot bypass candle repair, disconnection, stale-entry budget or an existing watermark', async (t) => {
  const f = fixture(t);
  f.block('candle repair in progress');
  await f.runner.sync();
  assert.equal(f.runner.scheduledBars.size, 0);
  f.block('market feed disconnected');
  await f.runner.sync();
  assert.equal(f.runner.scheduledBars.size, 0);
  f.block(null);
  f.runner.marks.advance('s:BTCUSD:15m', CLOSE - TF);
  await f.runner.sync();
  assert.equal(f.runner.scheduledBars.size, 0);
  // A new runner has no recent watermark, but the close has become stale.
  f.runner.marks = { get: () => undefined };
  t.mock.timers.tick(270_000);
  await f.runner.sync();
  assert.equal(f.runner.scheduledBars.size, 0);
  assert.equal(f.seen.length, 0);
});

test('failed execution releases the scheduled key; a retry stays subject to the original deadline', async (t) => {
  const f = fixture(t);
  f.runner.run = async () => {
    throw Error('worker unavailable');
  };
  await f.runner.sync();
  t.mock.timers.tick(20_000);
  await flush();
  assert.equal(f.runner.scheduledBars.size, 0);
  assert.equal(f.store.shadowScanActivity(f.pair)?.status, 'failed');
  f.runner.run = async () => {
    f.seen.push(CLOSE);
  };
  await f.runner.sync();
  t.mock.timers.tick(20_000);
  await flush();
  assert.deepEqual(f.seen, [CLOSE]);
});

test('scan receipts preserve the latest bar and success independently, and never become evidence', (t) => {
  const f = fixture(t);
  f.store.noteShadowScan(f.pair, CLOSE, 'scheduled', null, 0, CLOSE + TF);
  f.store.noteShadowScan(f.pair, CLOSE - TF, 'scanned', null, 3, CLOSE + TF + 1);
  let scan = f.store.shadowScanActivity(f.pair)!;
  assert.equal(scan.status, 'scheduled');
  assert.equal(scan.bar_time, CLOSE);
  assert.equal(scan.last_success_bar, CLOSE - TF);
  f.store.noteShadowScan(f.pair, CLOSE, 'scanned', null, 0, CLOSE + TF + 2);
  scan = f.store.shadowScanActivity(f.pair)!;
  assert.equal(scan.last_success_bar, CLOSE);
  assert.equal(scan.entry_signals, 0);
  assert.equal(f.store.trades('s', 'BTCUSD', '15m', 2).length, 0);
  assert.deepEqual({ ...f.store.shadowEntriesSince(f.pair, 0) }, { filled: 0, open: 0, pending: 0 });
});

test('collection status distinguishes a completed zero-signal scan from overdue and repair-blocked work', async (t) => {
  const f = fixture(t);
  await f.runner.sync();
  t.mock.timers.tick(20_000);
  await flush();
  assert.equal(f.runner.collectionOf(f.pair, CLOSE).status, 'up to date');
  t.mock.timers.tick(TF + 300_000);
  assert.equal(f.runner.collectionOf(f.pair, CLOSE).status, 'scan overdue');
  f.block('candle repair in progress');
  assert.equal(f.runner.collectionOf(f.pair, CLOSE).status, 'candle repair in progress');
  assert.equal(f.runner.collectionOf(f.pair, CLOSE).funnel.entries, 0);
});

test('a fresh research close starts without the former 20-second sleep', async (t) => {
  const f = fixture(t),
    at = Date.now();
  await f.runner.sync();
  await flush();
  assert.deepEqual(f.seen, [CLOSE]);
  assert.equal(Date.now(), at);
  assert.equal(f.runner.dispatchStats.started, 1);
});

test('research yields to queued account work, mirrored exits and memory pressure', async (t) => {
  const f = fixture(t),
    pool = f.runner.deps.pool;
  f.runner.deps.timelyResearch = () => new Set(['s:BTCUSD:15m']);
  f.store.move(f.pair, 'tracked', 'test');
  pool.stats.queuedLive = 1;
  await f.runner.sync();
  await flush();
  assert.deepEqual(f.seen, []);
  pool.stats.queuedLive = 0;
  pool.stats.queuedMirror = 1;
  f.runner.dispatch.drain();
  await flush();
  assert.deepEqual(f.seen, []);
  pool.stats.queuedMirror = 0;
  pool.rssReader = () => 0.86;
  f.runner.dispatch.drain();
  await flush();
  assert.deepEqual(f.seen, []);
  pool.rssReader = () => 0.84;
  f.runner.dispatch.drain();
  await flush();
  assert.deepEqual(f.seen, [CLOSE]);
  assert.equal(f.runner.dispatchStats.timelyTurns, 1);
  assert.equal(f.cfg.paper.marginPerTrade, 150);
});

test('a plan enabled during candle loading is picked up before the concurrent refresh resolves', async (t) => {
  const f = fixture(t),
    before = structuredClone({ paper: f.cfg.paper, risk: f.cfg.risk, incubator: f.cfg.incubator });
  let release!: () => void,
    entered!: () => void,
    loaded = false;
  const loading = new Promise<void>((r) => {
    entered = r;
  });
  f.candles.has = () => loaded;
  f.candles.track = async () => {
    entered();
    await new Promise<void>((r) => {
      release = r;
    });
    loaded = true;
  };
  const seen: string[] = [];
  f.runner.run = async (r: any, barAt: number) => {
    seen.push(r.scannerId);
    f.runner.marks.advance(`${r.scannerId}:${r.symbol}:${r.tf}`, barAt - TF);
  };
  const first = f.runner.sync();
  await loading;
  f.cfg.executionPlans = [
    {
      id: 'new-plan',
      scannerId: 'new-scanner',
      symbol: 'BTCUSD',
      tf: '15m',
      enabled: true,
      readingOverride: { reader: 2 },
    } as any,
  ];
  const second = f.runner.sync();
  release();
  await Promise.all([first, second]);
  await flush();
  assert.ok(f.runner.active.some((r: any) => r.scannerId === 'new-scanner'));
  assert.deepEqual(seen.sort(), ['new-scanner', 's'], 'fresh close is processed once for each source');
  await f.runner.sync();
  await flush();
  assert.equal(seen.length, 2, 'later refresh cannot duplicate the recovered signals');
  assert.deepEqual({ paper: f.cfg.paper, risk: f.cfg.risk, incubator: f.cfg.incubator }, before);
  assert.equal(
    f.db.get('SELECT count(*) n FROM positions')!.n,
    0,
    'refresh and scan receipts cannot mint fills',
  );
});

test('a newly enabled plan never replays an expired activation bar', async (t) => {
  const f = fixture(t);
  t.mock.timers.tick(300_000);
  f.cfg.executionPlans = [
    { id: 'new-plan', scannerId: 'new-scanner', symbol: 'BTCUSD', tf: '15m', enabled: true } as any,
  ];
  await f.runner.sync();
  await flush();
  assert.ok(f.runner.active.some((r: any) => r.scannerId === 'new-scanner'));
  assert.deepEqual(f.seen, []);
  assert.equal(f.runner.scheduledBars.size, 0);
});

test('a refresh requested as the previous pass settles is not lost', async (t) => {
  const f = fixture(t);
  let passes = 0,
    late: Promise<void> | undefined;
  f.runner.syncInside = async () => {
    passes++;
    if (passes === 1)
      queueMicrotask(() =>
        queueMicrotask(() => {
          late = f.runner.sync();
        }),
      );
  };
  await f.runner.sync();
  await late;
  assert.equal(passes, 2);
});

for (const id of [
  'sol-maker-half-stop-reference',
  'sol-maker-tick-depth-reference',
  'sol-filter-v1-on-candle',
  'sol-filter-v1-off-tick',
])
  test(id + ' gets bounded timely turns without taking account reservations', async (t) => {
    const f = fixture(t),
      pool = f.runner.deps.pool;
    f.cfg.executionPlans = [
      {
        id,
        revision: 1,
        enabled: true,
        scannerId: 'trend-impulse-channels-zeiierman-maker' + (id.includes('-off-') ? '-filter-off' : ''),
        symbol: 'SOLUSD',
        tf: '15m',
        variant: 'current',
        referenceEquity: 1000,
      },
    ];
    pool.stats.queuedLive = 1;
    await f.runner.sync();
    await flush();
    assert.equal(f.runner.dispatchStats.started, 0);
    pool.stats.queuedLive = 0;
    pool.stats.queuedMirror = 1;
    f.runner.dispatch.drain();
    await flush();
    assert.equal(f.runner.dispatchStats.started, 0);
    pool.stats.queuedMirror = 0;
    f.runner.dispatch.drain();
    await flush();
    assert.equal(f.runner.dispatchStats.timelyTurns, 1);
    assert.equal(f.cfg.paper.maxSignalAgeSec, 300);
    assert.equal(f.runner.deps.pool.reserved, 2);
  });
test('large close-time qualification yields to timers and still checks every cell before scheduling', async (t) => {
  const f = fixture(t);
  f.cfg.incubator.mirror!.enabled = true;
  f.runner.deps.mirror = () => {};
  for (let i = 0; i < 80; i++)
    f.store.move({ scannerId: `extra-${i}`, symbol: 'BTCUSD', tf: '15m' }, 'shadow', 'test');
  let checked = 0;
  f.store.copyRefusal = () => {
    checked++;
    const until = performance.now() + 0.5;
    while (performance.now() < until) {}
    return 'insufficient evidence';
  };
  let turns = 0,
    done = false;
  const pulse = () => {
    turns++;
    if (!done) setImmediate(pulse);
  };
  setImmediate(pulse);
  await f.runner.sync();
  for (let i = 0; i < 100 && checked < 81; i++) await flush();
  done = true;
  assert.equal(checked, 81);
  assert.ok(turns > 1);
  assert.equal(f.runner.dispatchStats.offered, 81);
  assert.equal(f.runner.stats.mirrored, 0);
});

test('stopping during cooperative qualification releases work without launching scans', async (t) => {
  const f = fixture(t);
  f.cfg.incubator.mirror!.enabled = true;
  f.runner.deps.mirror = () => {};
  for (let i = 0; i < 40; i++)
    f.store.move({ scannerId: `extra-${i}`, symbol: 'BTCUSD', tf: '15m' }, 'shadow', 'test');
  f.store.copyRefusal = () => {
    const until = performance.now() + 1;
    while (performance.now() < until) {}
    return 'insufficient evidence';
  };
  setImmediate(() => f.runner.stop());
  await f.runner.sync();
  await flush();
  await flush();
  assert.equal(f.runner.scheduledBars.size, 0);
  assert.equal(f.runner.dispatchStats.started, 0);
  assert.deepEqual(f.seen, []);
});

test('replay-restored sample shortfalls use bounded timely research and release it after the sample completes', async (t) => {
  const f = fixture(t),
    pool = f.runner.deps.pool,
    key = 's:BTCUSD:15m';
  const before = JSON.stringify({ paper: f.cfg.paper, risk: f.cfg.risk });
  f.cfg.incubator.mirror = { enabled: true, minTrades: 5, minNetR: 0 };
  f.runner.deps.mirror = () => assert.fail('priority cannot admit paper');
  f.store.replayCollectionKeys = async () => new Set([key]);
  let refusal: string | null = 'mirror held: 4/5 shadow closes';
  f.store.copyRefusal = () => refusal;
  pool.stats.queuedLive = 1;
  await f.runner.sync();
  await flush();
  assert.equal(f.runner.dispatch.opts.timely({ r: f.pair }), true);
  assert.equal(f.runner.dispatchStats.started, 0);
  pool.stats.queuedLive = 0;
  pool.stats.queuedMirror = 1;
  f.runner.dispatch.drain();
  await flush();
  assert.equal(f.runner.dispatchStats.started, 0);
  pool.stats.queuedMirror = 0;
  pool.rssReader = () => 0.86;
  f.runner.dispatch.drain();
  await flush();
  assert.equal(f.runner.dispatchStats.started, 0);
  pool.rssReader = () => 0.84;
  f.runner.dispatch.drain();
  await flush();
  assert.equal(f.runner.dispatchStats.timelyTurns, 1);
  // A completed losing sample gets no permanent preference. The same applies to
  // market/quarantine refusals and stale cohort statistics after a policy change.
  for (const reason of [
    'mirror held: -1.0R over 5 shadow closes (need > 0R)',
    'scanner quarantined: test',
    'market data unavailable: test',
  ]) {
    refusal = reason;
    await f.runner.launchClose([f.pair], CLOSE, Date.now(), 'BTCUSD', '15m');
    assert.equal(f.runner.dispatch.opts.timely({ r: f.pair }), false);
  }
  refusal = 'mirror held: 1/5 shadow closes';
  f.store.replayCollectionKeys = async () => new Set();
  await f.runner.sync();
  await f.runner.launchClose([f.pair], CLOSE, Date.now(), 'BTCUSD', '15m');
  assert.equal(f.runner.dispatch.opts.timely({ r: f.pair }), false);
  assert.equal(f.cfg.paper.maxSignalAgeSec, 300);
  assert.equal(pool.reserved, 2);
  assert.equal(JSON.stringify({ paper: f.cfg.paper, risk: f.cfg.risk }), before);
  assert.equal(f.db.get('SELECT count(*) n FROM positions')!.n, 0);
});

test('simultaneous markets share one qualification budget instead of stacking first checks', async (t) => {
  const f = fixture(t);
  f.cfg.incubator.mirror!.enabled = true;
  f.runner.deps.mirror = () => assert.fail('no copy authority');
  const cells = Array.from({ length: 60 }, (_, i) => ({
    ...f.pair,
    id: i + 1,
    scannerId: `s${i}`,
    symbol: `PAIR${i}USD`,
  }));
  f.runner.pairs = cells;
  let checked = 0,
    checkedAtExecution = -1;
  f.store.copyRefusal = () => {
    checked++;
    const until = performance.now() + 1;
    while (performance.now() < until) {}
    return 'mirror held: insufficient evidence';
  };
  setImmediate(() => {
    checkedAtExecution = checked;
  });
  for (const r of cells) f.runner.onBarClosed(r.symbol, r.tf, CLOSE);
  assert.equal(checked, 0, 'close announcements must not synchronously qualify the universe');
  for (let i = 0; i < 100 && checked < cells.length; i++) await flush();
  await flush();
  assert.equal(checkedAtExecution, 0, 'execution callback precedes qualification work');
  assert.equal(checked, cells.length);
  assert.equal(f.runner.dispatchStats.offered, cells.length);
  assert.equal(f.runner.stats.mirrored, 0);
  assert.equal(f.runner.deps.pool.reserved, 2);
  assert.equal(f.db.get('SELECT count(*) n FROM positions')!.n, 0);
});

test('one failed qualification does not starve another market and stopping drops queued checks', async (t) => {
  const f = fixture(t);
  let calls = 0;
  const bad = f.runner.qualifyCopy(() => {
    calls++;
    throw Error('test qualification error');
  });
  const good = f.runner.qualifyCopy(() => {
    calls++;
    return true;
  });
  await assert.rejects(bad, /test qualification error/);
  assert.equal(await good, true);
  assert.equal(calls, 2);
  const cancelled = f.runner.qualifyCopy(() => {
    calls++;
    return true;
  });
  f.runner.stop();
  assert.equal(await cancelled, false);
  assert.equal(calls, 2);
  assert.equal(f.runner.qualificationQueue.length, 0);
  assert.equal(f.runner.qualificationTimer, null);
});

test('simultaneous scan preparation yields to execution and shutdown releases deferred scans', async (t) => {
  const { runner } = fixture(t);
  let prepared = 0;
  const pending = Array.from({ length: 40 }, async () => {
    const wait = runner.prepareScan();
    if (wait) await wait;
    if (!runner.stopped) prepared++;
  });
  assert.ok(prepared > 0 && prepared < 40);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(prepared > 4 && prepared < 40);
  const before = prepared;
  runner.stop();
  await Promise.all(pending);
  assert.equal(prepared, before);
});

test('ETH-only runtime schedules shadow scanners solely to settle held positions', async (t) => {
  const f = fixture(t);
  f.cfg.runtimeProfile = 'eth-scalping';
  f.cfg.incubator.enabled = false;
  let held = [{ scannerId: 'old-reader', symbol: 'SOLUSD', tf: '1h' }];
  f.runner.deps.paper.openPositions = () => held;
  await f.runner.sync();
  assert.deepEqual(
    f.runner.active.map(({ scannerId, symbol, tf }: any) => [scannerId, symbol, tf]),
    [['old-reader', 'SOLUSD', '1h']],
  );
  const legacy = f.runner.active[0];
  assert.match(f.runner.shadowEntryRefusal(legacy), /retired shadow entries/);
  assert.equal(f.runner.shadowScanRefusal(legacy), null);
  held = [];
  await f.runner.sync();
  assert.equal(f.runner.active.length, 0);
});

test('a synthetic exit-only cell can still close its original ordinary shadow position', () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtimeProfile = 'eth-scalping';
  const cell = { id: -1, scannerId: 'legacy', symbol: 'SOLUSD', tf: '1h' };
  const exit = { kind: 'exit', side: 'long', exitType: 'close', barTime: 1, label: 'close', source: 'alert' };
  const received: unknown[][] = [];
  const runner = Object.create(ShadowRunner.prototype);
  runner.deps = {
    cfgRef: () => cfg,
    paper: { findOpen: () => ({ id: 9 }), onScriptExit: (...args: unknown[]) => received.push(args) },
  };
  runner.applyReceipt({ cell, event: exit, exitMode: 'both', target: { positionId: 9, pendingIds: [] } });
  assert.deepEqual(received[0]?.slice(0, 4), ['legacy', 'SOLUSD', '1h', 'close']);
  runner.deps.paper.findOpen = () => null;
  runner.applyReceipt({ cell, event: exit, exitMode: 'both', target: { positionId: 9, pendingIds: [] } });
  assert.equal(received.length, 1);
});
