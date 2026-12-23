import { DatabaseSync } from "node:sqlite";
import { statfsSync } from "node:fs";
import { gzip } from "node:zlib";
import { join } from "node:path";
import type { Position } from "../shared/meme.ts";
import { executable, type Depth, type Level } from "./book.ts";

// Research only. Never write to the execution database or reuse these
// observations as new orders. Only paths observed from entry are eligible.
type Trace = { entryExchange: number; samples: string[]; bytes: number };
function through(levels: Level[], qty: number) {
  let i = 0;
  while (qty > 0 && i < levels.length) qty -= levels[i++].size;
  return levels.slice(0, i);
}
export class ExitPaths {
  private paths = new Map<string, Trace>();
  private store?: DatabaseSync;
  private writing = 0;
  private disabled = false;
  constructor(privateDir: string, fault: () => void) {
    this.dir = privateDir;
    this.fault = fault;
  }
  private readonly dir: string;
  private readonly fault: () => void;
  private disable() {
    this.disabled = true;
    this.paths.clear();
    this.fault();
  }
  private save(id: string, t: Trace) {
    if (this.writing >= 2) {
      this.fault();
      return;
    }
    this.writing++;
    gzip("[" + t.samples.join(",") + "]", { level: 1 }, (error, data) => {
      this.writing--;
      if (this.disabled) return;
      try {
        if (error) throw error;
        const fs = statfsSync(this.dir);
        if (fs.bavail * fs.bsize < 1024 ** 3) return this.disable();
        if (!this.store) {
          this.store = new DatabaseSync(join(this.dir, "exit-paths.db"));
          this.store.exec(
            "PRAGMA busy_timeout=0;PRAGMA page_size=4096;PRAGMA max_page_count=16384;CREATE TABLE IF NOT EXISTS observations(id TEXT PRIMARY KEY, samples INTEGER NOT NULL, stream BLOB NOT NULL)",
          );
        }
        this.store
          .prepare("INSERT INTO observations VALUES(?,?,?)")
          .run(id, t.samples.length, data);
      } catch {
        this.disable();
      }
    });
  }
  // Called only after the execution transaction has returned. Preserve both
  // sides through the size that could have been executed, including gaps in depth.
  observe(before: Position | undefined, after: Position | undefined, d: Depth) {
    if (this.disabled) return;
    try {
      if (!before) {
        if (after && after.time === d.received)
          this.paths.set(after.id, {
            entryExchange: d.exchange,
            samples: [],
            bytes: 0,
          });
        return;
      }
      const t = this.paths.get(before.id);
      if (!t) return; // E.g. open before restart. Never fabricate the missing prefix.
      if (!after) this.paths.delete(before.id);
      if (
        !executable(d, before.symbol, 0, d.received) ||
        d.exchange <= t.entryExchange
      )
        return;
      const sample = JSON.stringify({
        ...d,
        bids: through(d.bids, before.qty),
        asks: through(d.asks, before.qty),
      });
      t.bytes += sample.length;
      // Bound temporary memory by the ten-position cap. An incomplete
      // observation must never be presented as a complete trade path.
      if (t.bytes > 2 * 1024 * 1024) {
        this.paths.delete(before.id);
        this.fault();
        return;
      }
      t.samples.push(sample);
      if (!after) this.save(before.id, t);
    } catch {
      this.disable();
    }
  }
}
