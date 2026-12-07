import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { url } from 'node:inspector';
import { StallTrace, gcAssociatedStall, gcOverlapMs } from './stallTrace.ts';

function knownCpuStall() {
  const end = performance.now() + 1250;
  let value = 1;
  while (performance.now() < end) value = Math.imul(value + 1, 3);
  return value;
}
test('port-free recorder captures the actual delayed stack privately and stops profiling cleanly', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stall-trace-'));
  const before = url();
  const trace = new StallTrace(dir);
  try {
    trace.start();
    await trace.ready();
    knownCpuStall();
    let status: any;
    for (let i = 0; i < 80; i++) {
      await new Promise((r) => setTimeout(r, 25));
      status = JSON.parse(await fs.readFile(path.join(dir, 'status.json'), 'utf8'));
      if (status.stopped) break;
    }
    assert.equal(status.stopped, true, 'first capture must stop automatically');
    assert.equal(status.profiling, false);
    assert.equal(status.captureLimit, 1);
    await trace.stop();
    assert.equal(trace.errors, 0);
    assert.equal(trace.captures, 1);
    assert.equal(url(), before);
    const file = path.join(dir, 'capture-0.json'),
      record = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.ok(record.triggers.some((t: any) => t.monotonicDelayMs >= 900));
    assert.equal(record.pid, process.pid);
    assert.ok(record.triggers.some((t: any) => t.intervalProcessCpuMs > 0));
    assert.ok(record.hotspots.some((h: any) => h.sampleCount > 0 && h.largestIntervalMs > 0));
    assert.ok(
      record.hotspots.some((h: any) => h.stack.some((f: any) => f.functionName === 'knownCpuStall')),
      JSON.stringify(record.hotspots),
    );
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    assert.ok((await fs.stat(file)).size < 4 * 1024 * 1024);
  } finally {
    await trace.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
test('immediate shutdown cannot leave a profiler initialization rejection or listener running', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stall-stop-'));
  const before = url();
  const trace = new StallTrace(dir);
  try {
    trace.start();
    await trace.stop();
    await trace.stop();
    assert.equal(trace.captures, 0);
    assert.equal(url(), before);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function knownAllocation() {
  return Array.from({ length: 180000 }, (_, i) => ({ i, text: ('allocation-' + i).repeat(10) }));
}
test('opt-in allocation recording attributes allocations without object contents and stops both samplers', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stall-alloc-'));
  const before = url(),
    trace = new StallTrace(dir, { allocations: true });
  try {
    trace.start();
    await trace.ready();
    const held = knownAllocation();
    knownCpuStall();
    await new Promise((r) => setTimeout(r, 150));
    await trace.stop();
    assert.equal(held.length, 180000);
    assert.equal(trace.errors, 0);
    assert.equal(trace.captures, 1);
    assert.equal(url(), before);
    const record = JSON.parse(await fs.readFile(path.join(dir, 'capture-0.json'), 'utf8'));
    assert.ok(
      record.allocations.hotspots.some((h: any) =>
        h.stack.some((f: any) => f.functionName === 'knownAllocation'),
      ),
    );
    const status = JSON.parse(await fs.readFile(path.join(dir, 'status.json'), 'utf8'));
    assert.equal(status.allocationSampling, false);
    assert.equal(status.profiling, false);
  } finally {
    await trace.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('GC capture requires a real monotonic pause dominated by observed collection', () => {
  const t = { at: 10000, fromMono: 1000, toMono: 2200, monotonicDelayMs: 1200, wallDelayMs: 1200 };
  const g = { at: 10000, fromMono: 1100, durationMs: 950, kind: 4 };
  assert.equal(gcAssociatedStall(t, [g]), true);
  assert.equal(gcOverlapMs(t, [g, g]), 950, 'overlapping observations must not double-count GC time');
  assert.equal(gcOverlapMs(t, [{ ...g, durationMs: 20 }]), 20, 'short collections must remain visible');
  assert.equal(gcAssociatedStall({ ...t, monotonicDelayMs: 1 }, [g]), false);
  assert.equal(gcAssociatedStall(t, [{ ...g, durationMs: 100 }]), false);
  assert.equal(gcAssociatedStall(t, [{ ...g, fromMono: 3000 }]), false);
  assert.equal(gcAssociatedStall(t, []), false);
});
test('extended GC recorder ignores an unrelated CPU stall and stops cleanly', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stall-gc-'));
  const trace = new StallTrace(dir, { gcOnly: true, allocations: true, windowMs: 21600000 });
  try {
    trace.start();
    await trace.ready();
    knownCpuStall();
    await new Promise((r) => setTimeout(r, 150));
    await trace.stop();
    assert.equal(trace.errors, 0);
    assert.equal(trace.captures, 0);
    const status = JSON.parse(await fs.readFile(path.join(dir, 'status.json'), 'utf8'));
    assert.equal(status.windowMs, 21600000);
    assert.equal(status.gcOnly, true);
    assert.equal(status.profiling, false);
    assert.equal(status.allocationSampling, false);
  } finally {
    await trace.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('initialization failure rejects readiness, replaces stale status and stops diagnostics', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stall-init-'));
  const trace = new StallTrace(dir, { gcOnly: true, allocations: true, windowMs: 21600000 });
  await fs.writeFile(path.join(dir, 'status.json'), JSON.stringify({ at: 1, captures: 1, stopped: true }));
  (trace as any).post = async () => {
    throw Error('injected sampler initialization failure');
  };
  try {
    trace.start();
    await assert.rejects(trace.ready(), /initialization failed/);
    const status = JSON.parse(await fs.readFile(path.join(dir, 'status.json'), 'utf8'));
    assert.ok(status.at > 1);
    assert.equal(status.gcOnly, true);
    assert.equal(status.errors, 1);
    assert.equal(status.captures, 0);
    assert.equal(status.stopped, true);
    assert.equal(status.profiling, false);
    assert.equal(status.allocationSampling, false);
    await trace.stop();
    await trace.stop();
    assert.equal(trace.errors, 1);
  } finally {
    await trace.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
test('correlated GC observation saves a long-window summary and stops both samplers', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stall-gc-capture-'));
  const trace = new StallTrace(dir, { gcOnly: true, allocations: true, windowMs: 21600000 });
  try {
    trace.start();
    await trace.ready();
    const begin = performance.now(),
      held = knownAllocation();
    knownCpuStall();
    // Inject an observed interval to test correlation/persistence deterministically.
    // This synthetic fixture is not evidence of a live GC pause.
    (trace as any).gc.push({
      at: performance.timeOrigin + begin,
      fromMono: begin,
      durationMs: performance.now() - begin,
      kind: 4,
    });
    let status: any;
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 25));
      status = JSON.parse(await fs.readFile(path.join(dir, 'status.json'), 'utf8'));
      if (status.stopped) break;
    }
    assert.equal(held.length, 180000);
    assert.equal(status.errors, 0);
    assert.equal(status.captures, 1);
    assert.equal(status.stopped, true);
    assert.equal(status.profiling, false);
    assert.equal(status.allocationSampling, false);
    const record = JSON.parse(await fs.readFile(path.join(dir, 'capture-0.json'), 'utf8'));
    assert.equal(record.gcOnly, true);
    assert.equal(record.profile, undefined);
    assert.ok(record.triggers.length);
    assert.ok(record.allocations.hotspots.length);
    assert.ok(record.hotspots.some((h: any) => h.stack.some((f: any) => f.functionName === 'knownCpuStall')));
  } finally {
    await trace.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('sampling before construction cannot spend the capture before the engine is armed', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stall-arm-'));
  const trace = new StallTrace(dir, { armed: false });
  let starts = 0;
  const post = (trace as any).post.bind(trace);
  (trace as any).post = (method: string, params: object) => {
    if (method === 'Profiler.start') starts++;
    return post(method, params);
  };
  try {
    trace.start();
    await trace.ready();
    knownCpuStall();
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(trace.captures, 0);
    let status = JSON.parse(await fs.readFile(path.join(dir, 'status.json'), 'utf8'));
    assert.equal(status.armed, false);
    assert.equal(status.profiling, true);
    await trace.arm();
    knownCpuStall();
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 25));
      status = JSON.parse(await fs.readFile(path.join(dir, 'status.json'), 'utf8'));
      if (status.stopped) break;
    }
    assert.equal(starts, 1, 'arming must not restart the CPU profiler');
    assert.equal(status.armed, true);
    assert.equal(status.captures, 1);
    assert.equal(status.stopped, true);
    assert.equal(status.errors, 0);
    const record = JSON.parse(await fs.readFile(path.join(dir, 'capture-0.json'), 'utf8'));
    assert.ok(record.armedAt);
    assert.ok(record.triggers.every((t: any) => t.at >= record.armedAt));
  } finally {
    await trace.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a wall clock step cannot consume a real-pause capture', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stall-clock-'));
  const trace = new StallTrace(dir);
  try {
    trace.start();
    await trace.ready();
    const now = Date.now.bind(Date);
    t.mock.method(Date, 'now', () => now() + 5000);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(trace.captures, 0);
    await trace.stop();
    assert.equal(trace.errors, 0);
  } finally {
    t.mock.restoreAll();
    await trace.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a pause capture drains GC observations queued after the timer callback', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stall-queued-gc-'));
  const trace = new StallTrace(dir);
  try {
    trace.start();
    await trace.ready();
    const begin = performance.now();
    knownCpuStall();
    // Synthetic observer delivery tests ordering only, not evidence of live GC.
    const event = { startTime: begin, duration: performance.now() - begin, detail: { kind: 4 } };
    let pending = true;
    (trace as any).observer.takeRecords = () => {
      if (!pending) return [];
      pending = false;
      return [event];
    };
    let status: any;
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 25));
      status = JSON.parse(await fs.readFile(path.join(dir, 'status.json'), 'utf8'));
      if (status.stopped) break;
    }
    assert.equal(status.captures, 1);
    assert.equal(status.errors, 0);
    const record = JSON.parse(await fs.readFile(path.join(dir, 'capture-0.json'), 'utf8'));
    assert.equal(record.gcMinimumDurationMs, 0);
    assert.ok(record.gcEventCount >= 1);
    assert.ok(record.triggers.some((t: any) => t.observedGcMs >= 900 && t.gcCoverageComplete));
  } finally {
    await trace.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
