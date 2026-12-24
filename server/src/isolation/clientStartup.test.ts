import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EngineClient } from './client.ts';

function socketPath(t: any) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vne-start-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return path.join(d, 'engine.sock');
}

test('API startup waits for an engine whose control socket is not listening yet', async (t) => {
  const socket = socketPath(t),
    client = new EngineClient(socket);
  // The engine and the API are restarted together; the socket appears a moment later.
  await assert.rejects(client.get('/internal/bootstrap'), { status: 503 });
  let calls = 0;
  const engine = http.createServer((_req, res) => {
    // Listening is not the same as ready: the first answer is still a refusal.
    if (++calls === 1) return void res.writeHead(503).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ generation: 'g1' }));
  });
  t.after(() => engine.close());
  const late = setTimeout(() => engine.listen(socket), 120);
  t.after(() => clearTimeout(late));
  assert.deepEqual(await client.getWhenReady('/internal/bootstrap', 5000, 40), { generation: 'g1' });
  assert.equal(calls, 2);
});

test('API startup still fails, with the transport error, when the engine never appears', async (t) => {
  const client = new EngineClient(socketPath(t)),
    started = Date.now();
  await assert.rejects(client.getWhenReady('/internal/bootstrap', 200, 40), { status: 503 });
  assert.ok(Date.now() - started < 2000);
});

test('a closed client stops waiting at once', async (t) => {
  const client = new EngineClient(socketPath(t));
  const pending = client.getWhenReady('/internal/bootstrap', 60000, 40);
  client.close();
  await assert.rejects(pending, { status: 503 });
});
