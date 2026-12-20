import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deliver } from './ethAlertRelay.ts';
import { publishConditions } from '../isolation/ethAlertBridge.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('ETH relay never sends stale, arbitrary or duplicate notices and clears once', async () => {
  const at = Date.now(),
    h = { active: {}, attempts: [] },
    seen: string[] = [];
  const route = (active: string[], now = at, t = now) =>
    deliver(
      { active, at: t, maxPerHour: 2, repeatMinutes: 60 },
      h,
      async (text) => {
        seen.push(text);
      },
      now,
      () => {},
    );
  assert.equal(await route(['paper.drawdown'], at, at - 16000), 'offline');
  assert.equal(await route(['unknown']), 'offline');
  assert.equal(await route(['paper.drawdown']), 'ready');
  await route(['paper.drawdown'], at + 1000);
  await route([], at + 2000);
  await route([], at + 3000);
  assert.equal(await route(['db.errors'], at + 4000), 'failed');
  assert.equal(seen.length, 2);
  assert.match(seen[1], /Resolved/);
});
test('provider failure is visible, bounded and retried', async () => {
  const at = Date.now(),
    h = { active: {}, attempts: [] };
  let calls = 0;
  const run = (now: number) =>
    deliver(
      { at: now, active: ['disk.low'], maxPerHour: 3, repeatMinutes: 60 },
      h,
      async () => {
        if (++calls === 1) throw Error('network');
      },
      now,
      () => {},
    );
  assert.equal(await run(at), 'failed');
  assert.equal(await run(at + 30000), 'failed');
  assert.equal(await run(at + 65000), 'ready');
  assert.equal(calls, 2);
});
test('read-only ETH adapter drops contact on native activation, disconnect and mode change', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eth-alerts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const alerts = { configured: false, active: ['paper.drawdown', 'not an alert'] };
  const cfg = {
    runtimeProfile: 'eth-scalping',
    execution: { mode: 'paper', allowProduction: false },
    alerts: { repeatMinutes: 60, maxPerHour: 30 },
  };
  const app = { ops: { status: () => ({ alerts }) }, db: { readOnly: true }, config: { get: () => cfg } };
  const client = {
    fresh: true,
    state: { configStatus: { valid: true }, ops: { alerts } },
    lastStateAt: Date.now(),
  };
  const stop = publishConditions(app as never, client as never, dir);
  const file = path.join(dir, 'conditions.json');
  const next = () => {
    t.mock.timers.tick(3000);
    return fs.existsSync(file);
  };
  assert.ok(next());
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).active, ['paper.drawdown']);
  alerts.configured = true;
  assert.ok(!next());
  alerts.configured = false;
  client.fresh = false;
  assert.ok(!next());
  client.fresh = true;
  cfg.execution.allowProduction = true;
  assert.ok(!next());
  stop();
});

import { AlertManager } from './alerts.ts';
import { adoptRelayHistory } from './ethAlertHandover.ts';

test('ETH Paper transfers reminder limits for the verified chat without a duplicate or invented receipt', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eth-boot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'handover.json'),
    now = Date.now();
  const opts = { telegram: { botToken: 'offline', chatId: '1' }, repeatMinutes: 60, maxPerHour: 2 };
  const relay = new AlertManager(opts);
  const snapshot = {
    scope: relay.deliveryScope,
    at: now,
    active: { 'paper.drawdown': now - 10000 },
    attempts: [now - 10000],
  };
  fs.writeFileSync(file, JSON.stringify(snapshot), { mode: 0o600 });
  assert.equal(
    adoptRelayHistory(
      new AlertManager({ ...opts, telegram: { botToken: 'offline', chatId: 'other' } }),
      file,
      now,
    ),
    false,
  );
  assert.equal(adoptRelayHistory(relay, file, now + 180001), false);
  assert.equal(adoptRelayHistory(relay, file, now), true);
  assert.equal(adoptRelayHistory(relay, file, now), false);
  const sent: string[] = [];
  relay.configure({
    transport: async (msg) => {
      sent.push(msg);
    },
  });
  assert.equal(await relay.raise('paper.drawdown', 'Drawdown', now), false);
  assert.equal(relay.status().lastSent, null);
  assert.equal(await relay.raise('workers.queue', 'Queue full', now), true);
  assert.equal(await relay.notify('capped', now), false);
  assert.deepEqual(sent, ['Queue full']);
  assert.equal(await relay.raise('paper.drawdown', 'Drawdown', now + 3600000), true);
  assert.equal(sent.length, 2);
});
