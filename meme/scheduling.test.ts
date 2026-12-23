import test from "node:test";
import assert from "node:assert/strict";
import { closedWindow, DepthPoller, runScans } from "./scheduling.ts";
import { windowBars, step } from "./scanners.ts";
import { frames } from "../shared/meme.ts";

test("wider history admits only exchange bars with matching overlaps and never revises a valid window", async () => {
  const end = 1800000000000;
  for (const tf of frames) {
    const all = Array.from({ length: 110 }, (_, i) => ({
      time: (end - (109 - i) * step(tf)) / 1000,
      open: 10,
      close: 10,
      high: 11,
      low: 9,
      volume: i + 1,
    }));
    const valid = all.slice(-60);
    const calls: number[] = [];
    assert.deepEqual(
      await closedWindow(tf, end, async (n) => {
        calls.push(n);
        return valid;
      }),
      windowBars(valid, tf, end),
    );
    assert.deepEqual(calls, [100]);
    for (const tail of [[], all.slice(-32)]) {
      assert.deepEqual(
        await closedWindow(tf, end, async (n) => (n === 100 ? tail : all)),
        windowBars(all, tf, end),
      );
    }
    const tail = all.slice(-32);
    for (const bad of [
      all.slice(-22),
      all.slice(0, -2),
      all.filter((_, i) => i !== 84),
      all.map((x, i) => (i === 99 ? { ...x, volume: 0 } : x)),
      all.map((x, i) => (i === 62 ? { ...x, low: 12 } : x)),
    ]) {
      await assert.rejects(
        closedWindow(tf, end, async (n) => (n === 100 ? tail : bad)),
      );
    }
    await assert.rejects(
      closedWindow(tf, end, async (n) =>
        n === 100 ? all.filter((_, i) => i !== 99) : all,
      ),
    );
  }
});
test("all 165 scans run once with at most five active and one in flight per symbol", async () => {
  const busy = new Set<string>(),
    seen = new Map<string, string[]>();
  let peak = 0;
  const work = frames.flatMap((tf) =>
    Array.from({ length: 33 }, (_, i) => ({ tf, a: { symbol: "TEST" + i } })),
  );
  await runScans(
    work,
    async ({ tf, a: { symbol: s } }) => {
      assert(!busy.has(s));
      busy.add(s);
      peak = Math.max(peak, busy.size);
      const order = seen.get(s) ?? [];
      order.push(tf);
      seen.set(s, order);
      await new Promise((r) => setImmediate(r));
      busy.delete(s);
    },
    async () => {},
  );
  assert.equal(peak, 5);
  assert.equal(seen.size, 33);
  for (const order of seen.values()) assert.deepEqual(order, frames);
});
test("a delayed L2 call cannot block other exits, overlap its own market or exceed three requests", async () => {
  const poller = new DepthPoller();
  const launched: string[] = [];
  const pending = new Map<string, () => void>();
  const run = async (s: string) => {
    launched.push(s);
    await new Promise<void>((r) => pending.set(s, r));
  };
  const list = ["A", "B", "C", "D", "E"].map((symbol) => ({
    symbol,
    exit: symbol === "E",
  }));
  poller.poll(10, list, run);
  assert.deepEqual(launched, ["E", "A", "B"]);
  pending.get("A")!();
  pending.get("B")!();
  await new Promise((r) => setImmediate(r));
  poller.poll(110, list, run);
  assert.deepEqual(launched, ["E", "A", "B", "C", "D"]);
  pending.get("C")!();
  pending.get("D")!();
  await new Promise((r) => setImmediate(r));
  poller.poll(1509, list, run);
  assert.equal(launched.length, 5);
  poller.poll(1510, list, run);
  assert.deepEqual(launched.slice(5), ["A", "B"]);
  for (const done of pending.values()) done();
});
