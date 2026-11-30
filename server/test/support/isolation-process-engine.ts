/** Owned synthetic integration harness; never used by a service or with an account directory. */
import fs from 'node:fs';
import path from 'node:path';
const dir = process.env.VNEDGE_DATA_DIR!;
if (!path.basename(dir).startsWith('vne-process-test-'))
  throw Error('synthetic fixture requires its private temporary directory');
fs.writeFileSync(
  path.join(dir, 'config.json'),
  JSON.stringify({
    symbols: ['BTCUSD'],
    timeframes: ['15m'],
    historyBars: 240,
    risk: { enabled: false },
    alerts: { onTrade: false, dailySummaryHourUtc: null },
    paper: {
      fillSource: 'tape',
      requireQuote: false,
      useSpread: false,
      latencyMs: 0,
      minRiskFeeRatio: 0,
      skipScriptStops: false,
      slippageBps: 0,
      quotedSlippageBps: 0,
      trailAfterR: 0,
      trailSteps: [],
      floorAtR: 0,
      limitEntry: { enabled: false, tfs: [], atr: 0, bars: 1, books: [] },
    },
  }),
);
const { App } = await import('../../src/app.ts');
const { ApiServer } = await import('../../src/api/server.ts');
const { DeltaFeed } = await import('../../src/delta/ws.ts');
const { ScannerRegistry } = await import('../../src/scanners/registry.ts');
const { EngineBridge } = await import('../../src/isolation/engineBridge.ts');
const { Db } = await import('../../src/db.ts');
const { AuthStore } = await import('../../src/auth/store.ts');
const { authDatabase } = await import('../../src/isolation/authDatabase.ts');
const registry = new ScannerRegistry();
const feed = new DeltaFeed();
feed.start = () => {};
const app = new App({ feed, registry });
const authDb = new Db(authDatabase(app.db, dir), { schema: false });
const auth = new AuthStore(authDb),
  user = auth.createUser({ username: 'tester', password: 'owned-process-fixture-123', role: 'admin' }),
  session = auth.startSession(user.id);
app.controlAuthDb = new Db(authDb.file, { readOnly: true });
const bridge = new EngineBridge(app);
bridge.setReady();
const api = new ApiServer(app, {
  controlOnly: true,
  authDb: app.controlAuthDb,
  internal: bridge.handle.bind(bridge),
});
await api.listenSocket(path.join(dir, 'engine-control.sock'));
const now = Date.now();
app.exchangeStatus.connection(true, now);
app.exchangeStatus.systemUpdate('live', now, now);
app.exchangeStatus.product('BTCUSD', 'operational', now);
app.paper.entryDepthGate = () => ({});
let ticks = 0,
  maxGap = 0,
  last = Date.now(),
  closed = 0,
  lastExitAt = 0;
const timer = setInterval(() => {
  const n = Date.now();
  maxGap = Math.max(maxGap, n - last);
  last = n;
  ticks++;
  feed.emit('trade', {
    symbol: 'BTCUSD',
    price: 100,
    qty: 1000,
    timeMs: n,
    receivedAt: n,
    id: `fixture-${ticks}`,
  });
}, 25);
app.paper.on('trade', () => {
  closed++;
  lastExitAt = Date.now();
});
const enter = () => {
  const at = Date.now();
  const r = app.paper.onEntry(
    {
      kind: 'entry',
      side: 'long',
      price: 100,
      sl: 98,
      tp: [102, 104, 106],
      source: 'alert',
      label: 'owned fixture',
      message: '',
      barTime: at - 900000,
      barIndex: 0,
    },
    {
      scannerId: 'fixture',
      scannerName: 'fixture',
      symbol: 'BTCUSD',
      tf: '15m',
      market: { contractValue: 1, tickSize: 0.01 },
      atr: 1,
      refPrice: 100,
      at,
      signalId: null,
      exitMode: 'both',
    },
  );
  return r;
};
const source = '//@version=6\nindicator("Owned isolation load")\nx=ta.ema(close,20)\nplot(x)';
const bars = Array.from({ length: 240 }, (_, i) => ({
  time: now - 900000 * (240 - i),
  open: 100,
  high: 101,
  low: 99,
  close: 100 + i * 0.01,
  volume: 100,
}));
process.on('message', async (m: any) => {
  try {
    if (m.command === 'status')
      process.send?.({
        id: m.id,
        ticks,
        maxGap,
        closed,
        lastExitAt,
        pool: app.pool.stats,
        open: app.paper.openPositions().length,
        pending: app.paper.pendingEntries().length,
      });
    if (m.command === 'entry') process.send?.({ id: m.id, result: enter() });
    if (m.command === 'stop-price') {
      const at = Date.now();
      feed.emit('trade', {
        symbol: 'BTCUSD',
        price: 97,
        qty: 1000,
        timeMs: at,
        receivedAt: at,
        id: 'stop-fixture',
      });
      app.paper.settleExits(
        'BTCUSD',
        {
          receivedAt: at,
          exchangeAt: at,
          bids: [{ price: 97, size: 1000 }],
          asks: [{ price: 97.01, size: 1000 }],
        },
        at,
      );
      process.send?.({ id: m.id, closed, lastExitAt, open: app.paper.openPositions().length });
    }
    if (m.command === 'scan') {
      const jobs = Array.from({ length: m.count ?? 100 }, (_, i) =>
        app.pool.run(
          {
            scannerId: `owned-${i}`,
            source: source + `\n// ${i}`,
            symbol: 'BTCUSD',
            tf: '15m',
            tickSize: 0.01,
            bars: bars as any,
            tailBars: 1,
            plotTail: 0,
          },
          { priority: i % 10 === 0 ? 'live' : 'shadow', deadlineMs: 60000 },
        ),
      );
      const results = await Promise.all(jobs);
      process.send?.({
        id: m.id,
        total: results.length,
        ok: results.filter((r) => r.ok).length,
        errors: results
          .filter((r) => !r.ok)
          .slice(0, 3)
          .map((r) => r.error),
        maxGap,
        pool: app.pool.stats,
      });
    }
    if (m.command === 'quit') {
      clearInterval(timer);
      bridge.close();
      api.close();
      await app.stop();
      app.controlAuthDb?.db.close();
      authDb.db.close();
      app.db.db.close();
      process.send?.({ id: m.id, quitting: true }, () => process.exit(0));
    }
  } catch (e: any) {
    process.send?.({ id: m.id, error: e.message });
  }
});
process.send?.({ ready: true, token: session.token });
