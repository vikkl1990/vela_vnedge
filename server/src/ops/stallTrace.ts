import { Session, type Profiler, type HeapProfiler } from 'node:inspector';
import { PerformanceObserver, performance, type PerformanceEntry } from 'node:perf_hooks';
import fs from 'node:fs/promises';
import path from 'node:path';

interface Trigger {
  at: number;
  fromMono: number;
  toMono: number;
  monotonicDelayMs: number;
  wallDelayMs: number;
  intervalMs?: number;
  intervalProcessCpuMs?: number;
}
interface GCEvent {
  at: number;
  durationMs: number;
  kind: number;
  fromMono: number;
}
/** Ignore clock steps and unrelated I/O/SQL stalls: GC must account for at least
 * half the monotonic pause and 500 ms before this diagnostic spends its capture. */
export function gcOverlapMs(trigger: Trigger, events: GCEvent[]): number {
  const spans = events
    .map((e) => [Math.max(trigger.fromMono, e.fromMono), Math.min(trigger.toMono, e.fromMono + e.durationMs)])
    .filter(([a, b]) => b > a)
    .sort((a, b) => a[0] - b[0]);
  let through = -Infinity,
    total = 0;
  for (const [a, b] of spans) {
    total += Math.max(0, b - Math.max(a, through));
    through = Math.max(through, b);
  }
  return total;
}
export function gcAssociatedStall(trigger: Trigger, events: GCEvent[]): boolean {
  const overlap = gcOverlapMs(trigger, events);
  return trigger.monotonicDelayMs >= 900 && overlap >= 500 && overlap >= trigger.monotonicDelayMs / 2;
}
export function stallHotspots(profile: Profiler.Profile, start: number, triggers: Trigger[]) {
  const nodes = new Map(profile.nodes.map((n) => [n.id, n.callFrame]));
  const parents = new Map<number, number>();
  for (const n of profile.nodes) for (const child of n.children ?? []) parents.set(child, n.id);
  const totals = new Map<number, number>();
  const counts = new Map<number, number>();
  const gaps = new Map<number, number>();
  let t = start;
  for (let i = 0; i < (profile.samples?.length ?? 0); i++) {
    const end = t + (profile.timeDeltas?.[i] ?? 0) / 1000;
    const overlap = triggers.reduce(
      (n, s) => n + Math.max(0, Math.min(end, s.toMono) - Math.max(t, s.fromMono)),
      0,
    );
    const id = profile.samples![i];
    if (overlap > 0) {
      totals.set(id, (totals.get(id) ?? 0) + overlap);
      counts.set(id, (counts.get(id) ?? 0) + 1);
      gaps.set(id, Math.max(gaps.get(id) ?? 0, end - t));
    }
    t = end;
  }
  return [...totals]
    .filter(([, ms]) => ms > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 30)
    .map(([id, sampledMs]) => {
      const stack = [];
      let current: number | undefined = id;
      for (let depth = 0; current !== undefined && depth < 30; depth++) {
        const frame = nodes.get(current);
        if (frame) stack.push(frame);
        current = parents.get(current);
      }
      return {
        ...nodes.get(id),
        sampledMs,
        sampleCount: counts.get(id),
        largestIntervalMs: gaps.get(id),
        stack,
      };
    });
}

export function allocationHotspots(profile: HeapProfiler.SamplingHeapProfile) {
  const totals: Array<{ sampledBytes: number; stack: HeapProfiler.SamplingHeapProfileNode['callFrame'][] }> =
    [];
  const visit = (
    node: HeapProfiler.SamplingHeapProfileNode,
    parents: HeapProfiler.SamplingHeapProfileNode['callFrame'][],
  ) => {
    const stack = [...parents, node.callFrame].slice(-30);
    if (node.selfSize > 0) totals.push({ sampledBytes: node.selfSize, stack });
    for (const child of node.children) visit(child, stack);
  };
  visit(profile.head, []);
  return totals.sort((a, b) => b.sampledBytes - a.sampledBytes).slice(0, 40);
}

/** Opt-in, port-free 50Hz one-shot recorder. One bounded private capture, then
 * profiling stops. Never restart the profiler on a running engine. No evaluation, signal handlers, broker data or SQL parameters. */
export class StallTrace {
  private session = new Session();
  private connected = false;
  private profiling = false;
  private heapSampling = false;
  private allocations: boolean;
  private gcOnly: boolean;
  private armed: boolean;
  private armedAt?: number;
  private windowMs: number;
  private startMemory?: ReturnType<typeof process.memoryUsage>;
  private stopped = false;
  private timer?: ReturnType<typeof setInterval>;
  private rotation?: ReturnType<typeof setInterval>;
  private initializing: Promise<void> = Promise.resolve();
  private initializationFailed = false;
  private work: Promise<void> = Promise.resolve();
  private rotating = false;
  private startMono = 0;
  private lastMono = 0;
  private lastWall = 0;
  private lastCpu = process.cpuUsage();
  private triggers: Trigger[] = [];
  private gc: GCEvent[] = [];
  private gcEventCount = 0;
  private gcDroppedThroughMono?: number;
  private observer?: PerformanceObserver;
  captures = 0;
  errors = 0;
  private dir: string;
  constructor(
    dir: string,
    options: { allocations?: boolean; gcOnly?: boolean; windowMs?: number; armed?: boolean } = {},
  ) {
    this.dir = dir;
    this.allocations = !!options.allocations;
    this.gcOnly = !!options.gcOnly;
    this.armed = options.armed !== false;
    this.windowMs = Math.max(
      900000,
      Math.min(21600000, Number.isFinite(options.windowMs) ? options.windowMs! : 900000),
    );
  }
  async ready(): Promise<void> {
    await this.initializing;
    if (this.initializationFailed) throw Error('Stall recorder initialization failed');
  }
  /** Sampling may start before construction; only running-engine pauses spend the capture. */
  async arm(): Promise<void> {
    if (this.armed || this.stopped) return;
    this.armed = true;
    this.armedAt = Date.now();
    this.triggers = [];
    this.gc = [];
    this.gcEventCount = 0;
    this.gcDroppedThroughMono = undefined;
    this.lastMono = performance.now();
    this.lastWall = Date.now();
    this.lastCpu = process.cpuUsage();
    await this.status();
  }
  private post<T = unknown>(method: string, params: object = {}): Promise<T> {
    return new Promise((resolve, reject) => {
      this.session.post(method, params, (e, value) => (e ? reject(e) : resolve(value as T)));
    });
  }
  start(): ReturnType<typeof setInterval> {
    if (this.timer) return this.timer;
    this.lastMono = performance.now();
    this.lastWall = Date.now();
    this.lastCpu = process.cpuUsage();
    if (this.armed) this.armedAt = Date.now();
    this.timer = setInterval(() => {
      const mono = performance.now(),
        wall = Date.now(),
        cpu = process.cpuUsage();
      if (this.profiling && this.armed && !this.stopped && mono - this.lastMono > 1000) {
        this.triggers.push({
          at: wall,
          fromMono: this.lastMono + 100,
          toMono: mono,
          monotonicDelayMs: mono - this.lastMono - 100,
          wallDelayMs: wall - this.lastWall - 100,
          intervalMs: mono - this.lastMono,
          intervalProcessCpuMs: (cpu.user - this.lastCpu.user + cpu.system - this.lastCpu.system) / 1000,
        });
        if (this.triggers.length > 16) this.triggers.shift();
        if (!this.gcOnly || this.triggers.some((t) => gcAssociatedStall(t, this.gc))) this.capture();
      }
      this.lastMono = mono;
      this.lastWall = wall;
      this.lastCpu = cpu;
    }, 100);
    this.timer.unref();
    // One start only: repeated Profiler.start itself caused ~0.9s pauses live.
    this.rotation = setTimeout(() => this.capture(), this.windowMs);
    this.rotation.unref();
    this.observer = new PerformanceObserver((list) => this.observeGC(list.getEntries()));
    this.observer.observe({ entryTypes: ['gc'] });
    this.initializing = (async () => {
      if (this.stopped) return;
      this.startMemory = process.memoryUsage();
      this.session.connect();
      this.connected = true;
      if (this.allocations && !this.stopped) {
        await this.post('HeapProfiler.startSampling', {
          samplingInterval: 1048576,
          stackDepth: 24,
          includeObjectsCollectedByMajorGC: true,
          includeObjectsCollectedByMinorGC: true,
        });
        this.heapSampling = true;
      }
      await this.post('Profiler.enable');
      await this.post('Profiler.setSamplingInterval', { interval: 20000 });
      if (!this.stopped) await this.begin();
      await this.status();
    })().catch(async () => {
      this.initializationFailed = true;
      this.errors++;
      this.stopped = true;
      await this.stopHeap();
      this.disconnect();
      await this.status();
    });
    return this.timer;
  }
  private observeGC(entries: PerformanceEntry[]) {
    for (const e of entries)
      if (Number.isFinite(e.duration) && e.duration >= 0) {
        this.gcEventCount++;
        this.gc.push({
          at: performance.timeOrigin + e.startTime,
          fromMono: e.startTime,
          durationMs: e.duration,
          kind: (e as typeof e & { detail?: { kind?: number } }).detail?.kind ?? 0,
        });
        if (this.gc.length > 4096) {
          const dropped = this.gc.shift()!;
          this.gcDroppedThroughMono = Math.max(
            this.gcDroppedThroughMono ?? -Infinity,
            dropped.fromMono + dropped.durationMs,
          );
        }
        if (
          this.armed &&
          this.gcOnly &&
          this.triggers.some(
            (t) =>
              e.startTime <= t.toMono &&
              e.startTime + e.duration >= t.fromMono &&
              gcAssociatedStall(t, this.gc),
          )
        )
          this.capture();
      }
  }
  private capture() {
    if (this.rotating || !this.profiling || this.stopped) return;
    this.rotating = true;
    this.work = this.rotate()
      .catch(async () => {
        this.errors++;
        this.stopped = true;
        await this.stopHeap();
        this.disconnect();
        await this.status();
      })
      .finally(() => {
        this.rotating = false;
      });
  }
  private async begin() {
    this.startMono = performance.now();
    await this.post('Profiler.start');
    this.lastMono = performance.now();
    this.lastWall = Date.now();
    this.lastCpu = process.cpuUsage();
    this.profiling = true;
  }
  private async stopHeap() {
    if (!this.heapSampling) return undefined;
    this.heapSampling = false;
    try {
      return (await this.post<{ profile: HeapProfiler.SamplingHeapProfile }>('HeapProfiler.stopSampling'))
        .profile;
    } catch {
      this.errors++;
      return undefined;
    }
  }
  private async rotate() {
    // Timer delivery may precede the GC observer. Let queued observations arrive
    // before freezing the evidence, without restarting or forcing either profiler.
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    this.observeGC(this.observer?.takeRecords() ?? []);
    const startMono = this.startMono;
    const { profile } = await this.post<{ profile: Profiler.Profile }>('Profiler.stop');
    this.profiling = false;
    const heap = await this.stopHeap();
    const triggers = this.triggers.splice(0).filter((t) => !this.gcOnly || gcAssociatedStall(t, this.gc));
    if (
      triggers.length &&
      (!this.gcOnly || triggers.some((t) => gcAssociatedStall(t, this.gc))) &&
      this.captures < 1
    ) {
      const record = {
        at: Date.now(),
        pid: process.pid,
        node: process.version,
        samplingIntervalUs: 20000,
        gcOnly: this.gcOnly,
        armedAt: this.armedAt,
        observedMs: performance.now() - startMono,
        memory: { start: this.startMemory, end: process.memoryUsage() },
        triggers: triggers.map((t) => ({
          ...t,
          observedGcMs: gcOverlapMs(t, this.gc),
          gcCoverageComplete:
            this.gcDroppedThroughMono === undefined || t.fromMono >= this.gcDroppedThroughMono,
        })),
        gcEventCount: this.gcEventCount,
        gcMinimumDurationMs: 0,
        gc: this.gc.splice(0),
        hotspots: stallHotspots(profile, startMono, triggers),
        allocations: heap
          ? { samplingIntervalBytes: 1048576, includesCollected: true, hotspots: allocationHotspots(heap) }
          : undefined,
        // Long windows retain bounded stack summaries, not hours of raw CPU samples.
        profile: this.windowMs <= 900000 ? profile : undefined,
      };
      const json = JSON.stringify(record);
      if (Buffer.byteLength(json) <= 4 * 1024 * 1024) {
        await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
        const dest = path.join(this.dir, `capture-${this.captures}.json`);
        await fs.writeFile(dest + '.tmp', json, { mode: 0o600 });
        await fs.rename(dest + '.tmp', dest);
        this.captures++;
      } else {
        this.errors++;
        this.stopped = true;
      }
    }
    this.stopped = true;
    if (this.stopped) {
      if (this.profiling) {
        await this.post('Profiler.stop');
        this.profiling = false;
      }
      this.disconnect();
    }
    await this.status();
  }
  private async status() {
    try {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      await fs.chmod(this.dir, 0o700);
      await fs.writeFile(
        path.join(this.dir, 'status.json'),
        JSON.stringify({
          at: Date.now(),
          profiling: this.profiling,
          stopped: this.stopped,
          captures: this.captures,
          errors: this.errors,
          samplingIntervalUs: 20000,
          windowMs: this.windowMs,
          gcOnly: this.gcOnly,
          armed: this.armed,
          armedAt: this.armedAt,
          captureLimit: 1,
          allocationSampling: this.heapSampling,
        }),
        { mode: 0o600 },
      );
    } catch {
      this.errors++;
    }
  }
  private disconnect() {
    clearInterval(this.timer);
    clearInterval(this.rotation);
    this.observer?.disconnect();
    if (this.connected) {
      try {
        this.session.disconnect();
      } catch {
        /* diagnostics only */
      }
    }
    this.connected = false;
    this.profiling = false;
  }
  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearInterval(this.rotation);
    this.observer?.disconnect();
    await this.initializing;
    await this.work;
    if (this.profiling) {
      try {
        await this.rotate();
      } catch {
        this.errors++;
      }
    }
    await this.stopHeap();
    this.disconnect();
    await this.status();
  }
}
