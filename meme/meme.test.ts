import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { frames, type Asset, type Reading } from "../shared/meme.ts";
import { markets, analyze, step, windowBars } from "./scanners.ts";
import { executable, sweep, PaperBook, type Depth } from "./book.ts";
const symbol = "DOGEUSD",
  a: Asset = {
    id: 3,
    symbol,
    tick: 0.00001,
    cv: 10,
    fee: 0.0005,
    maintenance: 0.025,
    active: true,
    maxLev: 20,
  };
const end = 1800000000000;
const q = {
  bid: 0.09999,
  ask: 0.1,
  bidQty: 10000,
  askQty: 3000,
  turnover: 1e6,
  at: end,
  change: 0,
};
const levels = (time: number, bid = 0.09999): Depth => ({
  symbol,
  requested: time,
  received: time + 100,
  exchange: time + 50,
  bids: [{ price: bid, size: 5000 }],
  asks: [{ price: bid + 0.00001, size: 5000 }],
});
function candle(tf: (typeof frames)[number]) {
  const bars = Array.from({ length: 90 }, (_, i) => ({
    time: (end - (90 - i) * step(tf)) / 1000,
    open: 0.099,
    low: 0.0988,
    high: i === 89 ? 0.1 : 0.0993,
    close: i === 89 ? 0.1 : 0.099,
    volume: i === 89 ? 400 : 60,
  }));
  return bars;
}
const r: Reading = analyze(a, "1m", windowBars(candle("1m"), "1m", end), q);
test("Only live, tagged Delta meme perpetuals are admitted", () => {
  const item = {
    symbol,
    contract_type: "perpetual_futures",
    notional_type: "vanilla",
    state: "live",
    product_specs: { tags: ["meme"], only_reduce_only_orders_allowed: false },
    trading_status: "operational",
    contract_value: "10",
    initial_margin: 5,
    maintenance_margin: "2.5",
    taker_commission_rate: "0.0005",
    tick_size: 0.00001,
    id: 3,
  };
  assert.deepEqual(
    markets([
      item,
      { ...item, symbol: "ETHUSD" },
      { ...item, contract_type: "call_options" },
      { ...item, product_specs: {} },
      { ...item, state: "expired" },
    ]),
    [a],
  );
});
test("all five frames reject gaps, ignore forming bars and report confirmed triggers", () => {
  for (const tf of frames) {
    const b = candle(tf);
    const closed = windowBars([...b, { ...b[0], time: end / 1000 }], tf, end);
    assert.equal(closed.length, 90);
    assert.ok(
      analyze(a, tf, closed, q).triggers.some(
        (x) => x.scanner === "Momentum" && x.side === "long",
      ),
    );
    assert.throws(() =>
      windowBars(
        b.filter((_, i) => i !== 77),
        tf,
        end,
      ),
    );
    const mirror = closed.map((z) => ({
      ...z,
      open: 0.2 - z.open,
      high: 0.2 - z.low,
      low: 0.2 - z.high,
      close: 0.2 - z.close,
    }));
    assert.ok(
      analyze(a, tf, mirror, q).triggers.some(
        (x) => x.scanner === "Momentum" && x.side === "short",
      ),
    );
  }
});
test("depth is executable only after latency with enough whole lots on the correct side", () => {
  const d = levels(end);
  assert.ok(executable(d, symbol, end, end + 100));
  for (const x of [
    { symbol: "BTCUSD" },
    { requested: end - 1 },
    { exchange: end - 1 },
    { bids: d.asks },
    { bids: [] },
    { received: end + 200 },
  ])
    assert.ok(!executable({ ...d, ...x }, symbol, end, end + 100));
  assert.ok(!executable(d, symbol, end, end + 4000));
  assert.equal(sweep(d.asks, 5001), null);
  assert.equal(
    sweep(
      [
        { price: 3, size: 1 },
        { price: 5, size: 2 },
      ],
      2,
    )?.price,
    4,
  );
});
test("a stop survives restart, cannot reuse the triggering book, and posts a single verified exit", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "meme-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "book.db");
  let book = new PaperBook(file, end - 1000);
  const trigger = r.triggers[0];
  for (let i = 0; i < 2; i++) book.signal(a, r, trigger, end);
  assert.equal(book.s.pending.length, 1);
  book.depth(levels(end), end + 100, a);
  assert.equal(book.s.positions.length, 0);
  book.depth(levels(end + 800), end + 900, a);
  assert.equal(book.s.positions.length, 1);
  assert.ok(book.free() < 950);
  book.control("pause", "", end + 1000);
  const stop = levels(end + 2100, 0.098);
  book.depth(stop, end + 2200, a);
  assert.equal(book.s.positions[0].intent?.reason, "Stop");
  book.db.close();
  book = new PaperBook(file, end + 2400);
  book.depth(stop, end + 3100, a);
  assert.equal(book.s.positions.length, 1);
  book.depth(levels(end + 3200, 0.098), end + 3300, a);
  const x = book.snapshot();
  assert.equal(x.closed, 1);
  assert.equal(x.fills.length, 2);
  assert.ok(x.fills[0].waived);
  assert.ok(x.paused);
  assert.ok(Math.abs(x.cash - 1000 - x.net) < 1e-9);
  book.db.close();
});
test("rollback leaves no partial receipt and late exits pay fees", () => {
  const book = new PaperBook(":memory:", end - 100);
  book.signal(a, r, { side: "short", scanner: "Short", stop: 0.101 }, end);
  book.db.exec(
    "create trigger abortInsert before insert on receipts begin select raise(abort,'abort');end",
  );
  assert.throws(() => book.depth(levels(end + 800), end + 900, a));
  assert.equal(book.s.pending.length, 1);
  assert.equal(book.s.cash, 1000);
  book.db.exec("drop trigger abortInsert");
  book.depth(levels(end + 1000), end + 1100, a);
  assert.equal(book.s.positions.length, 1);
  book.control("close", book.s.positions[0].id, end + 910000);
  book.depth(levels(end + 911000, 0.098), end + 911100, a);
  const x = book.snapshot();
  assert.equal(x.closed, 1);
  assert.ok(x.fills.every((f) => f.fee > 0 && !f.waived));
  assert.ok(x.net > 0);
  // The shared book gets one closed trade with both legs' fees, and the same net as the account.
  const h = book.history(end + 912000);
  assert.equal(h.trades.length, 1);
  const [trade] = h.trades;
  assert.equal(trade.net, x.net);
  assert.ok(Math.abs(trade.fees! - x.fees) < 1e-12);
  assert.equal(trade.side, "short");
  assert.ok(trade.entryAt < trade.exitAt && trade.entryPrice! > trade.exitPrice!);
  assert.ok(trade.r! > 0);
  assert.deepEqual(
    h.days.map((d) => [d.closed, d.wins, d.net]),
    [[1, 1, x.net]],
  );
  assert.equal(book.history(end + 913000).trades.length, 1);
  assert.equal(book.history(end + 40 * 86400000).trades.length, 0);
  assert.equal(book.history(end + 40 * 86400000).days.length, 1);
  book.db.close();
});
test("excess risk, historic entries, stale depth and pause never produce receipts", () => {
  const book = new PaperBook(":memory:", end);
  book.signal(a, { ...r, at: end - 60000 }, r.triggers[0], end);
  book.signal(a, r, { side: "long", scanner: "Risk", stop: 0.01 }, end);
  book.depth(levels(end + 800), end + 900, a);
  book.signal(a, r, { ...r.triggers[0], scanner: "Expired" }, end);
  book.expire(end + 9000);
  book.control("pause", "", end + 10000);
  book.signal(a, r, r.triggers[0], end + 10500);
  const x = book.snapshot();
  assert.equal(x.fills.length, 0);
  assert.equal(x.pending, 0);
  assert.equal(x.signals.length, 4);
  book.db.close();
});
test("attribution survives restart, counts both fees once and never trades a missed close on startup", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "meme-actual-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "meme.db");
  let book = new PaperBook(path, end - 100);
  book.signal(a, r, { scanner: "EMA 9/21", side: "short", stop: 0.101 }, end);
  book.depth(levels(end + 900), end + 1000, a);
  const before = book.snapshot();
  assert.equal(before.totals.length, 1);
  assert.equal(before.totals[0].entries, 1);
  assert.equal(before.totals[0].closed, 0);
  book.control("close", book.s.positions[0].id, end + 1800);
  book.depth(levels(end + 3000, 0.098), end + 3100, a);
  const actual = book.snapshot();
  assert.equal(actual.totals[0].net, actual.net);
  assert.equal(actual.totals[0].fees, actual.fees);
  assert.equal(actual.totals[0].wins, 1);
  assert.equal(actual.totals[0].waived, 1);
  assert.equal(before.totals[0].closed, 0);
  book.db.close();
  book = new PaperBook(path, end + 5000);
  book.signal(
    a,
    r,
    { scanner: "Fresh scanner", side: "short", stop: 0.101 },
    end + 5500,
  );
  assert.equal(book.s.pending.length, 0);
  assert.deepEqual(book.snapshot().totals, actual.totals);
  book.db.close();
});
test("each scanner recognizes bullish and bearish setups across the full frame set", () => {
  for (const tf of frames) {
    const b = windowBars(candle(tf), tf, end);
    for (const short of [false, true]) {
      const reflect = (xs: typeof b) =>
        short
          ? xs.map((z) => ({
              ...z,
              open: 0.2 - z.open,
              close: 0.2 - z.close,
              high: 0.2 - z.low,
              low: 0.2 - z.high,
            }))
          : xs;
      const quote = short ? { ...q, bidQty: 3000, askQty: 10000 } : q;
      const side = short ? "short" : "long";
      const run = (xs: typeof b) =>
        analyze(a, tf, reflect(xs), quote)
          .triggers.filter((t) => t.side === side)
          .map((t) => t.scanner);
      const base = run(b);
      for (const id of ["EMA 9/21", "Momentum", "Liquidity"])
        assert.ok(base.includes(id), id + " " + tf + " " + side);
      const sweep = b
        .slice(0, -1)
        .concat({ ...b.at(-1)!, low: 0.098, close: 0.0991 });
      assert.ok(run(sweep).includes("Band reclaim"));
      assert.deepEqual(
        run(sweep.slice(0, -1).concat({ ...sweep.at(-1)!, volume: 0 })),
        [],
      );
    }
  }
});

test("entries require a valid stop on the actual exit quote, including decimal equality", () => {
  for (const side of ["long", "short"] as const) {
    for (const ticks of [-1, 0, 1]) {
      const book = new PaperBook(":memory:", end - 1);
      const d = levels(end + 800);
      d.asks[0].price = 0.10002;
      const dir = side === "long" ? 1 : -1;
      const mark = side === "long" ? d.bids[0].price : d.asks[0].price;
      const stop = mark - dir * (ticks * a.tick + Number.EPSILON);
      const trigger = { ...r.triggers[0], side, stop };
      book.signal(a, r, trigger, end);
      assert.equal(book.s.pending.length, 1);
      book.depth(d, end + 900, a);
      assert.equal(book.s.pending.length, 0);
      const x = book.snapshot();
      if (ticks <= 0) {
        assert.equal(x.signals[0].status, "Stop already reached at entry");
        assert.equal(x.positions.length, 0);
        assert.equal(x.fills.length, 0);
        assert.equal(x.cash, 1000);
        assert.equal(x.fees, 0);
        book.signal(a, r, trigger, end + 1000);
        assert.equal(book.s.pending.length, 0);
      } else {
        assert.equal(x.signals[0].status, "Filled");
        assert.equal(x.positions.length, 1);
        assert.equal(x.fills.length, 1);
        assert.ok(x.fees > 0);
        const next = levels(end + 2000);
        if (side === "long") next.bids[0].price = mark - a.tick;
        else next.asks[0].price = mark + a.tick;
        book.depth(next, end + 2100, a);
        assert.equal(book.s.positions[0].intent?.reason, "Stop");
      }
      book.db.close();
    }
  }
});

test("a thin top quote cannot hide an unavailable or stop-crossing full unwind", () => {
  for (const side of ["long", "short"] as const)
    for (const bookType of ["shortSize", "at", "beyond", "inside"]) {
      const book = new PaperBook(":memory:", end - 1);
      const d = levels(end + 800, 0.09999);
      const long = side === "long",
        dir = long ? 1 : -1;
      const part = long ? d.bids : d.asks;
      // Every ticket uses an even lot count in the at-stop test.
      if (!long) {
        d.bids[0].price = 0.1;
        d.asks[0].price = 0.10001;
      }
      const first = part[0].price;
      const stopPrice = first - dir * 2 * a.tick;
      part[0].size = 125;
      if (bookType !== "shortSize")
        part.push({
          price:
            first -
            dir *
              a.tick *
              (bookType === "inside" ? 3 : bookType === "at" ? 4 : 5),
          size: 500,
        });
      book.signal(a, r, { scanner: "Momentum", side, stop: stopPrice }, end);
      book.depth(d, end + 900, a);
      const snap = book.snapshot();
      assert.equal(snap.pending, 0);
      if (bookType === "inside") {
        assert.equal(snap.positions.length, 1);
        assert.equal(snap.positions[0].qty, 250);
        assert.equal(snap.fills.length, 1);
      } else {
        assert.equal(snap.cash, 1000);
        assert.equal(snap.fees, 0);
        assert.equal(snap.fills.length, 0);
        assert.equal(snap.positions.length, 0);
        assert.equal(
          snap.signals[0].status,
          bookType === "shortSize"
            ? "Insufficient full exit depth"
            : "Full exit price already at stop",
        );
        const raw = book.db.prepare("SELECT data FROM signals").get()!;
        const proof = JSON.parse(String(raw.data)).exitCheck;
        assert.equal(proof.qty, 250);
        assert.deepEqual(proof.depth, d);
        assert.equal(proof.checkedAt, end + 900);
      }
      book.db.close();
    }
});

import { ExitPaths } from "./exitPath.ts";
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { setTimeout as sleep } from "node:timers/promises";

test("exit path is separate from fills, requires the opening book, and replays the actual delayed exit", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "meme-sample-"));
  const book = new PaperBook(":memory:", end - 1);
  t.after(() => {
    book.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let faults = 0;
  const stream = new ExitPaths(dir, () => faults++),
    path = join(dir, "exit-paths.db");
  const failed = new ExitPaths(join(dir, "missing"), () => faults++);
  const opening = levels(end + 800);
  book.signal(a, r, r.triggers[0], end);
  book.depth(opening, opening.received, a);
  const p = book.s.positions[0];
  const close = levels(end + 4700, 0.098),
    stop = levels(end + 2400, 0.098);
  const orphan = new ExitPaths(dir, () => faults++);
  orphan.observe(p, undefined, close);
  await sleep(12);
  assert.equal(existsSync(path), false);
  for (const x of [stream, failed]) {
    x.observe(undefined, p, opening);
    x.observe(p, p, opening);
  }
  stop.bids = [
    { price: 0.098, size: 100 },
    { price: 0.09799, size: 300 },
    { price: 0.0979, size: 1 },
  ];
  book.depth(stop, stop.received, a);
  assert.equal(p.intent?.reason, "Stop");
  for (const x of [stream, failed]) x.observe(p, p, stop);
  book.depth(close, close.received, a);
  assert.equal(book.s.closed, 1);
  const saved = book.snapshot();
  for (const x of [stream, failed]) x.observe(p, undefined, close);
  for (let i = 0; i < 100 && (!existsSync(path) || !faults); i++)
    await sleep(10);
  assert.equal(faults, 1);
  assert.deepEqual(book.snapshot(), saved);
  const db = new DatabaseSync(path, { readOnly: true });
  const record = db.prepare("SELECT * FROM observations").get()!;
  db.close();
  assert.equal(record.id, p.id);
  assert.equal(record.samples, 2);
  const [s, c] = JSON.parse(gunzipSync(record.stream as Uint8Array).toString());
  assert.equal(s.bids.length, 2);
  assert.deepEqual(s.bids, stop.bids.slice(0, 2));
  assert.deepEqual(c, close);
  assert.equal(s.received, p.intent!.time);
  assert.equal(sweep(c.bids, p.qty)?.price, saved.fills[0].price);
});
