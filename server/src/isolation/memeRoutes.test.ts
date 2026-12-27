import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { once } from 'node:events';
import { forwardNames } from '../../../shared/meme.ts';
import { registerMeme } from './memeRoutes.ts';
import { permissionFor } from '../auth/routes.ts';
test('Meme desk requires current Paper view, exact market and timeframe, scoped trade commands', async (t) => {
  const d = mkdtempSync('/tmp/meme-api-');
  const received: string[] = [];
  const server = createServer((req, res) => {
    received.push(req.url + ' ' + req.headers['x-position']);
    res.end('ok');
  });
  t.after(() => {
    server.close();
    rmSync(d, { recursive: true, force: true });
  });
  server.listen(join(d, 'controls.sock'));
  await once(server, 'listening');
  const routes = new Map<string, Function>();
  let paper = false;
  registerMeme(
    (_, route, fn) => {
      routes.set(route, fn);
    },
    () => assert(paper),
    d,
    d,
    d,
  );
  const base = '/api/paper/desks/meme';
  const view = routes.get(base)!,
    chart = (s: string) => routes.get(base + '/chart')!({}, new URL('http://localhost/?' + s)),
    control = (arg: unknown) => routes.get(base + '/control')!({}, null, arg);
  const at = Date.now(),
    id = '3/1m/17/EMA 9/21/long';
  const write = (over: object) =>
    writeFileSync(
      join(d, 'view.json'),
      JSON.stringify({
        at,
        version: 1,
        desk: 'meme',
        mode: 'paper',
        symbols: ['DOGEUSD'],
        positions: [{ id }],
        rows: [{ symbol: 'DOGEUSD', tf: '1m', at }],
        ...over,
      }),
    );
  write({});
  assert.throws(() => view());
  paper = true;
  assert.equal(view().mode, 'paper');
  write({ start: at });
  const monitor = (over: object) =>
    writeFileSync(
      join(d, 'quant.json'),
      JSON.stringify({
        desk: 'meme',
        mode: 'research',
        version: 1,
        account: at,
        at,
        markets: 33,
        connected: true,
        seen: 12,
        complete: 1,
        rows: [],
        ...over,
      }),
    );
  monitor({});
  assert.equal(view().quant.seen, 12);
  for (const bad of [
    { account: 1 },
    { mode: 'paper' },
    { at: at - 9000 },
    { rows: [null] },
    { connected: 'yes' },
  ]) {
    monitor(bad);
    assert.equal(view().quant, undefined);
    assert.equal(view().mode, 'paper');
  }
  const through = Math.floor(at / 60000) * 60000;
  const account = through - 600000;
  write({ start: account });
  const rows = forwardNames.map((name) => ({
    name,
    setups: 2,
    pending: 0,
    open: 1,
    rejected: 0,
    filtered: 0,
    incomplete: 0,
    closed: 1,
    wins: 0,
    net: -1,
    pf: 0,
    days: 1,
    sharpe: null,
  }));
  const observation = (over: object) =>
    writeFileSync(
      join(d, 'forward.json'),
      JSON.stringify({
        account,
        version: 1,
        mode: 'observation',
        since: account + 1000,
        through,
        scanned: 5,
        expected: 5,
        missed: 0,
        rows,
        ...over,
      }),
    );
  observation({});
  assert.deepEqual(view().forward.rows, rows);
  assert.deepEqual(view().positions, [{ id }]);
  for (const bad of [
    { mode: 'paper' },
    { account: account - 1 },
    { through: through - 120000 },
    { through: through + 60000 },
    { rows: [rows[0], rows[0], ...rows.slice(2)] },
    { rows: [null] },
    { rows: [rows[0], { ...rows[1], wins: 2 }, ...rows.slice(2)] },
    { rows: [{ ...rows[0], filtered: 1 }, ...rows.slice(1)] },
  ]) {
    observation(bad);
    assert.equal(view().forward, undefined);
    assert.equal(view().mode, 'paper');
  }
  assert.deepEqual(received, []);
  assert.throws(() => chart('symbol=../view&tf=1m'));
  assert.throws(() => chart('symbol=ETHUSD&tf=1m'));
  assert.throws(() => chart('symbol=DOGEUSD&tf=2m'));
  writeFileSync(
    join(d, 'DOGEUSD-1m.json'),
    JSON.stringify({ symbol: 'DOGEUSD', tf: '1m', bars: [{ time: at - 60000 }] }),
  );
  assert.equal(chart('symbol=DOGEUSD&tf=1m').bars.length, 1);
  assert.equal(permissionFor('POST', base + '/control'), 'trade');
  assert.throws(() => control({ action: 'open' }));
  assert.throws(() => control({ action: 'close', id: 'ETH' }));
  await control({ action: 'pause' });
  await control({ action: 'resume' });
  await control({ action: 'close', id });
  assert.deepEqual(received, ['/pause ', '/resume ', '/close ' + id]);
  for (const bad of [{ mode: 'live' }, { desk: 'eth' }, { at: at - 60000 }]) {
    write(bad);
    assert.throws(() => view());
    assert.throws(() => control({ action: 'pause' }));
  }
});
