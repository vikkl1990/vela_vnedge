import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { Db } from '../db.ts';
import { AuthStore } from '../auth/store.ts';
import { authDatabase } from './authDatabase.ts';
import { prepareControlSocket } from './controlSocket.ts';
import { EngineClient } from './client.ts';
import { EngineBridge } from './engineBridge.ts';
import { MIRROR_QUEUE_BYTES } from './protocol.ts';

function directory(t: any) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vne-iso-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

test('read-only journal opens without migrations and physically refuses financial writes', (t) => {
  const file = path.join(directory(t), 'journal.db'),
    writer = new Db(file);
  t.after(() => writer.db.close());
  writer.kvSet('held-policy', { id: 'unchanged' });
  const reader = new Db(file, { readOnly: true });
  t.after(() => reader.db.close());
  assert.deepEqual(reader.kvGet('held-policy'), { id: 'unchanged' });
  assert.throws(() => reader.kvSet('held-policy', { id: 'changed' }), /readonly/);
  assert.throws(() => reader.db.exec('DELETE FROM positions'), /readonly/);
  assert.throws(() => reader.db.exec('PRAGMA user_version=999'), /readonly/);
  writer.kvSet('next-trade', 1);
  assert.equal(reader.kvGet('next-trade'), 1);
});

test('authentication migration preserves cookies, roles and revocation without a financial writer lock', (t) => {
  const dir = directory(t),
    writer = new Db(path.join(dir, 'vnedge.db'));
  t.after(() => writer.db.close());
  const old = new AuthStore(writer),
    u = old.createUser({ username: 'owner', password: 'fixture-password-123', role: 'admin' });
  const session = old.startSession(u.id);
  const file = authDatabase(writer, dir),
    authDb = new Db(file, { schema: false });
  t.after(() => {
    try {
      authDb.db.close();
    } catch {}
  });
  const auth = new AuthStore(authDb),
    controlDb = new Db(file, { readOnly: true });
  t.after(() => {
    try {
      controlDb.db.close();
    } catch {}
  });
  const control = new AuthStore(controlDb);
  assert.equal(control.resolve(session.token)?.id, u.id);
  assert.equal(auth.resolve(session.token)?.role, 'admin');
  authDb.db.exec('BEGIN IMMEDIATE');
  writer.kvSet('execution-still-writes', true);
  authDb.db.exec('ROLLBACK');
  auth.revoke(session.token);
  assert.equal(control.resolve(session.token), null);
  assert.equal(authDatabase(writer, dir), file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  controlDb.db.close();
  authDb.db.close();
  // A migrated install must never recreate an empty auth store and allow a new first admin.
  fs.renameSync(file, file + '.saved');
  assert.throws(() => authDatabase(writer, dir), /missing/);
  fs.renameSync(file + '.saved', file);
  // closers above were deliberately exercised before moving files.
});

test('private control listener refuses to unlink an active listener or a regular file', async (t) => {
  const file = path.join(directory(t), 'control.sock');
  const server = net.createServer((s) => s.end());
  await new Promise<void>((r) => server.listen(file, r));
  await assert.rejects(prepareControlSocket(file), /active/);
  await new Promise<void>((r) => server.close(() => r()));
  fs.writeFileSync(file, 'do not remove');
  await assert.rejects(prepareControlSocket(file), /not a socket/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'do not remove');
});

function bridgeFixture(ethScalpingOnly = false) {
  const feed = new EventEmitter(),
    candles = new EventEmitter(),
    paper = new EventEmitter(),
    shadow = new EventEmitter();
  Object.assign(paper, { book: 0, marks: new Map() });
  Object.assign(shadow, { book: 2, marks: new Map() });
  let checkpoints = 0;
  const app: any = {
    ethScalpingOnly,
    feed,
    candles,
    paper,
    shadow,
    scanners: new EventEmitter(),
    depthRecorder: {
      addCapture: () => () => {},
      symbols: ['BTCUSD'],
      requestCheckpoint: () => checkpoints++,
    },
    tradeMonitor: {
      depth: {
        recorder: { addCapture: () => () => {}, symbols: ['BTCUSD'], requestCheckpoint: () => checkpoints++ },
      },
    },
    marks: { readSnapshot: () => ({}) },
    ops: { runtimeMetrics: () => ({}), metrics: { mirror: () => ({ runtime: {} }) } },
  };
  const bridge = new EngineBridge(app);
  (bridge as any).state = () => ({ ready: true });
  return { app, bridge, checkpoints: () => checkpoints };
}
class Response extends EventEmitter {
  lines: string[] = [];
  blocked = false;
  writeHead() {}
  write(s: string) {
    this.lines.push(s);
    return !this.blocked;
  }
  end() {}
  destroy() {
    this.emit('close');
  }
}

test('slow reporting consumer has a bounded mailbox; overflow invalidates depth and transport sequence stays monotonic', (t) => {
  const f = bridgeFixture();
  t.after(() => f.bridge.close());
  const res = new Response();
  f.bridge.handle({ method: 'GET' } as any, res as any, new URL('http://local/internal/stream'));
  res.blocked = true;
  const bridge = f.bridge as any;
  for (let i = 0; i < 100; i++) {
    bridge.offer('depth', String(i), { payload: 'x'.repeat(50000), i });
    bridge.flush();
  }
  assert.ok(f.bridge.status().queuedBytes <= MIRROR_QUEUE_BYTES);
  assert.ok(f.bridge.status().dropped > 0);
  res.blocked = false;
  res.emit('drain');
  const frames = res.lines.map((s) => JSON.parse(s));
  assert.ok(frames.filter((f) => f.kind === 'invalidate').length >= 2);
  assert.ok(f.checkpoints() >= 2);
  assert.ok(frames.every((f, i) => !i || f.sequence > frames[i - 1].sequence));
  assert.equal(f.bridge.status().queuedBytes, 0);
});

test('coalesced prices keep source receipt clocks and cannot reorder frame sequences', (t) => {
  const f = bridgeFixture();
  t.after(() => f.bridge.close());
  const res = new Response();
  f.bridge.handle({ method: 'GET' } as any, res as any, new URL('http://local/internal/stream'));
  const b = f.bridge as any,
    at = Date.now() - 2000;
  b.offer('price', 'BTCUSD', { at, price: 1 });
  b.offer('quote', 'ETHUSD', { at });
  b.offer('price', 'BTCUSD', { at, price: 2 });
  b.flush();
  const frames = res.lines.map((s) => JSON.parse(s));
  assert.equal(frames.filter((f) => f.kind === 'price').length, 1);
  assert.equal(frames.find((f) => f.kind === 'price').data.at, at);
  assert.equal(frames.find((f) => f.kind === 'price').data.price, 2);
  assert.ok(frames.every((f, i) => !i || f.sequence > frames[i - 1].sequence));
});

test('report client fails closed before connection and after stale state', async () => {
  const client = new EngineClient('/tmp/vnedge-does-not-exist.sock');
  assert.throws(() => client.assertFresh(), /unavailable/);
  client.state = { ready: true };
  client.lastStateAt = Date.now() - 10000;
  assert.equal(client.fresh, false);
  await assert.rejects(
    client.forward({ method: 'POST' } as any, {} as any, new URL('http://local/api/risk/kill'), {}),
    /unavailable/,
  );
  client.close();
});

test('a failed operator transport never automatically resubmits the command', async (t) => {
  const socket = path.join(directory(t), 'control.sock');
  let requests = 0;
  const server = http.createServer((req) => {
    requests++;
    req.socket.destroy();
  });
  await new Promise<void>((r) => server.listen(socket, r));
  t.after(() => server.close());
  const client = new EngineClient(socket);
  client.state = { ready: true };
  client.lastStateAt = Date.now();
  await assert.rejects(
    client.forward(
      { method: 'POST', headers: { cookie: 'fixture' } } as any,
      {} as any,
      new URL('http://local/api/risk/kill'),
      {},
    ),
    /check its journal/,
  );
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(requests, 1);
  client.close();
});

test('an unfinished authentication migration cannot reuse stale roles or reopen setup', (t) => {
  const dir = directory(t),
    db = new Db(path.join(dir, 'vnedge.db'));
  t.after(() => db.db.close());
  fs.writeFileSync(path.join(dir, 'auth.db'), 'partial migration');
  assert.throws(() => authDatabase(db, dir), /unfinished authentication migration/);
  assert.equal(fs.existsSync(path.join(dir, 'auth-migration.json')), false);
});

test('reporting stream errors detach without escaping into execution', (t) => {
  const f = bridgeFixture();
  t.after(() => f.bridge.close());
  const res = new Response();
  f.bridge.handle({ method: 'GET' } as any, res as any, new URL('http://local/internal/stream'));
  assert.doesNotThrow(() => res.emit('error', Error('reporting process exited')));
  assert.equal(f.bridge.status().connected, false);
});

test('a new account connection revision invalidates the public bootstrap without changing trading config', (t) => {
  const f = bridgeFixture();
  t.after(() => f.bridge.close());
  let revision = 'old';
  const cfg = { alerts: { telegram: { botToken: 'private-fixture-token' } } };
  f.app.config = { get: () => cfg };
  f.app.rest = { productCache: new Map() };
  f.app.deltaConnection = { observationRevision: () => ({ environment: 'production', revision }) };
  const b = f.bridge as any;
  b.config();
  const first = JSON.parse(b.bootstrap);
  assert.equal(first.connectionRevision.revision, 'old');
  assert.equal(first.config.alerts.telegram.botToken, undefined);
  revision = 'new';
  b.connectionAt = 0;
  b.config();
  const next = JSON.parse(b.bootstrap);
  assert.equal(next.connectionRevision.revision, 'new');
  assert.ok(next.revision > first.revision);
  assert.equal(f.app.config.get(), cfg);
});

test('report freshness waits for actual new input without relabelling buffered stale state', async () => {
  const client = new EngineClient('/unused-private-socket');
  client.state = { ready: true };
  const old = Date.now() - 10000;
  client.lastStateAt = old;
  await assert.rejects(client.waitFresh(30), /Execution state unavailable/);
  assert.equal(client.lastStateAt, old);
  const timer = setTimeout(() => {
    client.lastStateAt = Date.now();
  }, 30);
  try {
    await client.waitFresh(200);
  } finally {
    clearTimeout(timer);
    client.close();
  }
  assert.equal(client.fresh, false);
  await assert.rejects(client.waitFresh(30), /Execution state unavailable/);
});

test('ETH close and partial fill hints are coalesced, private and Paper only', (t) => {
  const { app, bridge } = bridgeFixture(true);
  t.after(() => bridge.close());
  const res = new Response();
  bridge.handle({ method: 'GET' } as any, res as any, new URL('http://local/internal/stream'));
  for (const tf of ['1m', '1m', '3m'])
    app.scanners.emit('scanner', { lastRun: { symbol: 'ETHUSD', tf, private: true } });
  app.scanners.emit('scanner', { lastRun: { symbol: 'BTCUSD', tf: '15m' } });
  for (const at of [1, 2])
    app.paper.emit('order', { symbol: 'ETHUSD', at, qty: 1, reason: 'tp1', private: true });
  app.paper.emit('order', { symbol: 'ETHUSD', at: 3, qty: 0, reason: 'funding' });
  app.shadow.emit('order', { symbol: 'ETHUSD', at: 4, qty: 1 });
  app.paper.emit('order', { symbol: 'BTCUSD', at: 5, qty: 1 });
  (bridge as any).flush();
  const events = res.lines.map((s) => JSON.parse(s).data).filter((d) => d?.event?.startsWith('eth-'));
  assert.deepEqual(events, [
    { event: 'eth-scan', data: { tf: '1m' } },
    { event: 'eth-scan', data: { tf: '3m' } },
    { event: 'eth-fill', data: { at: 2 } },
  ]);
});
