import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';

test('Meme controls require trade permission on the reporting API and never forward to the ETH engine', async (t) => {
  const dir = mkdtempSync('/tmp/vne-meme-');
  process.env.VNEDGE_DATA_DIR = dir;
  process.env.VNEDGE_WORKERS = '1';
  process.env.VNEDGE_LOG_FILE = '0';
  const { App } = await import('../src/app.ts');
  const { DeltaFeed } = await import('../src/delta/ws.ts');
  const { ApiServer } = await import('../src/api/server.ts');
  const { EXTENSIONS } = await import('../src/api/extensions.ts');
  const { SESSION_COOKIE } = await import('../src/auth/routes.ts');
  const { registerMeme } = await import('../src/isolation/memeRoutes.ts');
  const { Db } = await import('../src/db.ts');
  const feed = new DeltaFeed();
  feed.start = () => {};
  const source = new App({ feed });
  await source.stop();
  const authDb = new Db(join(dir, 'auth.db'));
  const commands: string[] = [];
  const control = createServer((req, res) => {
    commands.push(req.url ?? '');
    res.end('ok');
  });
  control.listen(join(dir, 'controls.sock'));
  await once(control, 'listening');
  writeFileSync(
    join(dir, 'view.json'),
    JSON.stringify({
      at: Date.now(),
      version: 1,
      desk: 'meme',
      mode: 'paper',
      symbols: [],
      positions: [],
      rows: [],
    }),
  );
  const extra: (typeof EXTENSIONS)[number] = (add) => registerMeme(add, () => {}, dir);
  EXTENSIONS.push(extra);
  const model = Object.create(source, {
    ethScalpingOnly: { value: true },
    db: { value: Object.create(source.db, { readOnly: { value: true } }) },
  });
  let forwarded = 0;
  const api = new ApiServer(model, {
    authDb,
    forward: async () => {
      forwarded++;
      throw Error('unexpected engine write');
    },
  });
  EXTENSIONS.pop();
  t.after(() => {
    api.close();
    control.close();
    authDb.db.close();
    source.db.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await api.listen(0);
  const origin = 'http://127.0.0.1:' + (api as any).server.address().port;
  const endpoint = origin + '/api/paper/desks/meme';
  const session = (role: 'viewer' | 'trader') => {
    const user = api.auth.createUser({
      username: 'sample-' + role,
      password: 'owned-fixture-password-123!',
      role,
    });
    return SESSION_COOKIE + '=' + api.auth.startSession(user.id).token;
  };
  const trader = session('trader'),
    viewer = session('viewer');
  const post = (cookie: string, action: string, path = endpoint + '/control') =>
    fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin },
      body: JSON.stringify({ action }),
    });
  assert.equal((await fetch(endpoint)).status, 401);
  assert.equal((await fetch(endpoint, { headers: { cookie: viewer } })).status, 200);
  assert.equal((await post(viewer, 'pause')).status, 403);
  assert.equal((await post(trader, 'open')).status, 400);
  assert.equal((await post(trader, 'pause', endpoint + '/other')).status, 409);
  assert.equal((await post(trader, 'pause')).status, 200);
  assert.equal((await post(trader, 'resume')).status, 200);
  assert.equal(forwarded, 0);
  assert.deepEqual(commands, ['/pause', '/resume']);
});
