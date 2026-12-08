import fs from 'node:fs';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { Db } from '../db.ts';
// A separate SQLite connection in a separate thread; never the financial writer handle.
const db = new Db(workerData.file, { readOnly: true });
try {
  db.db.exec('PRAGMA query_only=OFF'); // VACUUM INTO may write only its new destination.
  const result = db.backup(workerData.dir, workerData.keepDays, workerData.now);
  const authFile = path.join(path.dirname(workerData.file), 'auth.db');
  const marker = path.join(path.dirname(workerData.file), 'auth-migration.json');
  if (fs.existsSync(marker)) {
    if (!fs.existsSync(authFile)) throw Error('authentication backup source missing');
    const auth = new Db(authFile, { readOnly: true });
    try {
      auth.db.exec('PRAGMA query_only=OFF');
      const dest = result.file.replace(/\.db$/, '.auth.db');
      fs.closeSync(fs.openSync(dest, 'wx', 0o600));
      auth.db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
      fs.copyFileSync(marker, result.file.replace(/\.db$/, '.auth-migration.json'));
    } finally {
      auth.db.close();
    }
  }
  for (const file of result.pruned) {
    fs.rmSync(file.replace(/\.db$/, '.auth.db'), { force: true });
    fs.rmSync(file.replace(/\.db$/, '.auth-migration.json'), { force: true });
  }
  parentPort!.postMessage({ result });
} catch {
  parentPort!.postMessage({ error: 'Snapshot worker failed; no complete backup bundle was recorded' });
} finally {
  db.db.close();
}
