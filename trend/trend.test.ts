import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TREND_RULES } from "../shared/trend.ts";
import {
  averageTrueRange,
  closedDays,
  entrySignal,
  exitSignal,
  freshQuote,
  levels,
  type Bar,
} from "./rules.ts";
import { TrendBook } from "./book.ts";
import { TrendDesk } from "./desk.ts";
import { trendHistory, TREND_STRATEGY } from "./history.ts";

const DAY = 86_400;
const now = Date.UTC(2026, 11, 26, 9, 0, 0);
const today = Math.floor(now / 1000 / DAY) * DAY;
/** `n` closed days ending yesterday: flat at 100 with a 2-point range, so N is exactly 2. */
const flat = (n: number): Bar[] =>
  Array.from({ length: n }, (_, i) => ({
    time: today - (n - i) * DAY,
    open: 100,
    high: 101,
    low: 99,
    close: 100,
  }));

test("levels use only closed, consecutive days ending yesterday", () => {
  const bars = flat(60);
  const l = levels(
    [...bars, { time: today, open: 100, high: 500, low: 1, close: 300 }],
    now,
  )!;
  assert.deepEqual(
    [l.day, +l.n.toFixed(9), l.entryHigh, l.entryLow, l.exitHigh, l.exitLow],
    [today - DAY, 2, 101, 99, 101, 99],
    "today's forming bar is ignored",
  );
  assert.equal(levels(bars.slice(0, -1), now), null, "yesterday is missing");
  assert.equal(
    levels(flat(55), now),
    null,
    "55 closed days cannot give a 55-day high and a prior close",
  );
  const gap = bars.filter((_, i) => i !== 30);
  assert.equal(
    closedDays(gap, now),
    null,
    "the 29 days after the gap are too few",
  );
  assert.equal(levels(gap, now), null);
  assert.equal(averageTrueRange(flat(20), 20), null);
  // The 55-day and 20-day windows differ once an old extreme leaves the shorter window.
  const spiked = flat(60);
  spiked[20] = { ...spiked[20], high: 130, low: 80 };
  const s = levels(spiked, now)!;
  assert.deepEqual(
    [s.entryHigh, s.entryLow, s.exitHigh, s.exitLow],
    [130, 80, 101, 99],
  );
});

test("entries pay the quote: buy the ask above the 55-day high, sell the bid below the 55-day low", () => {
  const l = levels(flat(60), now)!;
  assert.equal(
    entrySignal(l, { at: now, bid: 100.9, ask: 101 }),
    null,
    "touching the high is not a break",
  );
  assert.deepEqual(entrySignal(l, { at: now, bid: 101.1, ask: 101.2 }), {
    side: "long",
    price: 101.2,
    stop: 97.2,
  });
  assert.deepEqual(entrySignal(l, { at: now, bid: 98.8, ask: 98.9 }), {
    side: "short",
    price: 98.8,
    stop: 102.8,
  });
  assert.equal(freshQuote({ at: now - 16_000, bid: 1, ask: 2 }, now), false);
  assert.equal(
    freshQuote({ at: now, bid: 2, ask: 2 }, now),
    false,
    "a crossed or locked book is not a price",
  );
  assert.equal(freshQuote({ at: now, bid: 1, ask: 2 }, now), true);
});

test("exits: the fixed stop always, the 20-day channel when levels are fresh", () => {
  const l = levels(flat(60), now)!;
  const long = { side: "long" as const, stop: 97.2 };
  assert.equal(exitSignal(long, l, { at: now, bid: 99.5, ask: 99.6 }), null);
  assert.deepEqual(exitSignal(long, l, { at: now, bid: 98.9, ask: 99 }), {
    price: 98.9,
    reason: "exit-channel",
  });
  assert.deepEqual(exitSignal(long, l, { at: now, bid: 97, ask: 97.1 }), {
    price: 97,
    reason: "stop",
  });
  assert.equal(
    exitSignal(long, null, { at: now, bid: 98.9, ask: 99 }),
    null,
    "no levels: channel not judged",
  );
  assert.deepEqual(exitSignal(long, null, { at: now, bid: 97.2, ask: 97.3 }), {
    price: 97.2,
    reason: "stop",
  });
  const short = { side: "short" as const, stop: 102.8 };
  assert.deepEqual(exitSignal(short, l, { at: now, bid: 101, ask: 101.1 }), {
    price: 101.1,
    reason: "exit-channel",
  });
  assert.deepEqual(exitSignal(short, l, { at: now, bid: 102.8, ask: 102.9 }), {
    price: 102.9,
    reason: "stop",
  });
});

test("the ledger sizes a tenth of the balance per coin, charges fees and funding, and survives a restart", () => {
  const path = join(mkdtempSync(join(tmpdir(), "trend-")), "state.json");
  const book = new TrendBook(path, now);
  assert.equal(book.quantity(100, 0.01), 100, "$100 share at $1 per contract");
  assert.equal(
    book.quantity(100_000, 1),
    0,
    "one contract is larger than the share",
  );
  assert.equal(
    book.open("BTCUSD", "long", 100_000, 90_000, 5000, 1, now),
    null,
  );
  const p = book.open("ETHUSD", "long", 100, 96, 2, 0.01, now)!;
  const feeIn = (100 * 100 * 0.01 * TREND_RULES.feePct) / 100;
  assert.equal(p.qty, 100);
  assert.equal(+p.fees.toFixed(6), +feeIn.toFixed(6));
  assert.throws(
    () => book.open("ETHUSD", "short", 100, 104, 2, 0.01, now),
    /One position per coin/,
  );
  // Nothing is owed before the next 8-hour settlement; two missed settlements are both charged.
  assert.equal(book.fund("ETHUSD", 0.01, 100, now + 60_000), 0);
  const twoLater =
    Math.floor(now / 28_800_000) * 28_800_000 + 2 * 28_800_000 + 1000;
  assert.equal(
    +book.fund("ETHUSD", 0.01, 100, twoLater).toFixed(6),
    0.02,
    "0.01% of $100 notional, twice",
  );
  assert.equal(
    book.fund("ETHUSD", 0.01, 100, twoLater + 1000),
    0,
    "never charged twice",
  );
  const reopened = new TrendBook(path);
  assert.equal(
    reopened.position("ETHUSD")!.funding,
    book.position("ETHUSD")!.funding,
  );
  const t = reopened.close("ETHUSD", 110, "exit-channel", twoLater + 5000);
  const feeOut = (110 * 100 * 0.01 * TREND_RULES.feePct) / 100;
  assert.equal(t.gross, 10);
  assert.equal(+t.net.toFixed(6), +(10 - feeIn - feeOut - 0.02).toFixed(6));
  assert.equal(
    +reopened.s.balance.toFixed(6),
    +(1000 + t.net).toFixed(6),
    "the balance moves by exactly the net",
  );
  assert.equal(reopened.s.positions.length, 0);
  // A short receives positive funding and profits when price falls.
  const s = reopened.open(
    "ETHUSD",
    "short",
    100,
    104,
    2,
    0.01,
    twoLater + 6000,
  )!;
  const paid = reopened.fund("ETHUSD", 0.01, 100, twoLater + 28_800_000);
  assert.ok(paid < 0 && s.funding < 0);
  writeFileSync(path, "{}");
  assert.throws(() => new TrendBook(path), /unreadable/);
});

test("the desk enters on a breakout, exits on its stop, waits a day, and never acts on a stale quote", () => {
  const desk = new TrendDesk(new TrendBook(null, now));
  const q = (bid: number, at = now) => ({ at, bid, ask: bid + 0.1 });
  desk.markets.set("ETHUSD", {
    bars: flat(60),
    contractValue: 0.01,
    quote: q(100),
  });
  assert.deepEqual(desk.step("ETHUSD", now), [], "inside the range");
  assert.equal(desk.view(now).rows[0].blocked, null);
  desk.markets.get("ETHUSD")!.quote = q(101.1, now - 20_000);
  assert.deepEqual(
    desk.step("ETHUSD", now),
    [],
    "a breakout on a stale quote is ignored",
  );
  assert.equal(desk.view(now).rows[0].blocked, "No fresh quote");
  desk.markets.get("ETHUSD")!.quote = q(101.1);
  assert.deepEqual(desk.step("ETHUSD", now), ["opened"]);
  const p = desk.book.position("ETHUSD")!;
  assert.deepEqual(
    [p.side, +p.entryPrice.toFixed(4), +p.stop.toFixed(4), p.qty],
    ["long", 101.2, 97.2, 98],
  );
  assert.deepEqual(desk.step("ETHUSD", now + 5000), [], "already holding");
  const v = desk.view(now);
  assert.equal(
    +v.positions[0].unrealized!.toFixed(4),
    -0.098,
    "marked at the bid, a spread below the entry",
  );
  assert.equal(+v.equity!.toFixed(4), +(v.balance - 0.098).toFixed(4));
  // The 20-day low (99) is the nearer exit; the fill is the bid.
  desk.markets.get("ETHUSD")!.quote = q(98.5, now + 10_000);
  assert.deepEqual(desk.step("ETHUSD", now + 10_000), ["closed"]);
  assert.equal(desk.book.s.trades[0].reason, "exit-channel");
  // Price is now below the 55-day low, but the coin exited today.
  assert.deepEqual(desk.step("ETHUSD", now + 15_000), []);
  desk.markets.get("ETHUSD")!.quote = q(98.5, now + 15_000);
  assert.equal(
    desk.view(now + 15_000).rows[0].blocked,
    "Exited today; next entry from tomorrow (UTC)",
  );
  const view = desk.view(now + 15_000);
  assert.deepEqual([view.closed, view.wins, view.positions.length], [1, 0, 0]);
  assert.equal(+view.net.toFixed(6), +(view.balance - 1000).toFixed(6));
  // A coin without candles or contract details is reported, not traded.
  desk.markets.set("BTCUSD", { quote: q(100_000) });
  assert.deepEqual(desk.step("BTCUSD", now), []);
  assert.equal(desk.view(now).rows[1].blocked, "Daily candles incomplete");
});

test("history for the shared book: one row per closed trade, day totals in IST, funding counted with fees", () => {
  const book = new TrendBook(null, now);
  book.open("ETHUSD", "long", 100, 96, 2, 0.01, now);
  book.fund("ETHUSD", 0.01, 100, now + 2 * 28_800_000);
  const t = book.close(
    "ETHUSD",
    110,
    "exit-channel",
    now + 2 * 28_800_000 + 1000,
  );
  const h = trendHistory(book.s.trades, book.s.start, now + 3 * 28_800_000);
  assert.deepEqual(
    [h.version, h.desk, h.currency, h.since, h.trades.length],
    [1, "trend", "USD", now, 1],
  );
  const row = h.trades[0];
  assert.deepEqual(
    [row.desk, row.market, row.strategy, row.tf, row.side, row.reason],
    ["trend", "ETHUSD", TREND_STRATEGY, "1d", "long", "exit-channel"],
  );
  assert.equal(row.net, t.net);
  assert.equal(+row.fees!.toFixed(6), +(t.fees + t.funding).toFixed(6));
  // Planned risk was 4 points on 100 contracts of 0.01: $4.
  assert.equal(+row.r!.toFixed(4), +(t.net / 4).toFixed(4));
  assert.deepEqual(
    h.days.map((d) => [d.closed, d.wins]),
    [[1, 1]],
  );
  assert.equal(h.days[0].net, t.net);
  assert.equal(trendHistory([], now, now).trades.length, 0);
});
