import { parentPort, workerData } from 'node:worker_threads';
import { Db } from '../db.ts';
import { timeDbOperation } from '../dbTiming.ts';
import { DepthRecorder, type DepthRow } from './depthRecorder.ts';

const port = parentPort!;
const db = new Db(workerData.file, { schema: false });
// The primary connection owns schema migration. Keep the same WAL durability,
// and do the checkpoint outside the batch transaction on this thread.
db.db.exec('PRAGMA busy_timeout=1000; PRAGMA wal_autocheckpoint=0');
const recorder = new DepthRecorder(db, []);
db.observeOperation = (timing) =>
  port.postMessage({ timing: { ...timing, operation: 'DEPTH_WORKER ' + timing.operation } });
port.on('message', async (message: { batch: DepthRow[]; now: number } | null) => {
  if (!message) {
    db.db.close();
    port.close();
    return;
  }
  try {
    // setImmediate alone lets the next delete reclaim the writer before a
    // contending account writer wakes from SQLite's busy-handler sleep.
    // Leave a real gap on the diagnostic thread after releasing each lock.
    await recorder.writeBatch(
      message.batch,
      message.now,
      () => port.postMessage({ committed: true }),
      () => new Promise<void>((resolve) => setTimeout(resolve, 2)),
    );
    timeDbOperation(db.observeOperation, 'CHECKPOINT PASSIVE', () =>
      db.db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get(),
    );
    port.postMessage({ ok: true });
  } catch (e) {
    port.postMessage({ error: String(e) });
  }
});
