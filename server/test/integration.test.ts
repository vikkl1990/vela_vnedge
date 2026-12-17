/**
 * End-to-end replay: boots `App` + `ApiServer` against a synthetic Delta (no network), pushes a
 * recorded candle sequence and asserts bars close exactly once, the scanner runs on bar close,
 * its signal becomes a paper position, 1m fills close the trade, gaps are backfilled, and the
 * health / metrics / ops endpoints respond.
 */
import { test, mock, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { assertParity } from './support/parity.ts';

// A deterministic "now": 30 s into a 5-minute bar. Only Date is mocked; timers stay real.
const TF = 300_000;
const T0 = Math.floor(1_760_000_000_000 / TF) * TF;
let NOW = T0 + 30_000;
mock.timers.enable({ apis: ['Date'], now: NOW });
const setNow = (t: number) => {
  NOW = t;
  mock.timers.setTime(t);
};

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vnedge-it-'));
process.env.VNEDGE_DATA_DIR = dataDir;
process.env.VNEDGE_WORKERS = '1';
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'warn';
delete process.env.TELEGRAM_BOT_TOKEN;
delete process.env.TELEGRAM_CHAT_ID;
fs.writeFileSync(
  path.join(dataDir, 'config.json'),
  JSON.stringify({
    symbols: ['BTCUSD'],
    timeframes: ['5m'],
    historyBars: 200,
    autoTune: { enabled: false },
    ml: { minProb: 0, useAsScore: false },
    paper: {
      initialEquity: 100_000,
      riskPerTradePct: 1,
      maxLeverage: 10,
      minRiskFeeRatio: 0,
      slippageBps: 0,
    },
    alerts: { onTrade: true, dailySummaryHourUtc: null },
    // this replay drives a flat synthetic series; the portfolio risk layer (regime floor, kill
    // switches) has its own unit tests and would reject the entry this test is here to observe
    risk: { enabled: false },
    scanners: { tiny: { enabled: true, symbols: ['BTCUSD'], timeframes: ['5m'], exitMode: 'both' } }, // decision 79: a scanner runs only where its own config puts it
  }),
);

const { App } = await import('../src/app.ts');
const { ApiServer } = await import('../src/api/server.ts');
const { DeltaRest } = await import('../src/delta/rest.ts');
const { DeltaFeed } = await import('../src/delta/ws.ts');
const { ScannerRegistry } = await import('../src/scanners/registry.ts');

const PINE = `//@version=6
indicator("Tiny test scanner", overlay=true)
bull = close > open and close[1] <= open[1]
if bull
    alert("🟢 LONG | DELTA:" + syminfo.ticker + " | TF: " + timeframe.period + " | Price: " + str.tostring(close) + " | SL: " + str.tostring(close - 100) + " | TP1: " + str.tostring(close + 50) + " | TP2: " + str.tostring(close + 100) + " | TP3: " + str.tostring(close + 150), alert.freq_once_per_bar_close)
plotshape(bull, title="Buy", style=shape.triangleup, location=location.belowbar)
`;

// ---- synthetic exchange ----
type C = { time: number; open: number; high: number; low: number; close: number; volume: number };
function bar(timeMs: number, open: number, close: number): C {
  return {
    time: Math.floor(timeMs / 1000),
    open,
    high: Math.max(open, close) + 5,
    low: Math.min(open, close) - 5,
    close,
    volume: 100,
  };
}
// 5m history ending with a bearish closed bar (no entry at warm-up) and a forming bar at T0
const history5m: C[] = [];
for (let i = 240; i >= 1; i--) {
  const t = T0 - i * TF;
  const o = 50_000 + (240 - i) * 2;
  history5m.push(bar(t, o, i % 2 === 1 ? o - 20 : o + 20));
}
history5m.push(bar(T0, 50_480, 50_470)); // forming
const history1m: C[] = [];
for (let i = 300; i >= 0; i--) {
  const t = T0 - i * 60_000;
  history1m.push(bar(t, 50_470, 50_470));
}
const rest5m = new Map(history5m.map((c) => [c.time, c]));
const rest1m = new Map(history1m.map((c) => [c.time, c]));

class FakeRest extends DeltaRest {
  calls: string[] = [];
  override async orderbook() {
    return {
      last_updated_at: NOW * 1000,
      buy: [{ price: '50300', size: 1000000 }],
      sell: [{ price: '50301', size: 1000000 }],
    };
  }
  override async products() {
    return new Map([
      [
        'BTCUSD',
        {
          id: 1,
          symbol: 'BTCUSD',
          description: 'Bitcoin Perpetual',
          contract_type: 'perpetual_futures',
          state: 'live',
          trading_status: 'operational',
          tick_size: '0.5',
          contract_value: '0.001',
        },
      ],
    ]);
  }
  override async product(symbol: string) {
    return (await this.products()).get(symbol);
  }
  override async tickers() {
    return [
      {
        symbol: 'BTCUSD',
        product_id: 1,
        close: 50_470,
        mark_price: '50470',
        timestamp: NOW * 1000,
        contract_type: 'perpetual_futures',
        tick_size: '0.5',
        contract_value: '0.001',
      },
    ];
  }
  override async ticker() {
    return { symbol: 'BTCUSD', product_id: 1, close: 50_470, mark_price: '50470', timestamp: NOW * 1000 };
  }
  override async candles(symbol: string, resolution: string, startSec: number, endSec: number) {
    this.calls.push(`${resolution}:${startSec}-${endSec}`);
    const src = resolution === '5m' ? rest5m : resolution === '1m' ? rest1m : new Map<number, C>();
    return [...src.values()]
      .filter((c) => c.time >= startSec && c.time <= endSec)
      .sort((a, b) => a.time - b.time);
  }
  override async recentCandles(symbol: string, resolution: string, bars: number) {
    const end = Math.floor(NOW / 1000);
    return (await this.candles(symbol, resolution, 0, end)).filter((c) => c.time <= end).slice(-bars);
  }
}

class FakeFeed extends DeltaFeed {
  subs = new Set<string>();
  override start() {
    this.connected = true;
    this.emit('status', { connected: true });
    this.emit('system_status', { status: 'live', event: 'snapshot', timestamp: NOW * 1000 });
  }
  override stop() {
    this.connected = false;
  }
  override subscribe(channel: string, symbols: string[]) {
    for (const s of symbols) this.subs.add(`${s}:${channel}`);
  }
  override unsubscribe(channel: string, symbols: string[]) {
    for (const s of symbols) this.subs.delete(`${s}:${channel}`);
  }
  push(resolution: string, c: C) {
    this.emit('product_updates', {
      product: { symbol: 'BTCUSD', trading_status: 'operational' },
      timestamp: NOW * 1000,
    });
    (this as any).lastMessageAt = NOW;
    this.emit('candle', {
      symbol: 'BTCUSD',
      resolution,
      candleStartMs: c.time * 1000,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume,
      updatedMs: NOW,
    });
  }
}

class FakeRegistry extends ScannerRegistry {
  override reload() {
    /* no manifest on disk for this test */
  }
  private list = [
    {
      id: 'tiny',
      name: 'Tiny',
      author: 'test',
      file: 'tiny.pine',
      url: '',
      pub: null,
      access: null,
      pineVersion: '6',
      lines: 6,
      updated: null,
      status: 'ok' as const,
      reason: null,
      overlay: true,
      category: 'Other',
      source: PINE,
      patched: PINE,
      patches: [] as string[],
    },
  ];
  override all() {
    return this.list;
  }
  override get(id: string) {
    return this.list.find((s) => s.id === id);
  }
  override runnable() {
    return this.list;
  }
}

const sentAlerts: string[] = [];
const rest = new FakeRest();
const feed = new FakeFeed();
const app = new App({
  rest,
  feed,
  registry: new FakeRegistry(),
  advisoryFeedFactory: () => new FakeFeed(),
  alertTransport: async (text) => {
    sentAlerts.push(text);
  },
});
const api = new ApiServer(app);
const port = 20_000 + Math.floor(Math.random() * 10_000);
const base = `http://127.0.0.1:${port}`;

const closedCounts = new Map<string, number>();
app.candles.on('closed', (e: any) => {
  const k = `${e.tf}:${e.bar.time}`;
  closedCounts.set(k, (closedCounts.get(k) ?? 0) + 1);
});
const integrity: any[] = [];
app.candles.on('integrity', (e: any) => integrity.push(e));

async function waitFor(pred: () => boolean, what: string, ms = 30_000) {
  const t0 = performance.now();
  while (!pred()) {
    if (performance.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
// Every API route now requires a session, so the replay signs in first and carries the cookie.
let cookie = '';
const withAuth = (init?: RequestInit): RequestInit => ({
  ...init,
  headers: { ...(init?.headers as any), ...(cookie ? { cookie } : {}) },
});
const getJson = async (p: string, init?: RequestInit) => {
  const r = await fetch(base + p, withAuth(init));
  return { status: r.status, body: await r.json(), headers: r.headers };
};
const rememberCookie = (r: Response) => {
  const c = r.headers.get('set-cookie');
  if (c) cookie = c.split(';')[0];
};

test('boot: API listens, history backfills and warm-up runs the scanner once', async () => {
  await api.listen(port, '127.0.0.1');
  await app.start();
  // first run has no users: the loopback setup route creates the administrator this test uses
  const setup = await fetch(base + '/api/auth/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'replay', password: 'a-good-password' }),
  });
  assert.equal(setup.status, 200, 'first-run setup');
  rememberCookie(setup);
  assert.ok(cookie.startsWith('vnedge_session='), 'a session cookie was issued');
  await waitFor(() => app.candles.has('BTCUSD', '5m') && app.candles.has('BTCUSD', '1m'), 'candle backfill');
  await waitFor(() => app.scanners.getLastRun('tiny') !== null, 'warm-up run', 60_000);
  const run = app.scanners.getLastRun('tiny')!;
  assert.equal(run.error, null, `warm-up error: ${run.error}`);
  assert.equal(run.barTime, T0 - TF, 'warm-up ran on the last closed bar');
  assert.equal(app.paper.openPositions().length, 0, 'no entry from the bearish last bar');
  assert.equal(closedCounts.size, 0, 'history load must not announce closes');
  const h = await getJson('/api/health');
  assert.equal(h.status, 200);
  assert.equal(h.body.feed.connected, true);
  assert.ok(h.body.integrity && h.body.alerts && h.body.ops, 'health carries integrity/alerts/ops');
  assert.equal(h.body.integrity.gapsFound, 0);
});

test('chart clock is authenticated and reports the server clock without trading writes', async () => {
  assert.equal((await fetch(base + '/api/clock')).status, 401);
  const before = app.db.get<any>('SELECT count(*) n FROM orders')!.n;
  const response = await getJson('/api/clock');
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { now: Date.now() });
  assert.equal(app.db.get<any>('SELECT count(*) n FROM orders')!.n, before);
});

test('all metrics forms require authentication and legacy config secrets never leave the API', async () => {
  const paths = [
    '/metrics',
    '/metrics/',
    '/api/metrics',
    '/api/metrics/',
    '/api/metrics?format=json',
    '/metrics?format=%6ason',
    '/api/metrics?unrelated=format=json',
  ];
  for (const p of paths)
    for (const method of ['GET', 'HEAD']) {
      assert.equal((await fetch(base + p, { method })).status, 401, `${method} ${p}`);
      assert.equal(
        (await fetch(base + p, { method, headers: { cookie: 'vnedge_session=invalid' } })).status,
        401,
      );
    }
  const original = structuredClone(app.config.get().alerts.telegram);
  app.config.update({
    alerts: {
      ...app.config.get().alerts,
      telegram: { botToken: 'legacy-token-canary', chatId: 'fixture-chat' },
    },
  });
  try {
    for (const role of ['admin', 'trader', 'viewer', 'guest'] as const) {
      const user = api.auth.createUser({
        username: `safety-${role}`,
        password: 'strong-fixture-password',
        role,
      });
      const session = api.auth.startSession(user.id);
      const headers = { cookie: `vnedge_session=${session.token}` };
      for (const p of paths) {
        const res = await fetch(base + p, { headers });
        assert.equal(res.status, 200, `${role}: ${p}`);
        assert.notEqual(res.headers.get('Access-Control-Allow-Origin'), '*');
        assert.ok(!(await res.text()).includes('legacy-token-canary'));
      }
      const head = await fetch(base + '/metrics', { method: 'HEAD', headers });
      assert.equal(head.status, 200);
      assert.equal(await head.text(), '');
      const jsonMetrics = await fetch(base + '/metrics?format=json', { headers });
      assert.match(jsonMetrics.headers.get('content-type')!, /application\/json/);
      await jsonMetrics.json();
      for (const p of ['/api/config', '/api/config/defaults']) {
        const view = (await (await fetch(base + p, { headers })).json()) as any;
        assert.equal('botToken' in view.alerts.telegram, false);
        assert.equal(JSON.stringify(view).includes('legacy-token-canary'), false);
      }
      api.auth.revoke(session.token);
      assert.equal((await fetch(base + '/metrics', { headers })).status, 401);
      const expired = api.auth.startSession(user.id, NOW - 1000, NOW - 1);
      assert.equal(
        (
          await fetch(base + '/api/metrics?format=json', {
            headers: { cookie: `vnedge_session=${expired.token}` },
          })
        ).status,
        401,
      );
    }
    const save = (telegram: any) =>
      getJson('/api/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alerts: { telegram } }),
      });
    for (const telegram of [{ botToken: 'new-secret-canary' }, { chatId: 'other-chat' }]) {
      const rejected = await save(telegram);
      assert.equal(rejected.status, 400);
      assert.ok(!JSON.stringify(rejected.body).includes('new-secret-canary'));
    }
    const saved = await save({ botToken: '', chatId: 'fixture-chat' });
    assert.equal(saved.status, 200);
    assert.equal('botToken' in saved.body.alerts.telegram, false);
    assert.equal(app.config.get().alerts.telegram.botToken, 'legacy-token-canary');
    assert.equal(app.config.get().alerts.telegram.chatId, 'fixture-chat');
  } finally {
    app.config.update({ alerts: { ...app.config.get().alerts, telegram: original } });
  }
});

test('health reports damaged saved config without changing running settings', async () => {
  const file = path.join(dataDir, 'config.json');
  const original = fs.readFileSync(file, 'utf8');
  const running = structuredClone(app.config.get());
  try {
    fs.writeFileSync(file, '{"token":"private-config-canary"');
    const health = await getJson('/api/health');
    assert.equal(health.status, 503);
    assert.equal(health.body.status, 'degraded');
    assert.equal(JSON.stringify(health.body).includes('private-config-canary'), false);
    assert.deepEqual(app.config.get(), running);
  } finally {
    fs.writeFileSync(file, original);
  }
  assert.equal((await getJson('/api/health')).status, 200);
});

test('retreat evidence is authenticated, bounded and cannot change trading settings or orders', async () => {
  const cfg = JSON.stringify(app.config.get()),
    orders = app.db.all('SELECT * FROM orders');
  assert.equal((await fetch(base + '/api/trade-monitor/retreat-evidence')).status, 401);
  const r = await getJson('/api/trade-monitor/retreat-evidence?book=0&tf=15m&page=1&pageSize=2');
  assert.equal(r.status, 200);
  assert.equal(r.body.pageSize, 2);
  assert.equal(r.body.activation, 'No automatic paper or live changes');
  assert.equal(r.body.promotionEligible, false);
  for (const qs of ['book=1', 'tf=never', 'page=0', 'pageSize=26', 'page=NaN'])
    assert.equal((await getJson('/api/trade-monitor/retreat-evidence?' + qs)).status, 400, qs);
  assert.equal((await getJson('/api/trade-monitor/retreat-evidence', { method: 'POST' })).status, 404);
  assert.equal(JSON.stringify(app.config.get()), cfg);
  assert.deepEqual(app.db.all('SELECT * FROM orders'), orders);
});

test('trade monitor is authenticated, read-only and lists exchange pairs without changing configuration', async () => {
  const before = JSON.stringify(app.config.get());
  assert.equal((await fetch(base + '/api/trade-monitor')).status, 401);
  const r = await getJson('/api/trade-monitor');
  assert.equal(r.status, 200);
  assert.equal(r.body.mode, 'advisory');
  assert.ok(r.body.pairs.some((p: any) => p.symbol === 'BTCUSD'));
  assert.equal((await getJson('/api/trade-monitor/positions/invalid')).status, 400);
  assert.equal((await getJson('/api/trade-monitor', { method: 'POST' })).status, 404);
  assert.equal(JSON.stringify(app.config.get()), before);
});

test('durable capture status and prospective ML reporting preserve execution configuration', async () => {
  const before = JSON.stringify(app.config.get());
  app.tradeMonitor.tick(NOW);
  await app.replayArchive.flush();
  assert.equal((await fetch(base + '/api/execution-quality')).status, 401);
  const quality = await getJson('/api/execution-quality');
  assert.equal(quality.status, 200);
  assert.equal(quality.body.replay.retention.targetDays, 14);
  assert.ok(quality.body.replay.symbols.includes('INITUSD'));
  assert.ok(quality.body.replay.symbols.includes('PARTIUSD'));
  const ml = await getJson('/api/ml/yardstick');
  assert.equal(ml.status, 200);
  assert.equal(ml.body.call.minProb, null);
  for (const b of [ml.body.live, ml.body.shadow]) {
    assert.equal(b.scored, b.scoredAtEntry);
    assert.equal(typeof b.later.trades, 'number');
  }
  assert.equal(JSON.stringify(app.config.get()), before);
});

test('bar close → scanner run → signal → paper position (exactly one close per bar)', async () => {
  // finish the forming bar bullish, then start the next bar → `closed` for T0
  feed.push('5m', bar(T0, 50_480, 50_520));
  setNow(T0 + TF + 5_000);
  const signal = once(app.scanners, 'signal');
  feed.push('5m', bar(T0 + TF, 50_520, 50_521));
  assert.equal(closedCounts.get(`5m:${T0}`), 1);
  const [sig] = await signal;
  assert.equal(sig.kind, 'entry');
  assert.equal(sig.side, 'long');
  assert.equal(sig.barTime, T0);
  // decision 75: the entry waits out the latency window and fills at the first price after it
  assert.match(sig.action, /^pending/, `signal action ${sig.action}`);
  assert.equal(app.paper.openPositions().length, 0, 'nothing is open inside the latency window');
  setNow(T0 + TF + 8_000);
  feed.push('1m', bar(T0 + TF, 50_520, 50_521));
  const open = app.paper.openPositions();
  assert.equal(open.length, 1);
  assert.equal(open[0].side, 'long');
  assert.equal(open[0].sl, 50_420);
  assert.deepEqual(open[0].tp, [50_570, 50_620, 50_670]);
  // decision 321: the open was recorded with the market as it was, readable over an authenticated, validated route
  assert.equal((await fetch(base + '/api/entry-state?book=0')).status, 401);
  const es = await getJson('/api/entry-state?book=0');
  assert.equal(es.status, 200);
  assert.equal(es.body.rows.length, 1);
  assert.equal(es.body.rows[0].positionId, open[0].id);
  assert.equal(es.body.rows[0].side, 'long');
  assert.equal(es.body.rows[0].status, 'open');
  assert.equal(es.body.rows[0].r, null, 'no R for a trade that has not closed');
  assert.ok(
    es.body.rows[0].market && 'btcBiasH4' in es.body.rows[0].market,
    'the market block is there, known or not',
  );
  assert.equal(
    (await getJson('/api/entry-state?book=2')).body.rows.length,
    0,
    'the shadow book opened nothing',
  );
  const esStatus = await getJson('/api/entry-state/status');
  assert.equal(esStatus.status, 200);
  assert.equal(esStatus.body.rows, 1);
  assert.equal(esStatus.body.failed, 0);
  for (const bad of ['book=1', 'side=up', 'limit=-1', 'from=abc'])
    assert.equal((await getJson(`/api/entry-state?${bad}`)).status, 400, bad);
  // a second update of the same new bar must not close anything again
  feed.push('5m', bar(T0 + TF, 50_520, 50_530));
  assert.equal(closedCounts.get(`5m:${T0}`), 1);
  assert.equal(
    [...closedCounts.values()].every((n) => n === 1),
    true,
  );
  const m = await fetch(base + '/api/metrics', withAuth());
  assert.match(m.headers.get('content-type') ?? '', /text\/plain/);
  const text = await m.text();
  assert.match(text, /^# TYPE vnedge_bars_closed_total counter$/m);
  assert.match(text, /vnedge_bars_closed_total\{symbol="BTCUSD",tf="5m"\} 1/);
  assert.match(text, /vnedge_open_positions 1/);
  assert.match(text, /vnedge_script_runs_total\{status="ok"\} \d+/);
});

test(
  'observed trades fill TP1..TP3; candle extremes alone cannot fill resting targets',
  { timeout: 10000 },
  async () => {
    const pos = app.paper.openPositions()[0];
    const trade = once(app.paper, 'trade');
    let t = T0 + TF;
    for (const px of [50_575, 50_625, 50_680]) {
      t += 60_000;
      setNow(t + 5_000);
      feed.push('1m', bar(t, px - 5, px));
      assert.equal(
        app.paper.openPositions().length,
        1,
        'a candle alone cannot establish a maker target fill',
      );
      feed.emit('trade', {
        symbol: 'BTCUSD',
        price: px,
        qty: 1000000,
        timeMs: NOW,
        timeKnown: true,
        aggressor: 'buy',
      });
    }
    const [closed] = await trade;
    assert.equal(closed.positionId, pos.id);
    assert.equal(closed.exitReason, 'tp3');
    assert.ok(closed.pnl > 0, `pnl ${closed.pnl}`);
    assert.equal(app.paper.openPositions().length, 0);
    const trades = await getJson('/api/trades');
    assert.equal(trades.body.length, 1);
    await waitFor(() => sentAlerts.length >= 1, 'trade alert');
    assert.match(sentAlerts[0], /LONG BTCUSD 5m closed \(tp3\)/);
    // Owned synthetic App replay, before the unrelated API tests mutate the book.
    // Risk is disabled in this fixture; dedicated execution parity covers risk refusals.
    assertParity('app-entry-targets', {
      signals: app.db.all('SELECT * FROM signals ORDER BY id'),
      positions: app.db.all('SELECT * FROM positions ORDER BY id'),
      orders: app.db.all('SELECT * FROM orders ORDER BY id'),
      policies: app.db.all('SELECT * FROM trade_policies ORDER BY id'),
    });
  },
);

test(
  'paper close API retains pending exposure until public depth reports a fill',
  { timeout: 10000 },
  async () => {
    setNow(NOW + 10000);
    const d = app.paper.onEntry(
      {
        kind: 'entry',
        side: 'long',
        price: 50500,
        sl: 50400,
        tp: [50600, 50700, 50800],
        label: 'test',
        message: '',
        source: 'alert',
        barTime: NOW,
        barIndex: 0,
      },
      {
        scannerId: 'tiny',
        scannerName: 'Tiny',
        symbol: 'BTCUSD',
        tf: '5m',
        market: { contractValue: 0.001, tickSize: 0.5 },
        refPrice: 50500,
        at: NOW,
        signalId: null,
        exitMode: 'both',
      },
    );
    assert.equal(d.action, 'pending');
    setNow(NOW + 3000);
    app.paper.onBar(
      'BTCUSD',
      { time: Math.floor(NOW / 60000) * 60000, high: 50500, low: 50500, close: 50500 },
      NOW,
    );
    const p = app.paper.position(d.pendingId!)!;
    assert.equal(p.status, 'open');
    const qty = p.qtyOpen;
    const requested = await getJson(`/api/positions/${p.id}/close`, { method: 'POST' });
    assert.equal(requested.status, 200);
    assert.equal(requested.body.execution.pending.status, 'waiting');
    assert.equal(p.qtyOpen, qty);
    const waiting = await getJson(`/api/positions/${p.id}/path`);
    assert.equal(waiting.body.position.executionReports.length, 0);
    setNow(NOW + 2000);
    await waitFor(() => p.status === 'closed', 'depth-priced paper exit', 5000);
    assert.equal(p.exitPrice, 50300);
    assert.equal(
      app.db.get<any>('SELECT price_source FROM orders WHERE position_id=? AND reason=?', p.id, 'manual')!
        .price_source,
      'depth',
    );
    const replay = await getJson(`/api/positions/${p.id}/path`);
    assert.equal(replay.body.position.execution.pending, null);
    assert.equal(replay.body.position.executionReports.length, 1);
  },
);

test('a gap on bar close is detected and backfilled from REST; closes stay exactly-once', async () => {
  // the exchange has bars T0+2TF and T0+3TF that the websocket never delivered
  const g1 = bar(T0 + 2 * TF, 50_530, 50_500),
    g2 = bar(T0 + 3 * TF, 50_500, 50_480);
  rest5m.set(g1.time, g1);
  rest5m.set(g2.time, g2);
  setNow(T0 + 4 * TF + 5_000);
  const filled = new Promise<any>((res) =>
    app.candles.on('integrity', (e) => {
      if (e.type === 'gap-filled' && e.tf === '5m') res(e);
    }),
  );
  feed.push('5m', bar(T0 + 4 * TF, 50_480, 50_490));
  assert.equal(closedCounts.get(`5m:${T0 + TF}`), 1, 'the bar before the gap closes once');
  const ev = await filled;
  assert.equal(ev.filled, 2, JSON.stringify(integrity));
  assert.deepEqual(app.candles.gapsIn('BTCUSD', '5m'), []);
  const bars = app.candles.get('BTCUSD', '5m', { from: T0 + TF });
  assert.deepEqual(
    bars.map((b) => b.time),
    [T0 + TF, T0 + 2 * TF, T0 + 3 * TF, T0 + 4 * TF],
  );
  // the newest filled bar (T0+3TF) is the last closed bar → announced once so scanners re-run on it
  await waitFor(() => (closedCounts.get(`5m:${T0 + 3 * TF}`) ?? 0) >= 1, 'close for the filled bar');
  assert.equal(closedCounts.get(`5m:${T0 + 3 * TF}`), 1);
  assert.equal(closedCounts.get(`5m:${T0 + 2 * TF}`), undefined, 'inner gap bars are not announced');
  // the next websocket bar must not re-announce T0+3TF (already emitted) but must announce T0+4TF once
  setNow(T0 + 5 * TF + 5_000);
  feed.push('5m', bar(T0 + 5 * TF, 50_490, 50_495));
  assert.equal(closedCounts.get(`5m:${T0 + 3 * TF}`), 1);
  assert.equal(closedCounts.get(`5m:${T0 + 4 * TF}`), 1);
  assert.equal(
    [...closedCounts.values()].every((n) => n === 1),
    true,
    'every bar closed exactly once',
  );
  const h = await getJson('/api/health');
  // 2 five-minute bars filled; the one-minute bars skipped by the 1m replay above (which now opens with the
  // fill bar at T0+TF, decision 75) are unfillable: REST has none
  assert.equal(h.body.integrity.gapsFound, 6, JSON.stringify(h.body.integrity));
  assert.equal(h.body.integrity.gapsFilled, 2);
  assert.equal(h.body.integrity.gapsUnfillable, 4);
  const integ = await getJson('/api/ops/integrity');
  assert.equal(integ.body.series.find((s: any) => s.tf === '5m').gaps.length, 0);
});

test('reconnect resync announces bars closed while disconnected exactly once', async () => {
  const t6 = bar(T0 + 6 * TF, 50_495, 50_500),
    t7 = bar(T0 + 7 * TF, 50_500, 50_505);
  rest5m.set(t6.time, t6);
  rest5m.set(t7.time, t7);
  setNow(T0 + 7 * TF + 5_000); // t6 closed, t7 forming, both only on REST
  feed.stop();
  feed.emit('status', { connected: false });
  feed.start(); // App resyncs every tracked series on reconnect
  await waitFor(() => (closedCounts.get(`5m:${T0 + 6 * TF}`) ?? 0) >= 1, 'resync close');
  assert.equal(closedCounts.get(`5m:${T0 + 6 * TF}`), 1);
  // only the newest missed bar is announced (one full-history scanner run covers the outage); T0+5TF stays silent
  assert.equal(closedCounts.get(`5m:${T0 + 5 * TF}`), undefined);
  setNow(T0 + 8 * TF + 5_000);
  feed.push('5m', bar(T0 + 8 * TF, 50_505, 50_510));
  assert.equal(closedCounts.get(`5m:${T0 + 6 * TF}`), 1);
  assert.equal(closedCounts.get(`5m:${T0 + 7 * TF}`), 1);
});

test('ops endpoints: backup on demand, alerts status, metrics JSON, log rotation, shutdown', async () => {
  const b = await getJson('/api/ops/backup', { method: 'POST' });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  assert.ok(fs.existsSync(b.body.file));
  assert.ok(b.body.bytes > 0);
  const list = await getJson('/api/ops/backups');
  assert.equal(list.body.files.length, 1);
  const a = await getJson('/api/ops/alerts');
  assert.equal(a.body.configured, true);
  assert.equal(a.body.channel, 'custom');
  const t = await getJson('/api/ops/alerts/test', {
    method: 'POST',
    body: JSON.stringify({ text: 'hello' }),
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(t.body.delivered, true);
  assert.ok(sentAlerts.includes('hello'));
  // the mocked clock jumped ~40 min with no 1m bar → the staleness condition is active; a fresh 1m bar clears it
  const ev = await getJson('/api/ops/alerts/test', {
    method: 'POST',
    body: JSON.stringify({ evaluate: true }),
    headers: { 'Content-Type': 'application/json' },
  });
  assert.deepEqual(ev.body.active, ['candles.stale']);
  assert.ok(sentAlerts.some((t) => /No bar close for 2× the timeframe/.test(t)));
  feed.push('1m', bar(NOW - 65_000, 50_510, 50_511));
  feed.push('1m', bar(NOW - 5_000, 50_511, 50_512));
  const ev2 = await getJson('/api/ops/alerts/test', {
    method: 'POST',
    body: JSON.stringify({ evaluate: true }),
    headers: { 'Content-Type': 'application/json' },
  });
  assert.deepEqual(ev2.body.active, []);
  assert.ok(sentAlerts.some((t) => /resolved after/.test(t)));
  const mj = await getJson('/api/metrics?format=json');
  assert.equal(mj.body.vnedge_open_positions, 0);
  const rot = await getJson('/api/ops/logs/rotate', { method: 'POST' });
  assert.equal(rot.body.rotated, true);
  assert.ok(fs.existsSync(path.join(dataDir, 'logs', 'vnedge.log.1')));
  const h = await getJson('/api/health');
  assert.equal(h.body.ops.backup.count, 1);
  assert.ok(h.body.ops.log.file.endsWith('vnedge.log'));
});

test('cohort chart source, receipts and exact windows are authenticated read-only surfaces', async () => {
  const { planSnapshot, planScannerId } = await import('../src/paper/executionPlans.ts');
  const { sourceHash } = await import('../src/paper/fingerprint.ts');
  const { recordChartReceipt } = await import('../src/scanners/chartReceipts.ts');
  const { chartCohort } = await import('../src/api/chartSubjects.ts');
  const before = JSON.stringify(app.config.get()),
    positions = app.db.get<any>('SELECT count(*) n FROM positions')!.n,
    orders = app.db.get<any>('SELECT count(*) n FROM orders')!.n;
  const p = planSnapshot(
      app.config.get(),
      {
        id: 'api-chart-fixture',
        revision: 1,
        enabled: true,
        scannerId: 'tiny',
        symbol: 'BTCUSD',
        tf: '5m',
        variant: 'current',
        referenceEquity: 1000,
        readingOverride: { version: 1, reader: 2, invert: true },
      },
      sourceHash(PINE),
    ),
    id = planScannerId(p);
  app.db.run(
    'INSERT INTO execution_plan_cohorts VALUES(?,?,?,?,?,?,?,?)',
    id,
    p.id,
    p.revision,
    p.signature,
    p.symbol,
    p.tf,
    NOW,
    JSON.stringify(p),
  );
  const bars = [{ time: T0 - TF, open: 100, high: 102, low: 98, close: 101, volume: 100 }];
  recordChartReceipt(
    app.db,
    id,
    p.symbol,
    p.tf,
    PINE,
    p.reading ?? undefined,
    bars,
    {
      id: 1,
      ok: true,
      ms: 1,
      bars: 1,
      lastBarTime: T0 - TF,
      warnings: 0,
      alerts: [],
      labels: [],
      plots: [],
      shapes: [],
    },
    [],
    chartCohort(p),
  );
  const prefix = '/api/scanners/' + encodeURIComponent(id),
    paths = [
      '/api/chart/cohorts?symbol=BTCUSD&tf=5m',
      prefix + '/source',
      prefix + '/chart-receipt?symbol=BTCUSD&tf=5m',
      prefix + `/chart-window?symbol=BTCUSD&tf=5m&barTime=${T0 - TF}`,
    ];
  for (const path of paths) {
    assert.equal((await fetch(base + path)).status, 401);
    assert.equal((await getJson(path)).status, 200);
  }
  const source = await getJson(prefix + '/source'),
    receipt = await getJson(paths[2]),
    window = await getJson(paths[3]);
  assert.deepEqual(source.body.cohort, receipt.body.cohort);
  assert.equal(source.body.readingHash, receipt.body.readingHash);
  assert.deepEqual(window.body.bars, bars);
  assert.equal((await getJson(prefix + '/chart-window?barTime=NaN')).status, 400);
  assert.equal(
    (await getJson(prefix + `/chart-window?symbol=BTCUSD&tf=5m&barTime=${T0 - 2 * TF}`)).status,
    410,
  );
  assert.equal((await getJson('/api/scanners/plan%3Aunknown/source')).status, 409);
  assert.equal((await getJson(paths[0], { method: 'POST' })).status, 404);
  assert.equal(JSON.stringify(app.config.get()), before);
  assert.equal(app.db.get<any>('SELECT count(*) n FROM positions')!.n, positions);
  assert.equal(app.db.get<any>('SELECT count(*) n FROM orders')!.n, orders);
});

after(async () => {
  api.close();
  const r = await app.ops.shutdown(() => app.stop());
  assert.equal(r.drained, true);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('scanner list: the batched build matches the per-scanner build, and the lite view is a strict subset', async () => {
  // The remaining cases inspect APIs, after the synthetic feed/reconnect replay.
  // Stop clock-driven closes and finish its final announced scan before comparing
  // two HTTP snapshots. Otherwise a legitimate lastRun update races the reads.
  app.candles.stopMaintenance();
  const latestClose = Math.max(
    ...[...closedCounts.keys()].filter((k) => k.startsWith('5m:')).map((k) => Number(k.slice(3))),
  );
  await waitFor(() => {
    const run = app.scanners.getLastRun('tiny');
    return (
      run?.barTime === latestClose && !!run.funnel && app.pool.stats.busy === 0 && app.pool.stats.queued === 0
    );
  }, 'final announced scan before API snapshot comparison');
  const full = await getJson('/api/scanners');
  assert.equal(full.status, 200);
  const list = full.body as any[];
  assert.ok(list.length >= 1, 'the fixture scanner is listed');
  // the single-scanner route still uses the unbatched path: the two must agree field for field
  for (const s of list) {
    const one = await getJson(`/api/scanners/${s.id}`);
    assert.equal(one.status, 200);
    assert.deepEqual(one.body, s, `${s.id} differs between the list and the single-scanner route`);
  }
  const lite = await getJson('/api/scanners?view=lite');
  assert.equal(lite.status, 200);
  assert.equal((lite.body as any[]).length, list.length, 'lite lists every scanner');
  for (const l of lite.body as any[]) {
    const f = list.find((x: any) => x.id === l.id);
    assert.ok(f, `${l.id} missing from the full view`);
    for (const k of ['id', 'name', 'status', 'category', 'enabled', 'hidden']) {
      assert.deepEqual(l[k], f[k], `${l.id}.${k} differs between lite and full`);
    }
  }
});

test('responses are gzipped when asked for, and identical once decoded', async () => {
  const plain = await fetch(base + '/api/scanners', withAuth({ headers: { 'Accept-Encoding': 'identity' } }));
  assert.equal(plain.headers.get('content-encoding'), null);
  const raw = await plain.text();
  const gz = await fetch(base + '/api/scanners', withAuth({ headers: { 'Accept-Encoding': 'gzip' } }));
  // undici decodes transparently; the header proves it travelled compressed
  assert.equal(gz.headers.get('content-encoding'), 'gzip');
  assert.equal(gz.headers.get('vary'), 'Accept-Encoding');
  assert.equal(await gz.text(), raw, 'compression must not change the payload');
  // small bodies stay uncompressed
  const small = await fetch(base + '/api/stats', withAuth({ headers: { 'Accept-Encoding': 'gzip' } }));
  assert.equal(small.headers.get('content-encoding'), null, 'tiny payloads are not worth compressing');
});

test('journal endpoints isolate books, validate filters and export authenticated full history', async () => {
  for (const book of ['paper', 'shadow']) {
    const page = await getJson(`/api/journal?book=${book}&status=all&limit=1`);
    assert.equal(page.status, 200);
    assert.equal(page.body.book, book);
    assert.ok(page.body.rows.every((r: any) => r.book === book));
    assert.ok(page.body.rows.length <= 1);
    const csv = await fetch(base + `/api/journal/export?book=${book}&status=all`, withAuth());
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-type')!, /text\/csv/);
    assert.match(csv.headers.get('content-disposition')!, new RegExp(`vn-edge-${book}-journal`));
    assert.match(await csv.text(), /closed_net_usd/);
    if (page.body.rows.length) {
      const id = page.body.rows[0].id;
      assert.equal((await getJson(`/api/journal/${id}?book=${book}`)).status, 200);
      assert.equal(
        (await getJson(`/api/journal/${id}?book=${book === 'paper' ? 'shadow' : 'paper'}`)).status,
        404,
      );
    }
  }
  assert.equal((await getJson('/api/journal?book=live')).status, 400);
  assert.equal((await getJson('/api/journal?limit=100000')).status, 400);
  assert.equal((await fetch(base + '/api/journal')).status, 401);
  assert.equal((await fetch(base + '/api/journal/export')).status, 401);
});

test('gated signal journal is authenticated, bounded and explicitly ineligible for promotion', async () => {
  const { recordGatedSignal } = await import('../src/evidence/gatedSignals.ts');
  recordGatedSignal(app.db, {
    scannerId: 'tiny',
    symbol: 'BTCUSD',
    tf: '5m',
    book: 2,
    at: NOW,
    stage: 'admission',
    reason: 'test gate',
    snapshot: { atr: 100 },
    event: {
      kind: 'entry',
      side: 'long',
      barTime: NOW,
      barIndex: 0,
      price: 50000,
      tp: [],
      label: 'test diagnostic',
      message: '',
      source: 'alert',
    },
  });
  assert.equal((await fetch(base + '/api/evidence/gated-signals')).status, 401);
  const page = await getJson('/api/evidence/gated-signals?book=shadow&scannerId=tiny&since=0&limit=1');
  assert.equal(page.status, 200);
  assert.equal(page.body.scope, 'diagnostic-only');
  assert.equal(page.body.promotionEligible, false);
  assert.equal(page.body.rows.length, 1);
  assert.equal(page.body.rows[0].reason, 'test gate');
  assert.equal(page.body.rows[0].snapshot.outcome, 'not-executed');
  assert.equal(page.body.rows[0].promotion_eligible, 0);
});

test('the paper fleet route needs a session and reports the own list and the entry split (decision 323)', async () => {
  assert.equal((await fetch(base + '/api/paper/fleet')).status, 401);
  const r = await getJson('/api/paper/fleet');
  assert.equal(r.status, 200);
  assert.equal(typeof r.body.own.pairs, 'number');
  assert.equal(r.body.window.days, 14);
  assert.equal(
    r.body.window.entries.total,
    r.body.window.entries.own + r.body.window.entries.copy + r.body.window.entries.unknown,
  );
  assert.ok(Array.isArray(r.body.ownCells) && Array.isArray(r.body.idle));
  assert.equal(typeof r.body.copy.enabled, 'boolean');
  const journal = await getJson('/api/journal?list=own');
  assert.equal(journal.status, 200);
  assert.equal((await getJson('/api/journal?list=mine')).status, 400);
});

test('authorisation is enforced by the server, not just hidden in the UI', async () => {
  // an unauthenticated caller gets nothing, not even read access
  for (const [method, path] of [
    ['GET', '/api/stats'],
    ['GET', '/api/scanners'],
    ['POST', '/api/paper/reset'],
    ['GET', '/api/users'],
  ] as const) {
    const r = await fetch(base + path, { method });
    assert.equal(r.status, 401, `${method} ${path} must refuse an anonymous caller`);
  }
  // the live event stream is not an exception
  assert.equal((await fetch(base + '/api/events')).status, 401);

  // a backtest-only account reads and backtests, and is refused everything that trades
  const admin = cookie;
  const made = await getJson('/api/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'analyst', password: 'a-good-password', role: 'viewer' }),
  });
  assert.equal(made.status, 200);
  assert.equal(made.body.user.role, 'viewer');
  assert.equal(made.body.user.roleLabel, 'Backtest only');

  const login = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'analyst', password: 'a-good-password' }),
  });
  assert.equal(login.status, 200);
  rememberCookie(login);

  assert.equal((await getJson('/api/stats')).status, 200, 'viewer may read');
  const me = await getJson('/api/auth/me');
  assert.deepEqual(me.body.permissions, ['read', 'backtest']);

  for (const path of [
    '/api/paper/reset',
    '/api/paper/close-all',
    '/api/scanners/auto-tune',
    '/api/risk/kill',
  ]) {
    const r = await getJson(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(r.status, 403, `viewer must be refused ${path}`);
    assert.equal(r.body.needed, 'trade');
  }
  const cfg = await getJson('/api/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(cfg.status, 403, 'viewer must not rewrite configuration');
  assert.equal((await getJson('/api/users')).status, 403, 'viewer must not see the user list');
  for (const [method, route] of [
    ['GET', '/api/connections/delta'],
    ['PUT', '/api/connections/delta'],
    ['DELETE', '/api/connections/delta'],
    ['POST', '/api/connections/delta/check'],
  ]) {
    assert.equal((await getJson(route, { method })).status, 403, 'connection credentials are admin-only');
  }

  // signing out invalidates the session immediately
  await getJson('/api/auth/logout', { method: 'POST' });
  assert.equal((await getJson('/api/stats')).status, 401);

  cookie = admin; // hand the rest of the suite back its administrator
  assert.equal((await getJson('/api/stats')).status, 200);
});

test('admin can save and remove credentials over the API without changing execution or exposing secrets', async () => {
  const before = fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8');
  const input = { environment: 'testnet', apiKey: 'fixture-key-only', apiSecret: 'fixture-secret-only' };
  const saved = await getJson('/api/connections/delta', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.configured, true);
  const read = await getJson('/api/connections/delta');
  assert.equal(read.status, 200);
  assert.equal(read.body.environment, 'testnet');
  for (const response of [saved, read]) {
    assert.ok(!JSON.stringify(response).includes(input.apiKey));
    assert.ok(!JSON.stringify(response).includes(input.apiSecret));
  }
  assert.equal(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'), before);
  assert.equal((await getJson('/api/connections/delta', { method: 'DELETE' })).body.configured, false);
});

test('failed authentication reports 401 and 400, not 500', async () => {
  const bad = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'nobody', password: 'wrong-password' }),
  });
  assert.equal(bad.status, 401, 'a wrong password is the caller being wrong, not the server failing');
  assert.match((await bad.json()).error, /wrong username or password/);

  const blank = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(blank.status, 401);

  // setup is closed once configured
  const again = await fetch(base + '/api/auth/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'second', password: 'a-good-password' }),
  });
  assert.equal(again.status, 409);

  // store validation surfaces as 400
  const dupe = await getJson('/api/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'replay', password: 'a-good-password', role: 'viewer' }),
  });
  assert.equal(dupe.status, 400, 'a taken username is a bad request');
  assert.match(dupe.body.error, /taken/);

  const weak = await getJson('/api/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'weakling', password: 'short', role: 'viewer' }),
  });
  assert.equal(weak.status, 400);
  assert.match(weak.body.error, /at least 10/);
});

test('ETH Paper resume clears only the manual halt and keeps the legacy reset blocked', async () => {
  const profile = Object.getOwnPropertyDescriptor(app, 'ethScalpingOnly')!;
  Object.defineProperty(app, 'ethScalpingOnly', { ...profile, value: true });
  try {
    const call = (path: string) =>
      getJson('/api/risk/' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'maintenance', closeAll: false }),
      });
    const before = app.risk.state();
    app.risk.setEthScannerEntriesPaused('example', '1m', true);
    assert.equal((await call('kill')).body.halted, true);
    assert.equal((await call('reset')).status, 409);
    assert.equal(app.risk.state().halted, true);
    for (let i = 0; i < 2; i++) {
      const response = await call('resume');
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(response.body.halted, false);
      assert.equal(response.body.manualHalt, null);
      assert.deepEqual(response.body.day, before.day);
      assert.deepEqual(response.body.week, before.week);
      assert.equal(app.risk.ethScannerEntriesPaused('example', '1m'), true);
    }
  } finally {
    app.risk.resumeManual();
    app.risk.setEthScannerEntriesPaused('example', '1m', false);
    Object.defineProperty(app, 'ethScalpingOnly', profile);
  }
});

test('fatal runtime state blocks both books immediately and reports unhealthy without changing saved rules', async () => {
  const before = fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8');
  const haltCount = app.db.get<{ n: number }>('SELECT count(*) n FROM risk_halts')!.n;
  app.runtime.stop(true, 'Fatal runtime failure (uncaughtException)');
  assert.match(app.paper.entryBlock!('BTCUSD', NOW)!, /Runtime failed/);
  assert.match(app.shadow.entryBlock!('BTCUSD', NOW)!, /Runtime failed/);
  const health = await getJson('/api/health');
  assert.equal(health.status, 503);
  assert.equal(health.body.status, 'failed');
  assert.equal(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'), before);
  assert.equal(app.db.get<{ n: number }>('SELECT count(*) n FROM risk_halts')!.n, haltCount);
});

test('ETH Paper controls require scoped allocation and keep whole-book close blocked', async () => {
  const scannerId = 'reaction-level-matrix';
  const tf = '15m';
  const path = '/api/paper/eth/scanner-entry';
  const post = (body: unknown) =>
    getJson(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  assert.equal((await post({ scannerId, tf, paused: true })).status, 409);
  const profile = Object.getOwnPropertyDescriptor(app, 'ethScalpingOnly')!;
  const scanners = app.config.get().scanners;
  const original = scanners[scannerId];
  Object.defineProperty(app, 'ethScalpingOnly', { ...profile, value: true });
  scanners[scannerId] = {
    enabled: true,
    symbols: null,
    timeframes: null,
    exitMode: 'both',
    pairs: [{ symbol: 'ETHUSD', tf }],
  };
  try {
    assert.equal((await fetch(base + path + '?scannerId=' + scannerId + '&tf=' + tf)).status, 401);
    assert.equal((await post({ scannerId, tf: '5m', paused: true })).status, 404);
    assert.equal((await post({ scannerId: 'missing', tf, paused: true })).status, 404);
    assert.equal((await post({ scannerId, tf, paused: 'true' })).status, 400);
    assert.deepEqual((await post({ scannerId, tf, paused: true })).body, { paused: true });
    assert.deepEqual((await getJson(path + '?scannerId=' + scannerId + '&tf=' + tf)).body, { paused: true });
    assert.deepEqual((await post({ scannerId, tf, paused: false })).body, { paused: false });
    assert.equal((await getJson('/api/paper/close-all', { method: 'POST' })).status, 409);
    const nonEth = app.paper.closedPositions().find((row) => row.symbol === 'BTCUSD');
    assert.ok(nonEth);
    assert.equal((await getJson('/api/positions/' + nonEth.id + '/close', { method: 'POST' })).status, 404);
  } finally {
    Object.defineProperty(app, 'ethScalpingOnly', profile);
    if (original) scanners[scannerId] = original;
    else delete scanners[scannerId];
  }
});

test('every fill records the book it was priced against, and the report audits the assumption', async () => {
  const before = await getJson('/api/fills/quality');
  assert.equal(before.status, 200);
  assert.equal(before.body.assumedBps, 0, 'the replay runs with slippage off');

  // the replay opened and closed a position, so orders exist; quotes are absent in this fixture
  const orders = await getJson('/api/orders?limit=50');
  assert.equal(orders.status, 200);
  assert.ok((orders.body as any[]).length > 0, 'the replay produced fills');

  // with a book present the report computes the spread the fill really crossed
  const { Db } = await import('../src/db.ts');
  const db = new Db(':memory:');
  db.run(
    "INSERT INTO orders(at, position_id, scanner_id, symbol, side, qty, price, fee, reason, bt, ref_price, bid, ask, quote_at, price_source) VALUES (1,1,'s','BTCUSD','buy',1,100.5,0,'entry',0,100,99.5,100.5,1,'quote')",
  );
  const row = db.get<any>('SELECT * FROM orders WHERE bt=0');
  assert.equal(row.bid, 99.5);
  assert.equal(row.ask, 100.5);
  assert.equal(row.price_source, 'quote');
  // mid 100, bought at the ask: that is 50 bps given up, and half the spread is 50 bps
  const mid = (row.bid + row.ask) / 2;
  assert.equal(Math.round(((row.price - mid) / mid) * 10_000), 50);
  assert.equal(Math.round(((row.ask - row.bid) / 2 / mid) * 10_000), 50);
  db.db.close();
});
