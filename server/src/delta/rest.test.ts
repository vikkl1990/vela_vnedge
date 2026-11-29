import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DeltaRest, DeltaRequestError } from './rest.ts';

test('authenticated retries refresh signatures after server delays', async (t) => {
  let now = 100000,
    calls = 0;
  const timestamps: string[] = [];
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (_url: any, init: any) => {
    timestamps.push(init.headers.timestamp);
    if (++calls === 1) {
      now += 10000;
      return new Response('{}', { status: 503 });
    }
    return new Response(JSON.stringify({ success: true, result: [] }));
  });
  await new DeltaRest({ apiKey: 'test', apiSecret: 'test' }).wallet();
  assert.deepEqual(timestamps, ['100', '110']);
});

test('rate limit reset header controls retry delay and mutations with zero retries are not retried', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () =>
    ++calls === 1
      ? new Response('{}', { status: 429, headers: { 'X-RATE-LIMIT-RESET': '1' } })
      : new Response('{"result":[]}'),
  );
  await new DeltaRest().tickers();
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(
    new DeltaRest({ apiKey: 'test', apiSecret: 'test' }).placeOrder({
      product_id: 27,
      size: 1,
      side: 'buy',
      order_type: 'market_order',
    }),
    /rate limited/,
  );
  assert.equal(calls, 1);
});

test('open orders reads every cursor page and fails on a repeated cursor', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: any) => {
    calls++;
    if (calls === 1) return new Response('{"result":[{"id":1}],"meta":{"after":"next"}}');
    assert.equal(new URL(url).searchParams.get('after'), 'next');
    return new Response('{"result":[{"id":2}],"meta":{}}');
  });
  const rest = new DeltaRest({ apiKey: 'test', apiSecret: 'test' });
  assert.deepEqual(await rest.openOrders(), [{ id: 1 }, { id: 2 }]);
  t.mock.method(globalThis, 'fetch', async () => new Response('{"result":[],"meta":{"after":"stuck"}}'));
  await assert.rejects(rest.openOrders(), /repeated pagination cursor/);
});

test('thin candle pages continue backwards and respect the requested time window', async (t) => {
  let calls = 0;
  const bar = (time: number) => ({ time, open: 1, high: 1, low: 1, close: 1, volume: 1 });
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(JSON.stringify({ result: ++calls === 1 ? [bar(300), bar(200)] : [bar(100), bar(50)] })),
  );
  assert.deepEqual(
    (await new DeltaRest().candles('BTCUSD', '1m', 100, 250)).map((b) => b.time),
    [100, 200],
  );
});

test('order mutations preserve ambiguity on server errors and malformed acknowledgements without retrying', async (t) => {
  const rest = new DeltaRest({ apiKey: 'test', apiSecret: 'test' });
  for (const [status, body, definitive] of [
    [502, '{"success":false,"error":{"code":"gateway_error"}}', false],
    [200, '<html>upstream failed</html>', false],
    [400, '{"success":false,"error":{"code":"insufficient_margin"}}', true],
    [408, '{"error":{"code":"timeout"}}', false],
    [400, '{"error":{"code":"offset_by_reduce_only"}}', false],
  ] as const) {
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      calls++;
      return new Response(body, { status });
    });
    await assert.rejects(
      rest.placeOrder({ product_id: 27, size: 1, side: 'buy', order_type: 'market_order' }),
      (e) => e instanceof DeltaRequestError && e.definitive === definitive,
    );
    assert.equal(calls, 1);
  }
});

test('product refresh rejects incomplete pagination and retains the last complete catalogue', async (t) => {
  const rest = new DeltaRest();
  let calls = 0;
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response(JSON.stringify({ result: [{ symbol: 'BTCUSD', id: 27 }], meta: {} })),
  );
  const original = await rest.products();
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return new Response(
      JSON.stringify({ result: [{ symbol: 'ETHUSD', id: 3136 }], meta: { after: 'stuck' } }),
    );
  });
  await assert.rejects(rest.products(true), /repeated.*cursor/);
  assert.equal(calls, 2);
  assert.equal(await rest.products(), original);
});

test('product refresh never treats malformed or truncated responses as a complete universe', async (t) => {
  for (const response of [{ result: {} }, { result: [], meta: { after: 'more' } }]) {
    t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(response)));
    await assert.rejects(new DeltaRest().products(), /invalid|empty.*cursor/);
  }
  let page = 0;
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(JSON.stringify({ result: [{ symbol: 'BTCUSD' }], meta: { after: String(++page) } })),
  );
  await assert.rejects(new DeltaRest().products(), /pagination limit/);
});

test('concurrent forced product refreshes share the same request', async (t) => {
  let finish!: (r: Response) => void,
    calls = 0;
  t.mock.method(globalThis, 'fetch', () => {
    calls++;
    return new Promise<Response>((resolve) => {
      finish = resolve;
    });
  });
  const rest = new DeltaRest(),
    a = rest.products(true),
    b = rest.products(true);
  finish(new Response('{"result":[{"symbol":"BTCUSD"}],"meta":{}}'));
  assert.equal(calls, 1);
  assert.equal(await a, await b);
});

test('revalidation waits for an older in-flight catalogue then requests a fresh one', async (t) => {
  let finish!: (r: Response) => void,
    calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls === 1)
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    return new Response('{"result":[{"symbol":"BTCUSD","trading_status":"disrupted_post_only"}],"meta":{}}');
  });
  const rest = new DeltaRest(),
    old = rest.products(true),
    fresh = rest.revalidateProducts();
  finish(new Response('{"result":[{"symbol":"BTCUSD","trading_status":"operational"}],"meta":{}}'));
  assert.equal((await old).get('BTCUSD')?.trading_status, 'operational');
  assert.equal((await fresh).get('BTCUSD')?.trading_status, 'disrupted_post_only');
  assert.equal(calls, 2);
});
