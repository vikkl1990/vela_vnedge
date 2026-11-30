/** One reporting calculation per event-loop turn. A dashboard burst cannot starve the
 * runtime mirror's socket while synchronous reports drain a microtask queue. */
export class ReportLane {
  private queue: Array<{
    read: () => unknown;
    resolve: (value: any) => void;
    reject: (error: Error) => void;
  }> = [];
  private scheduled = false;
  private stopped = false;
  private maxPending: number;
  constructor(maxPending = 16) {
    this.maxPending = maxPending;
  }
  run<T>(read: () => T | Promise<T>): Promise<T> {
    if (this.stopped || this.queue.length >= this.maxPending)
      return Promise.reject(
        Object.assign(Error('Reporting capacity reached; retry shortly'), { status: 503 }),
      );
    return new Promise((resolve, reject) => {
      this.queue.push({ read, resolve, reject });
      this.schedule();
    });
  }
  private schedule() {
    if (this.scheduled || this.stopped || !this.queue.length) return;
    this.scheduled = true;
    setImmediate(() => {
      const next = this.queue.shift();
      if (!next) {
        this.scheduled = false;
        return;
      }
      Promise.resolve()
        .then(next.read)
        .then(next.resolve, next.reject)
        .finally(() => {
          this.scheduled = false;
          this.schedule();
        });
    });
  }
  close() {
    this.stopped = true;
    for (const next of this.queue.splice(0))
      next.reject(Object.assign(Error('Reporting stopped'), { status: 503 }));
  }
}
