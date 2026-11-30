import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { fork, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

function waitMessage(child: ChildProcess, predicate: (m: any) => boolean, timeout = 60000): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      done();
      reject(Error('fixture IPC timeout'));
    }, timeout);
    const message = (m: any) => {
      if (predicate(m)) {
        done();
        resolve(m);
      }
    };
    const exit = (code: number | null) => {
      done();
      reject(Error(`fixture exited ${code}`));
    };
    const done = () => {
      clearTimeout(timer);
      child.off('message', message);
      child.off('exit', exit);
    };
    child.on('message', message);
    child.once('exit', exit);
  });
}
let sequence = 0;
function command(child: ChildProcess, command: string, extra = {}) {
  const id = ++sequence;
  const p = waitMessage(child, (m) => m.id === id);
  child.send({ command, id, ...extra });
  return p;
}
async function freePort() {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

test(
  'separate API can saturate, crash and restart during a full Pine burst without blocking causal paper fills',
  { timeout: 90000 },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vne-process-test-'));
    const env = {
      ...process.env,
      VNEDGE_DATA_DIR: dir,
      VNEDGE_WORKERS: '2',
      VNEDGE_LOG_FILE: '0',
      LOG_LEVEL: 'error',
      PORT: String(await freePort()),
      HOST: '127.0.0.1',
    };
    delete env.TELEGRAM_BOT_TOKEN;
    delete env.TELEGRAM_CHAT_ID;
    delete env.DELTA_API_KEY;
    delete env.DELTA_API_SECRET;
    const children: ChildProcess[] = [];
    let diagnostics = '';
    const spawn = (name: string) => {
      const c = fork(new URL(`./support/isolation-process-${name}.ts`, import.meta.url), [], {
        env,
        execArgv: ['--no-warnings'],
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      children.push(c);
      c.stdout?.on('data', (b) => {
        diagnostics = (diagnostics + b).slice(-8000);
      });
      c.stderr?.on('data', (b) => {
        diagnostics = (diagnostics + b).slice(-8000);
      });
      return c;
    };
    t.after(async () => {
      for (const c of children)
        if (c.exitCode === null) {
          c.kill('SIGCONT');
          c.kill('SIGKILL');
        }
      await delay(100);
      fs.rmSync(dir, { recursive: true, force: true });
    });
    try {
      const engine = spawn('engine'),
        ready = await waitMessage(engine, (m) => m.ready);
      let api = spawn('api');
      await waitMessage(api, (m) => m.ready);
      const { SESSION_COOKIE } = await import('../src/auth/routes.ts');
      const headers = { cookie: `${SESSION_COOKIE}=${ready.token}` };
      const base = `http://127.0.0.1:${env.PORT}`;
      for (let i = 0; i < 60; i++) {
        const r = await fetch(base + '/api/health', { headers });
        await r.arrayBuffer();
        if (r.ok) break;
        await delay(100);
      }
      for (const route of ['connections/telegram', 'connections/delta']) {
        const response = await fetch(base + '/api/' + route, { headers });
        assert.equal(response.status, 200, await response.text());
      }
      const crossSite = await fetch(base + '/api/connections/telegram', {
        headers: { ...headers, 'sec-fetch-site': 'cross-site' },
      });
      assert.equal(crossSite.status, 403);
      await crossSite.arrayBuffer();
      const wrongOrigin = await fetch(base + '/api/connections/telegram', {
        headers: { ...headers, origin: 'https://untrusted.invalid' },
      });
      assert.equal(wrongOrigin.status, 403);
      await wrongOrigin.arrayBuffer();
      const enter = await command(engine, 'entry');
      assert.ok(['opened', 'pending'].includes(enter.result?.action), JSON.stringify(enter));
      await delay(100);
      const before = await command(engine, 'status');
      assert.equal(before.open, 1);
      const scan = command(engine, 'scan', { count: 100 });
      // Dashboard-style concurrent reads run in the other process while Pine is busy.
      const requests = Array.from({ length: 40 }, (_, i) =>
        fetch(
          base +
            '/api/' +
            [
              'scanners',
              'stats',
              'gates',
              'learning',
              'journal',
              'execution-quality',
              'incubator',
              'trade-monitor',
            ][i % 8],
          { headers },
        ).then(async (r) => ({ status: r.status, body: (await r.text()).slice(0, 100) })),
      );
      const responses = await Promise.all(requests);
      assert.ok(
        responses.every((r) => r.status === 200),
        JSON.stringify(responses.filter((r) => r.status !== 200)),
      );
      const blocked = waitMessage(api, (m) => m.blocked);
      api.send({ command: 'block', ms: 6000 });
      await blocked;
      await delay(500);
      const stopped = await command(engine, 'stop-price');
      assert.equal(stopped.closed, 1, JSON.stringify(stopped));
      assert.equal(stopped.open, 0);
      const during = await command(engine, 'status');
      assert.ok(during.ticks > before.ticks + 10);
      assert.ok(during.maxGap < 1500, `execution loop gap ${during.maxGap}ms`);
      // Fresh connections avoid the client's pooled five-second idle sockets during a six-second stall.
      const recoveryReads = Promise.all(
        ['stats', 'learning', 'scanners/readiness'].map(
          (route) =>
            new Promise<number>((resolve, reject) => {
              const request = http.get(base + '/api/' + route, { headers, agent: false }, (response) => {
                response.resume();
                response.on('end', () => resolve(response.statusCode ?? 0));
              });
              request.on('error', reject);
              request.setTimeout(20000, () => request.destroy(Error('recovery read timed out')));
            }),
        ),
      );
      await waitMessage(api, (m) => m.unblocked);
      assert.deepEqual(
        await recoveryReads,
        [200, 200, 200],
        'queued reads drain actual fresh frames after an API stall',
      );
      const scans = await scan;
      assert.equal(scans.ok, 100, JSON.stringify(scans));
      assert.equal(scans.pool.expiredLive, 0);
      assert.equal(scans.pool.expiredShadow, 0);
      const pid = engine.pid;
      api.kill('SIGKILL');
      await delay(200);
      const after = await command(engine, 'status');
      assert.equal(after.closed, 1);
      assert.equal(engine.pid, pid);
      assert.ok(after.ticks > during.ticks);
      api = spawn('api');
      await waitMessage(api, (m) => m.ready);
      await delay(1500);
      const restored = await fetch(base + '/api/trades/page', { headers });
      assert.equal(restored.status, 200);
      const body = (await restored.json()) as any;
      assert.ok(JSON.stringify(body).includes('fixture'));
      const auth = await fetch(base + '/api/auth/me', { headers });
      assert.equal(auth.status, 200, 'the original cookie survives the API restart');
      // Losing execution must be visible, never a healthy stale dashboard or a local fallback.
      await command(engine, 'quit');
      await delay(1000);
      const unavailable = await fetch(base + '/api/stats', { headers });
      assert.equal(unavailable.status, 503);
      await unavailable.arrayBuffer();
      const health = await fetch(base + '/api/health', { headers });
      assert.equal(health.status, 503);
      await health.arrayBuffer();
      t.diagnostic(
        JSON.stringify({
          pineJobs: scans.ok,
          executionMaxGapMs: during.maxGap,
          closedDuringApiBlock: stopped.closed,
          apiRestartPreservedCookie: true,
        }),
      );
    } catch (e) {
      t.diagnostic(diagnostics);
      throw e;
    }
  },
);
