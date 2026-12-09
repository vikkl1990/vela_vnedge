import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vne-report-test-'));
process.env.VNEDGE_DATA_DIR = dir;
process.env.VNEDGE_WORKERS = '1';
process.env.VNEDGE_LOG_FILE = '0';
fs.writeFileSync(
  path.join(dir, 'config.json'),
  JSON.stringify({
    symbols: ['BTCUSD'],
    timeframes: ['15m'],
    historyBars: 240,
    risk: { enabled: false },
    paper: {
      fillSource: 'tape',
      useSpread: false,
      requireQuote: false,
      latencyMs: 0,
      minRiskFeeRatio: 0,
      skipScriptStops: false,
      limitEntry: { enabled: false, tfs: [], atr: 0, bars: 1, books: [] },
    },
  }),
);
const { App } = await import('../src/app.ts');
const { DeltaFeed } = await import('../src/delta/ws.ts');
const { ApiServer } = await import('../src/api/server.ts');
const { EngineBridge } = await import('../src/isolation/engineBridge.ts');
const { EngineClient } = await import('../src/isolation/client.ts');
const { createReadModel } = await import('../src/isolation/readModel.ts');
const { authDatabase } = await import('../src/isolation/authDatabase.ts');
const { Db } = await import('../src/db.ts');
const feed = new DeltaFeed();
feed.start = () => {};
const source = new App({ feed });
await source.stop();
source.paper.entryDepthGate = () => ({});
const now = Date.now();
source.exchangeStatus.connection(true, now);
source.exchangeStatus.systemUpdate('live', now, now);
source.exchangeStatus.product('BTCUSD', 'operational', now);
const entry = source.paper.onEntry(
  {
    kind: 'entry',
    side: 'long',
    price: 100,
    sl: 98,
    tp: [102, 104, 106],
    source: 'alert',
    label: 'owned test',
    message: '',
    barTime: now - 900000,
    barIndex: 0,
  },
  {
    scannerId: 'owned-fixture',
    scannerName: 'Owned fixture',
    symbol: 'BTCUSD',
    tf: '15m',
    market: { contractValue: 1, tickSize: 0.01 },
    atr: 1,
    refPrice: 100,
    at: now,
    signalId: null,
    exitMode: 'both',
  },
);
assert.ok(['opened', 'pending'].includes(entry.action), JSON.stringify(entry));
source.paper.onTrade('BTCUSD', 100, 1000, now + 1, now + 1);
const controlAuth = new Db(authDatabase(source.db, dir), { schema: false });
const bridge = new EngineBridge(source);
bridge.setReady();
const client = new EngineClient(path.join(dir, 'never-listens.sock'));
client.state = (bridge as any).state();
client.lastStateAt = Date.now();
const bootstrap = JSON.parse((bridge as any).bootstrap);
const before = source.db.all('SELECT k,v FROM kv ORDER BY k');
const model = await createReadModel(dir, client, bootstrap);
client.state = (bridge as any).state();
client.lastStateAt = Date.now();
await model.refresh();
client.onFrame({
  version: 1,
  generation: 'test',
  sequence: 1,
  at: Date.now(),
  kind: 'event',
  data: {
    event: 'market-state',
    data: {
      marks: source.marks.readSnapshot(),
      paper: [...(source.paper as any).marks],
      shadow: [...(source.shadow as any).marks],
    },
  },
});
const api = new ApiServer(model.app, {
  authDb: controlAuth,
  beforeRead: async () => {
    client.lastStateAt = Date.now();
    await model.refresh();
  },
  forward: client.forward.bind(client),
});
await api.listen(0);
const base = `http://127.0.0.1:${(api as any).server.address().port}`;
const auth = api.auth;
const user = auth.createUser({ username: 'owner', password: 'private-fixture-password-123', role: 'admin' });
const cookie = `vnedge_session=${auth.startSession(user.id).token}`;
// Use the application's actual cookie name rather than a transport-specific test shortcut.
const { SESSION_COOKIE } = await import('../src/auth/routes.ts');
const headers = { cookie: `${SESSION_COOKIE}=${cookie.split('=')[1]}` };
after(() => {
  api.close();
  model.close();
  bridge.close();
  controlAuth.db.close();
  source.db.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('passive report composition has no producers, cannot restart execution, and does not mutate financial or evidence rows', async () => {
  assert.equal(model.db.readOnly, true);
  assert.deepEqual(
    model.app.paper
      .openPositions()
      .map((p) => ({ id: p.id, policy: p.policy?.id, qty: p.qtyOpen, sl: p.sl })),
    source.paper.openPositions().map((p) => ({ id: p.id, policy: p.policy?.id, qty: p.qtyOpen, sl: p.sl })),
  );
  assert.deepEqual(model.app.paper.stats(), source.paper.stats());
  await assert.rejects(model.app.start(), /cannot start/);
  assert.throws(() => model.app.startExecutionLoops(), /cannot start/);
  assert.throws(() => model.db.kvSet('paper.initialEquity', 1), /readonly/);
  assert.deepEqual(source.db.all('SELECT k,v FROM kv ORDER BY k'), before);
});

test('dashboard GET routes use the read-only projection without recovery, writes, or analytics RPC to execution', async () => {
  const endpoints = [
    'signals/selection-study',
    'health',
    'config',
    'stats',
    'positions',
    'positions/health',
    'risk',
    'ops',
    'execution-quality',
    'journal',
    'trades/page',
    'paper/fleet',
    'scanners',
    'scanners/readiness',
    'incubator',
    'gates',
    'learning',
    'analytics',
    'reports/daily',
    'context',
    'ml',
    'trade-monitor',
    'execution-plans',
    'policy-health',
    'funding-guard',
    'scanner-pipeline',
    'entry-depth',
    'entry-state/status',
    'tape-audit',
    'ops/backups',
    'metrics?format=json',
  ];
  // Public market discovery is replaced only in this test. Production uses Delta India REST
  // in the reporting process, never an execution RPC or an independent execution feed.
  model.app.markets = async () => [];
  const failures = [];
  for (const endpoint of endpoints) {
    client.lastStateAt = Date.now();
    const r = await fetch(`${base}/api/${endpoint}`, { headers });
    if (!r.ok) failures.push({ endpoint, status: r.status, body: (await r.text()).slice(0, 240) });
    else await r.arrayBuffer();
  }
  assert.deepEqual(failures, []);
  assert.deepEqual(source.db.all('SELECT k,v FROM kv ORDER BY k'), before);
  assert.equal(source.db.get<any>('SELECT count(*) n FROM exchange_orders')!.n, 0);
});

test('execution runtime mirror samples no journal reports or SQL', () => {
  const all = source.db.all,
    get = source.db.get;
  source.db.all = () => {
    throw Error('journal query on execution observer');
  };
  source.db.get = () => {
    throw Error('journal query on execution observer');
  };
  try {
    assert.equal((bridge as any).state().ready, true);
    assert.ok(source.ops.runtimeMetrics().process_memory_limit_bytes > 0);
  } finally {
    source.db.all = all;
    source.db.get = get;
  }
});

test('a connection gap immediately invalidates the reporting quote without changing the source', () => {
  const at = Date.now();
  model.app.marks.setQuotes('BTCUSD', 99, 100, at, at, 'ob_l1');
  assert.equal(model.app.marks.executable('BTCUSD', 'buy', 10000, at), 100);
  client.onFrame({
    version: 1,
    generation: 'test',
    sequence: 2,
    at,
    kind: 'event',
    data: { event: 'feed-gap' },
  });
  assert.equal(model.app.marks.executable('BTCUSD', 'buy', 10000, at), null);
  assert.equal(source.db.get<any>('SELECT count(*) n FROM exchange_orders')!.n, 0);
});

test('readiness reads execution alert configuration without loading its credentials', () => {
  const previous = client.state.ops.alerts.configured;
  client.state.ops.alerts.configured = true;
  try {
    assert.equal(model.app.ops.alerts.configured, true);
    const verdict = model.app.learning().golive;
    assert.equal(verdict.checks.find((c) => c.key === 'alerts')?.ok, true);
  } finally {
    client.state.ops.alerts.configured = previous;
  }
});

test('position event snapshots read committed stop changes without a policy rewrite or history reload', () => {
  const p = source.paper.openPositions()[0];
  assert.ok(p);
  const previous = p.sl,
    policy = p.policy?.id;
  source.db.run('UPDATE positions SET sl=? WHERE id=?', 99, p.id);
  const view = model.app.paper.readModelPosition(p.id)!;
  assert.equal(view.sl, 99);
  assert.equal(view.policy?.id, policy);
  assert.equal(model.db.readOnly, true);
  source.db.run('UPDATE positions SET sl=? WHERE id=?', previous, p.id);
});

test('optional candle seeding contains a source gap after asynchronous refresh', async () => {
  const replay = model.app.replayArchive as any;
  const original = replay.refresh;
  client.lastStateAt = Date.now();
  replay.refresh = async () => {
    client.lastStateAt = Date.now() - 10000;
  };
  try {
    await model.refresh();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(client.fresh, false);
    assert.equal(model.app.health().status, 'degraded');
  } finally {
    replay.refresh = original;
    client.lastStateAt = Date.now();
  }
});

test('signal timeline API stays authenticated and reads existing journals only', async () => {
  const id = source.db.insertSignal({
    at: Date.now(),
    barTime: Date.now() - 900000,
    scannerId: 'owned-fixture',
    scannerName: 'Owned fixture',
    symbol: 'BTCUSD',
    tf: '15m',
    kind: 'entry',
    side: 'long',
    price: 100,
    sl: 98,
    tp: [102],
    score: null,
    label: 'timeline-api',
    summary: '',
    message: '',
    source: 'alert',
    levelsSource: null,
    action: 'rejected:test',
    positionId: null,
  })!;
  const rows = source.db.all('SELECT * FROM orders');
  assert.equal((await fetch(`${base}/api/signals/${id}/timeline`)).status, 401);
  const r = await fetch(`${base}/api/signals/${id}/timeline`, { headers });
  assert.equal(r.status, 200);
  const value: any = await r.json();
  assert.equal(value.signalId, id);
  assert.equal(value.origin, 'unknown');
  assert.equal(value.fills.length, 0);
  assert.equal((await fetch(`${base}/api/signals/invalid/timeline`, { headers })).status, 400);
  assert.equal((await fetch(`${base}/api/signals/99999999/timeline`, { headers })).status, 404);
  assert.deepEqual(source.db.all('SELECT * FROM orders'), rows);
});

test('the reporting learning journal preserves the original ordering, limit and shadow exclusions', () => {
  for (const engine of [model.app.paper, model.app.shadow]) {
    const since = 0;
    const steps = engine.learningTrades(7, since);
    let r = steps.next();
    while (!r.done) r = steps.next();
    const expected = engine
      .trades({ limit: 7 })
      .filter((t) => !t.scannerId.startsWith('plan:') && (t.exitAt ?? 0) >= since)
      .map(({ accountingPending: _, ...trade }) => trade);
    assert.deepEqual(r.value, expected);
  }
});
