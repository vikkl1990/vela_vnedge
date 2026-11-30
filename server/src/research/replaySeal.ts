import { Worker } from 'node:worker_threads';
import type { ReplayEvent } from './replayArchive.ts';

export interface SealedReplay {
  data: Uint8Array;
  rawBytes: number;
  sha256: string;
  from: number;
  to: number;
  symbols: string[];
  checkpoints: Record<string, number>;
  gaps: number;
}
/** Segment JSON parsing/encoding, hashing and compression never run on the price
 * event loop. The archive serializes requests and remains the only disk writer. */
export class ReplaySealer {
  private worker: Worker | null = null;
  private deadline: ReturnType<typeof setTimeout> | undefined;
  private completed = 0;
  private failures = 0;
  private pending: { resolve: (r: SealedReplay) => void; reject: (e: Error) => void } | null = null;
  seal(rows: Array<ReplayEvent | string>): Promise<SealedReplay> {
    if (this.pending) return Promise.reject(Error('replay seal already running'));
    if (!this.worker) {
      const worker = (this.worker = new Worker(new URL('./replaySealWorker.ts', import.meta.url), {
        resourceLimits: { maxOldGenerationSizeMb: 192 },
      }));
      worker.on('message', (m) => {
        if (this.worker !== worker) return;
        clearTimeout(this.deadline);
        const pending = this.pending;
        this.pending = null;
        worker.unref();
        if (m.ok) {
          this.completed++;
          pending?.resolve(m.result);
        } else {
          this.failures++;
          pending?.reject(Error(m.error ?? 'replay encoding failed'));
        }
      });
      const failed = (e: Error) => {
        if (this.worker !== worker) return;
        clearTimeout(this.deadline);
        this.failures++;
        this.pending?.reject(e);
        this.pending = null;
        if (this.worker === worker) this.worker = null;
      };
      worker.once('error', failed);
      worker.once('exit', (code) => failed(Error(`replay encoder exited (${code})`)));
      worker.unref();
    }
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      this.worker!.ref();
      this.deadline = setTimeout(() => {
        this.failures++;
        const worker = this.worker;
        this.worker = null;
        this.pending = null;
        reject(Error('replay encoding deadline exceeded'));
        void worker?.terminate();
      }, 30_000);
      try {
        this.worker!.postMessage(rows);
      } catch (e) {
        this.pending = null;
        clearTimeout(this.deadline);
        this.worker!.unref();
        reject(e);
      }
    });
  }
  async close() {
    clearTimeout(this.deadline);
    const worker = this.worker;
    this.pending?.reject(Error('replay encoder closed'));
    this.pending = null;
    this.worker = null;
    await worker?.terminate();
  }
  status() {
    return { offThread: true, active: !!this.pending, completed: this.completed, failures: this.failures };
  }
}
