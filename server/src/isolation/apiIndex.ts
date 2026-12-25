/** Independent API entry point. Never starts App.start(), a feed or execution loops. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EngineClient } from './client.ts';

process.umask(0o077);
const dataDir =
  process.env.VNEDGE_DATA_DIR ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../data');
const socket = process.env.VNEDGE_CONTROL_SOCKET ?? path.join(dataDir, 'engine-control.sock');
const client = new EngineClient(socket);
// Do not inherit execution credentials into this process or its disposable bootstrap.
for (const key of Object.keys(process.env))
  if (/DELTA.*(KEY|SECRET)|TELEGRAM.*(TOKEN|CHAT)/i.test(key)) delete process.env[key];
// Execution may still be starting. Wait for its control socket instead of exiting on the first refusal.
const bootstrap = await client.getWhenReady('/internal/bootstrap').catch((error) => {
  console.error('Isolated API could not reach execution within 120 s: ' + (error?.message ?? error));
  process.exit(1);
});
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'vnedge-report-'));
process.env.VNEDGE_DATA_DIR = temporary;
process.env.VNEDGE_WORKERS = '1';
process.env.VNEDGE_LOG_FILE = '0';
const cfg = structuredClone(bootstrap.config);
cfg.execution = { ...cfg.execution, mode: 'paper', allowProduction: false };
fs.writeFileSync(path.join(temporary, 'config.json'), JSON.stringify(cfg), { mode: 0o600 });
const { createReadModel } = await import('./readModel.ts');
const { paperPositionViews } = await import('../api/paperPositions.ts');
const { ApiServer } = await import('../api/server.ts');
const { Db } = await import('../db.ts');
const model = await createReadModel(dataDir, client, bootstrap);
const { attachEthAgents } = await import('./ethAgents.ts');
const { EXTENSIONS } = await import('../api/extensions.ts');
const agents = attachEthAgents(model.app, client, dataDir);
if (agents) {
  EXTENSIONS.push(agents.register);
  const { calibrationRoutes } = await import('./ethCalibration.ts');
  EXTENSIONS.push(calibrationRoutes);
  const { deskRoutes } = await import('./deskRoutes.ts');
  EXTENSIONS.push(deskRoutes);
}
if (
  !fs.existsSync(path.join(dataDir, 'auth-migration.json')) ||
  !fs.existsSync(path.join(dataDir, 'auth.db'))
)
  throw Error('authentication migration is not complete');
const authDb = new Db(path.join(dataDir, 'auth.db'), { schema: false });
const api = new ApiServer(model.app, {
  authDb,
  logView: model.logs,
  forward: client.forward.bind(client),
  beforeRead: async (url) => {
    // Health explicitly reports disconnection. No other read can disguise stale runtime state.
    if (url.pathname === '/api/health') {
      // A health read needs current engine frames, not a full journal refresh.
      // On a genuine disconnect the handler still returns degraded with HTTP 503.
      if (!client.fresh) await client.waitFresh().catch(() => {});
      return;
    }
    if (url.pathname.match(/^\/api\/scanners\/[^/]+\/overlay$/)) {
      await client.waitFresh();
      const id = decodeURIComponent(url.pathname.split('/')[3]);
      const symbol = url.searchParams.get('symbol') ?? model.app.config.get().symbols[0];
      const tf = url.searchParams.get('tf') ?? model.app.scanners.timeframesFor(id)[0];
      const value = await client.get(
        `/internal/overlay?id=${encodeURIComponent(id)}&symbol=${encodeURIComponent(symbol)}&tf=${encodeURIComponent(tf)}`,
        1024 * 1024,
      );
      (model.app.scanners as any).overlays.set(`${id}:${symbol}:${tf}`, value);
    }
    await model.refresh();
  },
});
const alertBridge =
  process.env.VNEDGE_ETH_ALERT_BRIDGE && model.app.ethScalpingOnly
    ? (await import('./ethAlertBridge.ts')).publishConditions(
        model.app,
        client,
        process.env.VNEDGE_ETH_ALERT_BRIDGE,
      )
    : undefined;
const positionViews = paperPositionViews(model.app);
const changedPositions = new Map<number, string>();
const positionTimer = setInterval(() => {
  if (!client.fresh) return;
  for (const [id, type] of changedPositions) {
    changedPositions.delete(id);
    try {
      const p = model.app.paper.readModelPosition(id);
      if (p)
        api.broadcast('position', {
          type: p.status === 'closed' ? 'closed' : type,
          position: positionViews.one(p),
        });
      else api.broadcast('accounting', { at: Date.now() });
    } catch {
      api.broadcast('accounting', { at: Date.now() });
    }
  }
}, 500);
positionTimer.unref();
model.setEventHandler((d) => {
  if (d.event === 'position' && d.book === 0) {
    if (d.type !== 'updated') model.app.paper.refreshReadModel();
    changedPositions.set(d.id, d.type);
    if (changedPositions.size > 512) {
      changedPositions.clear();
      api.broadcast('accounting', { at: Date.now() });
    }
  } else if (d.event === 'pending' && d.book === 0) {
    model.app.paper.refreshReadModel();
    api.broadcast('pending', { type: d.type, id: d.id });
  } else if (d.event === 'trade' && d.book === 0) {
    model.app.paper.refreshReadModel();
    api.broadcast('trade', d.data);
  } else if (['log', 'signal', 'accounting', 'tick', 'eth-scan', 'eth-fill'].includes(d.event))
    api.broadcast(d.event, d.data);
});
client.start();
await api.listen(Number(process.env.PORT ?? 8787), process.env.HOST ?? '127.0.0.1');
let stopping = false;
const stop = (fatal = false) => {
  if (stopping) return;
  stopping = true;
  clearInterval(positionTimer);
  agents?.close();
  alertBridge?.();
  api.close();
  model.close();
  authDb.db.close();
  fs.rmSync(temporary, { recursive: true, force: true });
  setTimeout(() => process.exit(fatal ? 1 : 0), 100);
};
process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());
// An API failure exits only this service; execution remains a separate supervised process.
process.on('uncaughtException', () => {
  console.error('Isolated API fatal runtime failure (uncaughtException)');
  stop(true);
});
process.on('unhandledRejection', () => {
  console.error('Isolated API fatal runtime failure (unhandledRejection)');
  stop(true);
});
