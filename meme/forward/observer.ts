import { lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { frames, type Asset, type Bar, type Desk } from "../../shared/meme.ts";
import { step, windowBars } from "../scanners.ts";
import type { Sample } from "./rules.ts";
import { advance, report, start, type State } from "./simulation.ts";

function read(dir: string, file: string) {
  const path = join(dir, file + ".json"),
    info = lstatSync(path);
  if (!info.isFile() || info.size > 900000) throw Error("Invalid snapshot");
  return JSON.parse(readFileSync(path, "utf8"));
}
function valid(a: Asset) {
  return (
    [a.id, a.fee, a.tick, a.cv, a.maintenance, a.maxLev].every(
      (n) => Number.isFinite(n) && n > 0,
    ) &&
    a.fee < 0.01 &&
    typeof a.active === "boolean"
  );
}

function samples(view: Desk, dir: string, end: number) {
  const rows: Sample[] = [];
  const readings = new Map(view.rows.map((r) => [r.symbol + "-" + r.tf, r]));
  let expected = 0;
  for (const symbol of new Set(view.symbols)) {
    if (!/^[A-Z0-9]{1,24}USD$/.test(symbol)) continue;
    for (const tf of frames) {
      if (end % step(tf)) continue;
      expected++;
      const key = symbol + "-" + tf,
        r = readings.get(key);
      if (
        !r ||
        r.at !== end ||
        ![r.atr, r.upper, r.lower, r.relative].every(Number.isFinite) ||
        r.atr <= 0 ||
        !Array.isArray(r.triggers) ||
        !r.triggers.every(
          (t) =>
            t &&
            (t.side === "long" || t.side === "short") &&
            Number.isFinite(t.stop) &&
            t.stop > 0,
        )
      )
        continue;
      try {
        const data = read(dir, key);
        if (
          data.symbol !== symbol ||
          data.tf !== tf ||
          !Number.isSafeInteger(data.at) ||
          data.at < end ||
          data.at > end + 30000 ||
          data.at > view.at ||
          data.asset.symbol !== symbol ||
          !valid(data.asset) ||
          !Array.isArray(data.bars) ||
          data.bars.length > 96
        )
          continue;
        // Reuse the publisher's 50–96 continuous bar check. A shorter
        // response is normal for thin markets. Never pad or drop a bar.
        const bars = windowBars(
          data.bars.map((b: Bar) => ({
            ...b,
            time: b.time / 1000,
          })),
          tf,
          end,
        );
        if (bars.length !== data.bars.length || bars.at(-1)!.close !== r.price)
          continue;
        rows.push({ asset: data.asset, reading: r, bars });
      } catch {
        // Count missing or conflicting candles in coverage, never synthesize a print.
      }
    }
  }
  return { rows, expected };
}

// The service can read only public market snapshots. The cursor and every
// decision for a minute commit together to a private, independent database.
export class ForwardObserver {
  private db: DatabaseSync;
  constructor(directory: string) {
    this.db = new DatabaseSync(join(directory, "forward.db"));
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA max_page_count=65536;
      CREATE TABLE IF NOT EXISTS sessions(account INTEGER PRIMARY KEY, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS coverage(account INTEGER, minute INTEGER, expected INTEGER, scanned INTEGER,
        shortWindows INTEGER, PRIMARY KEY(account, minute));
      CREATE TABLE IF NOT EXISTS events(account INTEGER, minute INTEGER, strategy TEXT, kind TEXT, detail TEXT);
    `);
  }
  close() {
    this.db.close();
  }
  poll(dir: string, out: string, now: number) {
    const view: Desk = read(dir, "view");
    if (
      view.version !== 1 ||
      view.desk !== "meme" ||
      view.mode !== "paper" ||
      !Number.isSafeInteger(view.start) ||
      view.start <= 0 ||
      view.start > view.at ||
      !Number.isSafeInteger(view.at) ||
      view.at > now ||
      now - view.at > 12000 ||
      !Number.isSafeInteger(view.productsAt) ||
      view.productsAt > view.at ||
      now - view.productsAt > 600000 ||
      !view.symbols.length ||
      view.symbols.length > 200
    )
      throw Error("Stale or invalid Meme view");
    this.db.exec("BEGIN IMMEDIATE");
    let state: State;
    try {
      const found = this.db
        .prepare("SELECT state FROM sessions WHERE account=?")
        .get(view.start);
      state = found ? JSON.parse(String(found.state)) : start(view.start, now);
      const end = Math.floor(now / 60000) * 60000;
      // Wait for the desk's 30s signal window, then decide before the next open.
      if (end > state.through && view.at >= end + 30000 && now < end + 55000) {
        const { rows, expected } = samples(view, dir, end);
        this.db
          .prepare("INSERT INTO coverage VALUES(?,?,?,?,?)")
          .run(
            view.start,
            end,
            expected,
            rows.length,
            rows.filter((r) => r.bars.length < 96).length,
          );
        const insert = this.db.prepare("INSERT INTO events VALUES(?,?,?,?,?)");
        advance(state, end, rows, expected, (name, kind, detail) => {
          insert.run(view.start, end, name, kind, JSON.stringify(detail));
        });
      } else if (found) {
        this.db.exec("COMMIT");
        return;
      }
      this.db
        .prepare("INSERT OR REPLACE INTO sessions VALUES(?,?)")
        .run(view.start, JSON.stringify(state));
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    if (!state.expected) return;
    const dest = join(out, "forward.json");
    writeFileSync(dest + ".tmp", JSON.stringify(report(state)), {
      mode: 0o640,
    });
    renameSync(dest + ".tmp", dest);
  }
}
