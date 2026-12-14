import { test } from 'node:test';
import assert from 'node:assert/strict';
import { subscribeRealtime, syncExecutionDepth, wireTradingStatus, readPaperExitBook } from './wiring.ts';
import { EventEmitter } from 'node:events';
import { TradingStatus } from '../delta/tradingStatus.ts';

test('maintenance completion discards an in-flight catalogue and immediately requests a fresh one', async (t) => {
  const at = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ['Date'], now: at });
  const feed = Object.assign(new EventEmitter(), { connected: true });
  const status = new TradingStatus();
  const pending: Array<(products: Map<string, any>) => void> = [];
  let refreshes = 0;
  const stop = wireTradingStatus(
    {
      feed,
      rest: {
        revalidateProducts: () => {
          refreshes++;
          return new Promise<Map<string, any>>((resolve) => pending.push(resolve));
        },
        products: () => {
          throw new Error('Recovery must force a new observation');
        },
      },
    } as any,
    status,
  );
  t.after(stop);
  feed.emit('status', { connected: true });
  feed.emit('system_status', { status: 'live', event: 'snapshot', timestamp: at * 1000 });
  assert.equal(refreshes, 1);
  t.mock.timers.setTime(at + 1000);
  feed.emit('system_status', {
    status: 'maintenance',
    event: 'maintenance_started',
    timestamp: (at + 1000) * 1000,
  });
  t.mock.timers.setTime(at + 2000);
  feed.emit('system_status', {
    status: 'live',
    event: 'maintenance_finished',
    timestamp: (at + 2000) * 1000,
  });
  assert.match(status.block('BTCUSD')!, /unknown or stale/);
  pending.shift()!(new Map([['BTCUSD', { symbol: 'BTCUSD', trading_status: 'operational' }]]));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(refreshes, 2, 'completion queued a fresh observation without waiting a minute');
  assert.match(status.block('BTCUSD')!, /unknown or stale/, 'pre-maintenance result must not unblock');
  pending.shift()!(new Map([['BTCUSD', { symbol: 'BTCUSD', trading_status: 'operational' }]]));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(status.block('BTCUSD'), null);
  stop();
  assert.equal(feed.listenerCount('system_status'), 0);
});
test('L1 subscriptions include held and pending markets from both books even after scanner removal', () => {
  const seen = new Map<string, string[]>();
  subscribeRealtime({
    resolvedSymbols: ['BTCUSD'],
    scanners: { requiredSeries: () => [] },
    paper: { openPositions: () => [{ symbol: 'ETHUSD' }], pendingEntries: () => [{ symbol: 'SOLUSD' }] },
    shadow: { openPositions: () => [{ symbol: 'AINUSD' }], pendingEntries: () => [{ symbol: 'ETHUSD' }] },
    incubator: { symbols: () => ['BTCUSD', 'XRPUSD'] },
    orderFlow: { symbols: ['BTCUSD'] },
    depthRecorder: { symbols: ['BTCUSD'], setSymbols: () => {} },
    feed: { subscribe: (ch: string, sy: string[]) => seen.set(ch, sy), unsubscribe: () => {} },
  } as any);
  assert.deepEqual(seen.get('ob_l1'), [
    'BTCUSD',
    'ETHUSD',
    'AINUSD',
    'SOLUSD',
    'XRPUSD',
    'ARIAUSD',
    'INITUSD',
    'PARTIUSD',
    'EVAAUSD',
  ]);
  assert.deepEqual(seen.get('all_trades'), seen.get('ob_l1'));
});

const channels = ['v2/ticker', 'ob_l1', 'all_trades', 'mark_price', 'funding_rate'];
function allocationFixture() {
  const seen = new Map<string, string[]>();
  const required: Array<{ symbol: string; tf: string }> = [];
  const emptyBook = { openPositions: () => [], pendingEntries: () => [] };
  return {
    seen,
    required,
    app: {
      resolvedSymbols: ['BTCUSD'],
      scanners: { requiredSeries: () => required },
      paper: emptyBook,
      shadow: emptyBook,
      incubator: { symbols: () => [] },
      orderFlow: { symbols: ['BTCUSD'] },
      depthRecorder: { symbols: ['BTCUSD'], setSymbols: () => {} },
      feed: {
        subscribe: (channel: string, symbols: string[]) => seen.set(channel, symbols),
        unsubscribe: () => {},
      },
    },
  };
}

test('explicit paper allocations receive execution feeds before any order exists, without shadow ownership', () => {
  const { seen, required, app } = allocationFixture();
  required.push(
    { symbol: 'PARTIUSD', tf: '1h' },
    { symbol: 'LTCUSD', tf: '1h' },
    { symbol: 'PARTIUSD', tf: '15m' },
  );
  subscribeRealtime(app as any);
  for (const channel of channels)
    assert.deepEqual(
      seen.get(channel),
      ['BTCUSD', 'PARTIUSD', 'LTCUSD', 'ARIAUSD', 'INITUSD', 'EVAAUSD', 'SOLUSD'],
      channel,
    );
  assert.deepEqual(
    seen.get('ob_updates'),
    ['BTCUSD', 'ETHUSD', 'SOLUSD', 'PARTIUSD', 'LTCUSD'],
    'account allocations have verified streaming depth before their first stop',
  );
});

test('a newly activated paper allocation gets execution feeds on configuration refresh', () => {
  const { seen, required, app } = allocationFixture();
  subscribeRealtime(app as any);
  required.push({ symbol: 'AAVEUSD', tf: '15m' });
  subscribeRealtime(app as any);
  for (const channel of channels)
    assert.deepEqual(
      seen.get(channel),
      ['BTCUSD', 'AAVEUSD', 'ARIAUSD', 'INITUSD', 'PARTIUSD', 'EVAAUSD', 'SOLUSD'],
      channel,
    );
});

test('paper exit source prefers validated post-arrival depth, otherwise performs one bounded public read', async () => {
  const T = 1_800_000_000_000;
  let receivedAt = T;
  let calls = 0;
  const app = {
    depthRecorder: {
      bookAt: () => ({
        receivedAt,
        exchangeAt: receivedAt,
        bids: [{ price: 99, size: 2 }],
        asks: [{ price: 101, size: 2 }],
      }),
    },
    rest: {
      orderbook: async (symbol: string, depth: number, options: any) => {
        calls++;
        assert.equal(symbol, 'BTCUSD');
        assert.equal(depth, 100);
        assert.deepEqual(options, { retries: 0, timeoutMs: 2000 });
        return {
          last_updated_at: T * 1000,
          buy: [{ price: '98', size: 2 }],
          sell: [{ price: '102', size: 2 }],
        };
      },
    },
  } as any;
  assert.equal((await readPaperExitBook(app, 'BTCUSD', T - 1, () => T)).source, 'l2-websocket');
  assert.equal(calls, 0);
  receivedAt = T - 2;
  const r = await readPaperExitBook(app, 'BTCUSD', T - 1, () => T);
  assert.equal(r.source, 'l2-rest');
  assert.equal(r.exchangeAt, T);
  assert.equal(calls, 1);
});

test('execution depth preserves retained books, warms account exposure and bounds socket subscriptions', () => {
  const subscriptions: string[][] = [],
    removed: string[][] = [];
  const recorder = {
    symbols: ['BTCUSD', 'OLDUSD'],
    setSymbols(symbols: string[]) {
      this.symbols = [...symbols];
    },
  };
  const app = {
    paper: { openPositions: () => [{ symbol: 'AVAXUSD' }], pendingEntries: () => [{ symbol: 'PEPEUSD' }] },
    scanners: { requiredSeries: () => Array.from({ length: 120 }, (_, i) => ({ symbol: `PAIR${i}USD` })) },
    depthRecorder: recorder,
    feed: {
      subscribe: (_ch: string, s: string[]) => subscriptions.push(s),
      unsubscribe: (_ch: string, s: string[]) => removed.push(s),
    },
  };
  syncExecutionDepth(app as any);
  assert.equal(recorder.symbols.length, 100);
  assert.deepEqual(recorder.symbols.slice(0, 5), ['AVAXUSD', 'PEPEUSD', 'BTCUSD', 'ETHUSD', 'SOLUSD']);
  assert.deepEqual(removed, [['OLDUSD']]);
  assert.deepEqual(subscriptions, [recorder.symbols]);
});

test('ETH-only execution keeps the live scalp and drains legacy feeds when a position closes', () => {
  const { seen, app, required } = allocationFixture();
  const removed: string[] = [],
    untracked: string[] = [];
  let held = [{ symbol: 'SOLUSD' }];
  const scoped = {
    ...app,
    ethScalpingOnly: true,
    resolvedSymbols: ['ETHUSD'],
    shadow: { ...app.shadow, openPositions: () => held },
    orderFlow: { symbols: ['ETHUSD'] },
    feed: {
      ...app.feed,
      get subscriptions() {
        return [
          ...channels.flatMap((channel) => ['ETHUSD', 'SOLUSD', 'BTCUSD'].map((s) => `${s}:${channel}`)),
        ];
      },
      unsubscribe: (channel: string, symbols: string[]) =>
        removed.push(...symbols.map((s) => `${s}:${channel}`)),
    },
    candles: {
      tracked: () => [
        { symbol: 'ETHUSD', tf: '1m' },
        { symbol: 'SOLUSD', tf: '1h' },
      ],
      untrack: (symbol: string, tf: string) => untracked.push(`${symbol}:${tf}`),
    },
  };
  required.push({ symbol: 'ETHUSD', tf: '5m' });
  subscribeRealtime(scoped as any);
  for (const channel of [...channels, 'ob_updates'])
    assert.deepEqual(seen.get(channel), ['ETHUSD', 'SOLUSD']);
  assert.deepEqual(untracked, []);
  assert.ok(removed.includes('BTCUSD:mark_price'));
  held = [];
  subscribeRealtime(scoped as any);
  for (const channel of [...channels, 'ob_updates']) assert.deepEqual(seen.get(channel), ['ETHUSD']);
  assert.deepEqual(untracked, ['SOLUSD:1h']);
});
