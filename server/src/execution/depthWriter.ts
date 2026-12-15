import { Worker } from 'node:worker_threads';
import type { Db } from '../db.ts';
import type { DepthRow, DepthSink } from './depthRecorder.ts';

/** One outstanding diagnostic batch. The account, orders and fill receipts stay
 * on their original connection. A dead worker must never disable checkpoints. */
export class DepthWriter implements DepthSink {
  private db: Db;
  private worker?: Worker;
  private pending?: { committed: () => void; resolve: () => void; reject: (e: Error) => void };
  private deadline?: ReturnType<typeof setTimeout>;
  private watchdog?: ReturnType<typeof setTimeout>;
  private previous?: number;
  private closed = false;
  constructor(db: Db) {
    this.db = db;
  }
  private restore() {
    clearTimeout(this.watchdog);
    if (this.previous !== undefined) {
      if (this.db.db.isOpen) this.db.db.exec('PRAGMA wal_autocheckpoint=' + this.previous);
      this.previous = undefined;
    }
  }
  private checkpointed() {
    if (this.previous === undefined) {
      this.previous = this.db.get<{ wal_autocheckpoint: number }>(
        'PRAGMA wal_autocheckpoint',
      )!.wal_autocheckpoint;
      this.db.db.exec('PRAGMA wal_autocheckpoint=0');
    }
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => this.restore(), 15000);
    this.watchdog.unref();
  }
  private spawn() {
    const worker = new Worker(new URL('./depthWriterWorker.ts', import.meta.url), {
      workerData: { file: this.db.file },
      env: {},
      execArgv: ['--no-warnings=ExperimentalWarning'],
      resourceLimits: { maxOldGenerationSizeMb: 192 },
    });
    const failed = (e: Error) => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      this.finish(e);
    };
    worker.once('error', failed);
    worker.once('exit', (code) => failed(Error('depth writer exited (' + code + ')')));
    worker.on('message', (m) => {
      if (this.worker !== worker || !this.pending) return;
      if (m.timing) {
        try {
          this.db.observeOperation?.(m.timing);
        } catch {
          /* observational */
        }
        return;
      }
      if (m.committed) return this.pending.committed();
      if (!m.ok) return this.finish(Error(m.error || 'depth batch failed'));
      this.checkpointed();
      this.finish();
    });
    return worker;
  }
  private finish(error?: Error) {
    clearTimeout(this.deadline);
    const p = this.pending;
    this.pending = undefined;
    this.worker?.unref();
    if (error) {
      this.restore();
      p?.reject(error);
    } else p?.resolve();
  }
  async writeBatch(batch: DepthRow[], now: number, committed: () => void) {
    if (this.closed || this.pending) throw Error('depth writer unavailable');
    const worker = (this.worker ??= this.spawn());
    worker.ref();
    return new Promise<void>((resolve, reject) => {
      this.pending = { resolve, reject, committed };
      this.deadline = setTimeout(() => {
        this.worker = undefined;
        this.finish(Error('depth write deadline exceeded'));
        void worker.terminate();
      }, 12000);
      try {
        worker.postMessage({ batch, now });
      } catch (e) {
        this.finish(e as Error);
      }
    });
  }
  async close() {
    if (this.pending) throw Error('drain depth recorder before closing');
    this.closed = true;
    this.restore();
    const worker = this.worker;
    if (!worker) return;
    this.worker = undefined;
    worker.ref();
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        void worker.terminate();
      }, 2000);
      worker.once('exit', () => {
        clearTimeout(timeout);
        resolve();
      });
      worker.postMessage(null);
    });
  }
}
