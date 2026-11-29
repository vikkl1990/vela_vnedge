import { Worker } from 'node:worker_threads';
import type { CandleStore, Bar } from '../../data/candleStore.ts';
import type { ArchivedBar } from './store.ts';
/** Bounded mailbox; compression/SQLite/REST never execute on the trading event loop. */
export class CandleArchive {
  private worker: Worker | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private detach: (() => void) | null = null;
  private pending = new Map<string, ArchivedBar>();
  private inFlight = false;
  private sentAt = 0;
  private stopped = false;
  status: Record<string, unknown> = { state: 'off', researchOnly: true, dropped: 0 };
  start(file: string, candles: CandleStore, busy: () => boolean) {
    if (this.worker || this.stopped) return;
    let worker: Worker;
    try {
      worker = new Worker(new URL('./worker.ts', import.meta.url), {
        workerData: { file, backfill: !process.env.NODE_TEST_CONTEXT },
        env: { PATH: process.env.PATH },
        resourceLimits: { maxOldGenerationSizeMb: 128 },
      });
    } catch (e) {
      this.status = { ...this.status, state: 'unavailable', lastError: String(e) };
      return;
    }
    this.worker = worker;
    this.status = { ...this.status, state: 'starting' };
    const fail = (e: unknown) => {
      this.status = { ...this.status, state: 'unavailable', lastError: String(e) };
      this.inFlight = false;
      this.pending.clear();
      void worker.terminate();
    };
    worker.on('error', fail);
    worker.on('exit', (code) => {
      if (!this.stopped) fail(`archive worker exit ${code}`);
    });
    worker.on('message', (m) => {
      if (m.status) {
        this.inFlight = false;
        this.status = { ...this.status, ...m.status, state: m.status.lastError ? 'degraded' : 'running' };
      }
    });
    const record = (e: { symbol: string; tf: string; bar: Bar }) => {
      if (!e.bar || !['1m', '5m'].includes(e.tf) || this.stopped || this.status.state === 'unavailable')
        return;
      const key = `${e.symbol}|${e.tf}|${e.bar.time}`;
      if (!this.pending.has(key) && this.pending.size >= 2048) {
        this.status.dropped = Number(this.status.dropped) + 1;
        return;
      }
      this.pending.set(key, {
        symbol: e.symbol,
        tf: e.tf,
        bar: { ...e.bar },
        observedAt: Date.now(),
        source: 'runtime-closed',
      });
    };
    candles.on('closed', record);
    this.detach = () => candles.off('closed', record);
    const flush = () => {
      if (this.status.state === 'unavailable') return;
      if (this.inFlight) {
        if (Date.now() - this.sentAt > 15000) fail('archive mailbox timeout');
        return;
      }
      const bars = [...this.pending.values()].slice(0, 256);
      for (const x of bars) this.pending.delete(`${x.symbol}|${x.tf}|${x.bar.time}`);
      const available = new Set(candles.tracked().map((x) => x.symbol));
      const preferred = ['BTCUSD', 'ETHUSD', 'SOLUSD', 'BNBUSD', 'XRPUSD', 'DOGEUSD', 'INITUSD', 'PARTIUSD'];
      const scope = [...preferred.filter((s) => available.has(s)), ...available]
        .filter((s, i, a) => a.indexOf(s) === i)
        .slice(0, 32);
      this.inFlight = true;
      this.sentAt = Date.now();
      worker.postMessage({ bars, scope, busy: busy() });
    };
    this.timer = setInterval(flush, 5000);
    this.timer.unref();
  }
  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.detach?.();
    const worker = this.worker;
    if (!worker) return;
    if (this.status.state !== 'unavailable')
      worker.postMessage({ bars: [...this.pending.values()], scope: [], busy: true });
    this.pending.clear();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        void worker.terminate().then(() => resolve());
      }, 2000);
      worker.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      worker.postMessage({ type: 'stop' });
    });
    this.worker = null;
    this.status = { ...this.status, state: 'stopped' };
  }
}
