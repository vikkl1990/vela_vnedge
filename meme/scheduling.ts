import { setTimeout as sleep } from "node:timers/promises";
import type { Frame } from "../shared/meme.ts";
import { step, windowBars } from "./scanners.ts";

// Thin markets sometimes return only the tail after a contract's first
// print in the requested period. Only admit a wider, independently complete
// exchange window. Never pad, synthesize bars or change a valid reading.
export async function closedWindow(
  tf: Frame,
  end: number,
  load: (n: number) => Promise<unknown[]>,
) {
  const raw = await load(100);
  try {
    return windowBars(raw, tf, end);
  } catch (error) {
    const tail = raw.filter((v: any) => v?.time * 1000 < end) as Record<
      string,
      number
    >[];
    if (
      tail.length >= 50 ||
      tail.some(
        (b, i) =>
          (b.time * 1000) % step(tf) !== 0 ||
          tail.findIndex((t) => t.time === b.time) !== i,
      )
    )
      throw error;
    const bars = windowBars(await load(360), tf, end);
    const byTime = new Map(bars.map((b) => [b.time, b]));
    for (const b of tail) {
      const ts = b.time * 1000,
        other = byTime.get(ts);
      if (ts < bars[0].time) continue;
      if (
        !other ||
        (["open", "high", "low", "close", "volume"] as const).some(
          (k) => other[k] !== Number(b[k]),
        )
      )
        throw Error("Conflicting closed candles");
    }
    return bars;
  }
}

// Keep the existing close priority and a single request per symbol in
// flight. A slow instrument can no longer occupy several scanner slots.
export async function runScans<T extends { a: { symbol: string } }>(
  work: T[],
  run: (v: T) => Promise<void>,
  wait: () => Promise<unknown> = () => sleep(50),
) {
  const busy = new Set<string>();
  async function worker() {
    while (work.length) {
      const idx = work.findIndex((v) => !busy.has(v.a.symbol));
      if (idx < 0) return;
      const [v] = work.splice(idx, 1);
      busy.add(v.a.symbol);
      try {
        await run(v);
      } finally {
        busy.delete(v.a.symbol);
      }
      if (work.length) await wait();
    }
  }
  await Promise.all(Array.from({ length: Math.min(5, work.length) }, worker));
}

// One hung L2 request must not stop exits or expiry checks for all
// contracts. Keep the same maximum concurrency and per-symbol cadence.
export class DepthPoller {
  private busy = new Set<string>();
  private next = new Map<string, number>();
  poll(
    now: number,
    contracts: { symbol: string; exit: boolean }[],
    run: (s: string) => Promise<void>,
  ) {
    const active = new Set(contracts.map((x) => x.symbol));
    for (const [s, t] of this.next)
      if (!active.has(s) && now >= t) this.next.delete(s);
    const due = (s: string) => this.next.get(s) ?? 0;
    for (const { symbol } of contracts
      .filter((x) => now >= due(x.symbol))
      .sort(
        (a, b) =>
          Number(b.exit) - Number(a.exit) || due(a.symbol) - due(b.symbol),
      )) {
      if (this.busy.size >= 3) break;
      if (this.busy.has(symbol)) continue;
      this.busy.add(symbol);
      this.next.set(symbol, now + 1500);
      void run(symbol).finally(() => this.busy.delete(symbol));
    }
  }
}
