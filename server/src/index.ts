import { App } from './app.ts';
import { ApiServer } from './api/server.ts';
import { logger } from './log.ts';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.ts';
import { Db } from './db.ts';
import { authDatabase } from './isolation/authDatabase.ts';
import { prepareControlSocket } from './isolation/controlSocket.ts';
import { EngineBridge } from './isolation/engineBridge.ts';
import { StallTrace } from './ops/stallTrace.ts';
import { ProcessSupervisor } from './runtime.ts';

const log = logger.scoped('main');
let app: App | undefined;
let api: ApiServer | undefined;
let bridge: EngineBridge | undefined;
let controlAuth: Db | undefined;
let gcTrace: StallTrace | undefined;
const supervisor = new ProcessSupervisor({
  mark(fatal, reason) {
    app?.runtime.stop(fatal, reason);
    if (fatal && app) app.lastError = reason;
  },
  async shutdown(fatal) {
    bridge?.close();
    api?.close();
    if (app) await app.ops.shutdown(() => app!.stop(), fatal);
    await gcTrace?.stop();
    controlAuth?.db.close();
    logger.flush();
  },
  timeoutMs: () => (app?.config.get().ops.shutdownTimeoutMs ?? 20_000) + 10_000,
  report: (message) => log.warn(message),
  exit: (code) => process.exit(code),
});
supervisor.install();
try {
  if (
    process.env.VNEDGE_API_ISOLATED === '1' &&
    fs.existsSync(path.join(DATA_DIR, 'auth-migration.json')) &&
    !fs.existsSync(path.join(DATA_DIR, 'auth.db'))
  )
    throw Error('migrated authentication store missing');
  // Capture retained startup allocations too. A late sampler misses the objects
  // that a later major collection must traverse. Diagnostics remain opt-in/paper-only.
  if (process.env.VNEDGE_STALL_TRACE === '1' && process.env.VNEDGE_STALL_GC_ONLY === '1') {
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'config.json'), 'utf8'));
      if (saved.execution?.mode === 'paper' && saved.execution?.allowProduction === false) {
        gcTrace = new StallTrace(path.join(DATA_DIR, 'stall-traces'), {
          allocations: process.env.VNEDGE_STALL_ALLOCATIONS === '1',
          gcOnly: true,
          armed: false,
          windowMs: Number(process.env.VNEDGE_STALL_WINDOW_MS) || undefined,
        });
        gcTrace.start();
        await gcTrace.ready();
      }
    } catch {
      await gcTrace?.stop();
      log.warn('optional GC recorder unavailable');
    }
  }
  app = new App();
  const separated = process.env.VNEDGE_API_ISOLATED === '1';
  if (separated) {
    controlAuth = new Db(authDatabase(app.db, DATA_DIR), { readOnly: true });
    app.controlAuthDb = controlAuth;
    bridge = new EngineBridge(app);
    api = new ApiServer(app, {
      authDb: controlAuth,
      controlOnly: true,
      internal: bridge.handle.bind(bridge),
    });
  } else {
    // A migrated installation must never silently revert to a shared HTTP/execution loop.
    if (fs.existsSync(path.join(DATA_DIR, 'auth-migration.json')))
      throw Error('isolated API deployment requires VNEDGE_API_ISOLATED=1');
    api = new ApiServer(app);
  }
  // Bind failures use the same bounded supervisor as all other startup failures.
  // Awaiting cleanup here would leave a stalled stop outside its watchdog.
  if (separated) {
    const socket = process.env.VNEDGE_CONTROL_SOCKET ?? path.join(DATA_DIR, 'engine-control.sock');
    await prepareControlSocket(socket);
    await api.listenSocket(socket);
  } else await api.listen(Number(process.env.PORT ?? 8787), process.env.HOST ?? '127.0.0.1');
  await app.start();
  await gcTrace?.arm();
  bridge?.setReady();
  log.info(
    `VNEdge ready — ${app.registry.runnable().length} runnable scanners, symbols ${app.config.get().symbols.join(',')} tf ${app.config.get().timeframes.join(',')}`,
  );
} catch {
  supervisor.request('startup');
}
