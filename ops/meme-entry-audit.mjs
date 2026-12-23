// Isolated recorded-ticket replay. Never grants capital to unobserved replacement trades.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { frames } from "../shared/meme.ts";
import { PaperBook } from "../meme/book.ts";
const [file, dir, deployed = "Infinity"] = process.argv.slice(2);
const { signals, fills, account, at } = JSON.parse(readFileSync(file));
const lookup = new Map(signals.map((s) => [s.id, s]));
const exits = new Map(
  fills.filter((f) => f.net !== null).map((f) => [f.id, f]),
);
const entries = fills.filter((f) => f.net === null);
assert.equal(entries.length, exits.size + account.positions.length);
assert.equal(exits.size, account.closed);
const rows = [];
for (const f of entries) {
  const p = f.position,
    a = p.asset,
    s = lookup.get(f.id),
    x = exits.get(f.id);
  assert(
    s && s.status === "Filled" && f.time >= s.at && f.ready === s.at + 750,
  );
  const book = new PaperBook(":memory:", s.reading.at - 1);
  book.signal(a, s.reading, s.trigger, s.at);
  book.depth(f.depth, f.time, a);
  const check = book.snapshot();
  const blocked = check.signals[0].status === "Stop already reached at entry";
  const long = f.side === "long",
    bid = f.depth.bids[0].price,
    ask = f.depth.asks[0].price;
  // Independent tick comparison for this tick-aligned venue.
  const distanceTicks =
    (long ? 1 : -1) *
    (Math.round((long ? bid : ask) / a.tick) - Math.round(p.stop / a.tick));
  assert.equal(blocked, distanceTicks <= 0, f.id);
  if (blocked) {
    assert(f.time < Number(deployed));
    assert.equal(check.cash, 1000);
    assert.equal(check.fills.length, 0);
  } else {
    assert.equal(check.signals[0].status, "Filled", f.id);
    for (const key of ["entry", "qty", "fee", "stop", "target", "margin", "id"])
      assert.equal(check.positions[0][key], p[key], key);
    if (x) {
      // The database preserves the exit intent and the later execution depth.
      // This tests the booked fill conditional on that intent, not its trigger time.
      assert(x.position.intent && x.ready === x.position.intent.time + 750);
      book.s.positions[0].intent = x.position.intent;
      book.depth(x.depth, x.time, a);
      assert.equal(book.s.closed, 1);
      assert.equal(book.s.net, x.net);
      assert.equal(book.s.fees, f.fee + x.fee);
    }
  }
  book.db.close();
  rows.push({
    id: f.id,
    scanner: f.scanner,
    side: f.side,
    tf: f.tf,
    symbol: f.symbol,
    entryUTC: new Date(f.time).toISOString(),
    entry: f.price,
    stop: p.stop,
    bid,
    ask,
    distanceTicks,
    spreadATR: (ask - bid) / s.reading.atr,
    entryFee: f.fee,
    reason: x?.reason ?? "Open",
    exit: x?.price,
    exitFee: x?.fee,
    net: x?.net,
    blocked,
    postUpdate: f.time >= Number(deployed),
  });
}
const write = (name, data) =>
  writeFileSync(
    join(dir, name + ".csv"),
    [Object.keys(data[0]), ...data.map((x) => Object.values(x))]
      .map((r) => r.join(","))
      .join("\n") + "\n",
  );
write("meme-entry-replay", rows);
const sum = (a, k) => a.reduce((v, x) => v + x[k], 0);
const stats = (rows) => {
  const closed = rows.filter((x) => x.net != null),
    wins = closed.filter((x) => x.net > 0).length;
  return {
    closed: closed.length,
    wins,
    winPct: closed.length ? +((100 * wins) / closed.length).toFixed(2) : "",
    netUSD: +sum(closed, "net").toFixed(6),
  };
};
const prefix = (s, o) =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [s + "_" + k, v]));
const result = [];
for (const scanner of ["Momentum", "EMA 9/21", "Band reclaim", "Liquidity"])
  for (const side of ["short", "long"])
    for (const tf of frames) {
      const isCell = (x) =>
        x.scanner === scanner && x.side === side && x.tf === tf;
      const r = rows.filter(isCell),
        triggers = signals.filter(isCell);
      const keep = r.filter((x) => !x.blocked);
      result.push({
        scanner,
        side,
        tf,
        signals: triggers.length,
        filled: r.length,
        open: r.filter((x) => x.net == null).length,
        liveStopRejects: triggers.filter(
          (x) => x.status === "Stop already reached at entry",
        ).length,
        ...stats(r),
        ...prefix("validStop", stats(keep)),
        ...prefix(
          "alsoSpreadBelowATR_research",
          stats(keep.filter((x) => x.spreadATR < 1 - 1e-8)),
        ),
        postEntries: r.filter((x) => x.postUpdate).length,
        ...prefix(
          "postExit",
          stats(r.filter((x) => exits.get(x.id)?.time >= Number(deployed))),
        ),
      });
    }
assert.equal(sum(result, "filled"), entries.length);
assert.equal(sum(result, "signals"), signals.length);
assert(
  Math.abs(
    sum(
      rows.filter((x) => x.net != null),
      "net",
    ) - account.net,
  ) < 1e-7,
);
write("meme-scanner-side-frame", result);
const summary = {
  at,
  actual: stats(rows),
  replayed: stats(rows.filter((x) => !x.blocked)),
  removed: stats(rows.filter((x) => x.blocked)),
  open: account.positions.length,
  removedOpen: rows.filter((x) => x.blocked && x.net == null).length,
  postEntries: sum(result, "postEntries"),
  postExits: sum(result, "postExit_closed"),
  liveStopRejects: sum(result, "liveStopRejects"),
  momentum3mShort: result[1],
};
console.log(JSON.stringify(summary));
writeFileSync(
  join(dir, "meme-summary.json"),
  JSON.stringify(summary, null, 2) + "\n",
);
