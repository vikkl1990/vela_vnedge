import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { registerTrend } from './trendRoutes.ts';
import { TREND_SYMBOLS } from '../../../shared/trend.ts';

test('Trend desk serves only a current, well-formed Paper view and exposes no control route', (t) => {
  const d = mkdtempSync('/tmp/trend-api-');
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const routes = new Map<string, Function>();
  let paper = false;
  registerTrend(
    (method, route, fn) => routes.set(method + ' ' + route, fn),
    () => assert(paper),
    d,
  );
  assert.deepEqual([...routes.keys()], ['GET /api/paper/desks/trend']);
  const view = routes.get('GET /api/paper/desks/trend')!;
  const at = Date.now();
  const write = (over: object) =>
    writeFileSync(
      join(d, 'view.json'),
      JSON.stringify({
        version: 1,
        desk: 'trend',
        mode: 'paper',
        at,
        balance: 1000,
        rows: TREND_SYMBOLS.map((symbol) => ({ symbol })),
        positions: [],
        trades: [],
        ...over,
      }),
    );
  assert.throws(() => view(), 'no file and not the Paper profile');
  write({});
  assert.throws(() => view(), 'the profile check comes first');
  paper = true;
  const ok = view();
  assert.equal(ok.desk, 'trend');
  assert.ok(ok.servedAt >= at);
  for (const bad of [
    { at: at - 31_000 },
    { at: at + 60_000 },
    { desk: 'meme' },
    { mode: 'live' },
    { version: 2 },
    { balance: null },
    { rows: [] },
    { positions: null },
  ]) {
    write(bad);
    assert.throws(
      () => view(),
      (e: any) => e.status === 503,
      JSON.stringify(bad),
    );
  }
  writeFileSync(join(d, 'view.json'), '{not json');
  assert.throws(
    () => view(),
    (e: any) => e.status === 503,
  );
});
