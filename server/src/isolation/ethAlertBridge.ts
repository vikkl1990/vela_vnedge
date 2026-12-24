// A temporary adapter for Paper engines still running without native Telegram delivery.
// Only condition names cross this boundary. No credentials or commands in the API.
import fs from 'node:fs';
import path from 'node:path';
import type { App } from '../app.ts';
import type { EngineClient } from './client.ts';

export const conditions = new Map([
  ['paper.drawdown', 'Paper equity drawdown warning'],
  ['workers.crashloop', 'Repeated scanner worker failures'],
  ['workers.queue', 'Scanner queue above threshold'],
  ['candles.stale', 'Stale candle data'],
  ['process.memory', 'High process memory usage'],
  ['disk.low', 'Low disk space'],
  ['backup.space', 'Not enough disk space for the next backup'],
  ['db.errors', 'Database errors'],
  ['feed.disconnected', 'Market feed disconnected'],
]);
export type Snapshot = { at: number; active: string[]; repeatMinutes: number; maxPerHour: number };
export function recent(at: number, now: number) {
  return Number.isSafeInteger(at) && now >= at && now - at < 15000;
}
export function atomicWrite(filename: string, value: unknown) {
  fs.writeFileSync(filename + '.next', JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(filename + '.next', filename);
}
export function publishConditions(app: App, client: EngineClient, dir: string) {
  const status = app.ops.status.bind(app.ops);
  const file = path.join(dir, 'conditions.json');
  let relay: { at: number; state: string; lastSent: { at: number; delivered: boolean } | null } | undefined;
  function tick() {
    relay = undefined;
    try {
      const cfg = app.config.get(),
        a = client.state?.ops?.alerts;
      if (
        !client.fresh ||
        client.state?.configStatus?.valid !== true ||
        !app.db.readOnly ||
        cfg.runtimeProfile !== 'eth-scalping' ||
        cfg.execution.mode !== 'paper' ||
        cfg.execution.allowProduction !== false ||
        a?.configured !== false ||
        !Array.isArray(a.active)
      ) {
        fs.rmSync(file, { force: true });
        return;
      }
      const { repeatMinutes, maxPerHour } = cfg.alerts;
      atomicWrite(file, {
        at: client.lastStateAt,
        active: a.active.filter((k: string) => conditions.has(k)),
        repeatMinutes,
        maxPerHour,
      });
      const ack = JSON.parse(fs.readFileSync(path.join(dir, 'delivery.json'), 'utf8'));
      if (recent(ack.at, Date.now()) && ['ready', 'failed', 'offline'].includes(ack.state)) {
        const last = ack.lastSent;
        relay = {
          at: ack.at,
          state: ack.state,
          lastSent: Number.isSafeInteger(last?.at)
            ? { at: last.at, delivered: last.delivered === true }
            : null,
        };
      }
    } catch {
      /* No heartbeat means offline. Never delay the mirror on relay failure. */
    }
  }
  app.ops.status = () => {
    const base = status();
    return {
      ...base,
      alerts: {
        ...base.alerts,
        relay: client.fresh && relay && recent(relay.at, Date.now()) ? relay : undefined,
      },
    };
  };
  const timer = setInterval(tick, 3000);
  timer.unref();
  return () => {
    clearInterval(timer);
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* expires automatically */
    }
  };
}
