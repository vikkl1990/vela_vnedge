import { DatabaseSync } from "node:sqlite";
import type {
  Asset,
  Position,
  Reading,
  Decision,
  Receipt,
  Trigger,
  Totals,
} from "../shared/meme.ts";
import {
  istDate,
  type BookDay,
  type BookTrade,
  type DeskHistory,
} from "../shared/platformBook.ts";
import { step } from "./scanners.ts";

export type Level = { price: number; size: number };
export type Depth = {
  symbol: string;
  requested: number;
  received: number;
  exchange: number;
  bids: Level[];
  asks: Level[];
};
export const latency = 750;
type Ticket = { a: Asset; r: Reading; t: Trigger; id: string; seen: number };
type State = {
  cash: number;
  start: number;
  paused: boolean;
  positions: Position[];
  closed: number;
  net: number;
  wins: number;
  fees: number;
  pending: Ticket[];
  used: Record<string, number>;
};
// A buy exits on the bid and a sell exits on the ask. Resolve equality
// within a tiny fraction of one tick for tick-rounded decimal stops.
function atStop(long: boolean, mark: number, stop: number, tick: number) {
  return (long ? mark - stop : stop - mark) <= tick * 1e-8;
}
export function executable(
  d: Depth,
  symbol: string,
  ready: number,
  now: number,
) {
  if (
    d.symbol !== symbol ||
    ![d.requested, d.received, d.exchange, now, ready].every(
      Number.isSafeInteger,
    ) ||
    d.requested < ready ||
    d.received < d.requested ||
    d.received > now ||
    d.exchange < ready ||
    d.exchange > d.received + 250 ||
    now - d.exchange > 2000 ||
    now - d.received > 2000
  )
    return false;
  return (
    [d.bids, d.asks].every(
      (side, j) =>
        side.length > 0 &&
        side.every(
          (l, i) =>
            Number.isFinite(l.price) &&
            l.price > 0 &&
            Number.isSafeInteger(l.size) &&
            l.size > 0 &&
            (!i ||
              (j === 0
                ? l.price < side[i - 1].price
                : l.price > side[i - 1].price)),
        ),
    ) && d.bids[0].price < d.asks[0].price
  );
}
export function sweep(levels: Level[], qty: number) {
  if (!Number.isSafeInteger(qty) || qty < 1) return null;
  let left = qty,
    cost = 0,
    n = 0;
  for (const level of levels) {
    const take = Math.min(left, level.size);
    cost += take * level.price;
    left -= take;
    n++;
    if (!left) return { price: cost / qty, levels: n };
  }
  return null;
}
export function costs(a: Asset, qty: number, price: number) {
  return price * qty * a.cv * a.fee * 1.18;
}
// Measured on the same fresh L2 book used to admit this exact quantity.
// Budget both fees even if a quick exit would later qualify for a waiver.
export function entryReview(
  reading: Pick<Reading, "atr" | "activePrior12">,
  asset: Asset,
  qty: number,
  entry: number,
  unwind: number,
) {
  const active = reading.activePrior12;
  const units = qty * asset.cv;
  const cost =
    Math.abs(entry - unwind) * units +
    costs(asset, qty, entry) +
    costs(asset, qty, unwind);
  const budget = reading.atr * units;
  const reason =
    !Number.isInteger(active) ||
    active == null ||
    active < 0 ||
    active > 12 ||
    !Number.isFinite(budget) ||
    budget <= 0 ||
    !Number.isFinite(cost)
      ? "Missing entry evidence"
      : active < 6
        ? "Thin recent volume"
        : cost > budget + 1e-10
          ? "Trading cost above ATR"
          : null;
  return { active: active ?? null, budget, cost, reason };
}

export class PaperBook {
  db: DatabaseSync;
  s: State;
  private boot: number;
  private cursor = 0;
  private totals = new Map<string, Totals>();
  // Only committed receipts contribute to the breakdown. Resume from the
  // append-only ledger on startup, then read just newly committed rows.
  private attribution() {
    for (const row of this.db
      .prepare("select rowid,data from receipts where rowid>? order by rowid")
      .iterate(this.cursor)) {
      const r: Receipt = JSON.parse(String(row.data));
      const { tf, scanner, side } = r;
      const key = [tf, scanner, side].join("/");
      const x = this.totals.get(key) ?? {
        tf,
        scanner,
        side,
        entries: 0,
        closed: 0,
        wins: 0,
        fees: 0,
        waived: 0,
        net: 0,
      };
      x.fees += r.fee;
      if (r.net === null) x.entries++;
      else {
        x.net += r.net;
        x.closed++;
        if (r.waived) x.waived++;
        if (r.net > 0) x.wins++;
      }
      this.totals.set(key, x);
      this.cursor = Number(row.rowid);
    }
    return [...this.totals.values()].map((row) => ({ ...row }));
  }
  private read = 0;
  private days = new Map<string, BookDay>();
  private trades: BookTrade[] = [];
  /** Closed trades and IST-day totals for the shared book. Reads only receipts committed since the last call. */
  history(now: number, keep = 31 * 86400000): DeskHistory {
    for (const row of this.db
      .prepare(
        "select rowid,data,depth from receipts where rowid>? order by rowid",
      )
      .iterate(this.read)) {
      this.read = Number(row.rowid);
      const r: Receipt = JSON.parse(String(row.data));
      if (r.net === null) continue;
      const p: Position | undefined = JSON.parse(String(row.depth)).position;
      const fees = r.fee + (p?.fee ?? 0);
      const risk = p ? Math.abs(p.entry - p.stop) * p.asset.cv * p.qty : 0;
      const date = istDate(r.time);
      const day = this.days.get(date) ?? {
        date,
        closed: 0,
        wins: 0,
        net: 0,
        fees: 0,
      };
      day.closed++;
      if (r.net > 0) day.wins++;
      day.net += r.net;
      day.fees += fees;
      this.days.set(date, day);
      this.trades.push({
        desk: "meme",
        id: r.id,
        market: r.symbol,
        strategy: r.scanner,
        tf: r.tf,
        side: r.side,
        entryAt: p?.time ?? r.time,
        exitAt: r.time,
        entryPrice: p?.entry ?? null,
        exitPrice: r.price,
        fees,
        net: r.net,
        r: risk > 0 ? r.net / risk : null,
        reason: r.reason,
      });
    }
    const since = now - keep;
    this.trades = this.trades.filter((t) => t.exitAt >= since).slice(-4000);
    return {
      version: 1,
      desk: "meme",
      at: now,
      currency: "USD",
      since: this.trades.length === 4000 ? this.trades[0].exitAt : since,
      days: [...this.days.values()].map((d) => ({ ...d })),
      trades: this.trades,
    };
  }
  private readonly entryPolicy: "observe" | "enforce";
  constructor(
    path: string,
    now = Date.now(),
    entryPolicy: "observe" | "enforce" = "observe",
  ) {
    this.entryPolicy = entryPolicy;
    this.boot = now;
    this.db = new DatabaseSync(path);
    this.db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=2000;
 CREATE TABLE IF NOT EXISTS account(id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS signals(id TEXT PRIMARY KEY, at INTEGER, status TEXT, data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY, at INTEGER, data TEXT NOT NULL, depth TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS seen_signal ON signals(at);
 CREATE INDEX IF NOT EXISTS receipt_time ON receipts(at)`);
    const row = this.db.prepare("SELECT state FROM account WHERE id=1").get();
    if (!row && this.db.prepare("select 1 from receipts limit 1").get())
      throw Error("Account missing");
    this.s = row
      ? JSON.parse(String(row.state))
      : {
          cash: 1000,
          start: now,
          paused: false,
          positions: [],
          pending: [],
          closed: 0,
          net: 0,
          wins: 0,
          fees: 0,
          used: {},
        };
    if (!Number.isFinite(this.s.cash) || !Array.isArray(this.s.positions))
      throw Error("Invalid Meme account");
    this.write(() => {});
  }
  private write(f: () => void) {
    const before = structuredClone(this.s);
    this.db.exec("begin immediate");
    try {
      f();
      this.db
        .prepare("INSERT OR REPLACE INTO account VALUES(1,?)")
        .run(JSON.stringify(this.s));
      this.db.exec("commit");
    } catch (e) {
      this.s = before;
      this.db.exec("rollback");
      throw e;
    }
  }
  free() {
    return this.s.cash - this.s.positions.reduce((sum, p) => sum + p.margin, 0);
  }
  private status(id: string, status: string) {
    this.db.prepare("update signals set status=? where id=?").run(status, id);
  }
  control(action: string, id: string, now: number) {
    this.write(() => {
      if (action === "pause") {
        this.s.paused = true;
        for (const p of this.s.pending) this.status(p.id, "Paused");
        this.s.pending = [];
      } else if (action === "resume") this.s.paused = false;
      else if (action === "close") {
        const p = this.s.positions.find((x) => x.id === id);
        if (!p) throw Error("Unknown position");
        p.intent ??= { reason: "Manual", time: now };
      } else throw Error("Unsupported command");
    });
  }
  signal(a: Asset, r: Reading, t: Trigger, now: number) {
    const id = [a.id, r.tf, r.at, t.scanner, t.side].join("/");
    if (this.db.prepare("SELECT 1 FROM signals WHERE id=?").get(id)) return;
    const decision: Decision = {
      id,
      at: now,
      symbol: a.symbol,
      scanner: t.scanner,
      tf: r.tf,
      side: t.side,
      score: r.score,
      status: "Waiting for depth",
    };
    this.write(() => {
      const occupied =
        this.s.positions.some((p) => p.symbol === a.symbol) ||
        this.s.pending.some((p) => p.a.symbol === a.symbol);
      const why = this.s.paused
        ? "Paused"
        : !a.active || a.maxLev < 5
          ? "Contract restricted"
          : now < r.at ||
              r.at < Math.max(this.s.start, this.boot) ||
              now - r.at > 30000
            ? "Outside live window"
            : occupied
              ? "Symbol in use"
              : r.spread > 35
                ? "Spread above 35 bp"
                : r.risk >= 85
                  ? "Risk above limit"
                  : this.free() < 50
                    ? "Margin unavailable"
                    : "";
      if (!why) this.s.pending.push({ a, r, t, id, seen: now });
      this.db
        .prepare("insert into signals values(?,?,?,?)")
        .run(
          id,
          now,
          why || decision.status,
          JSON.stringify({ ...decision, reading: r, trigger: t }),
        );
    });
  }
  expire(now: number) {
    if (!this.s.pending.some((p) => now > p.seen + 8000)) return;
    this.write(() => {
      this.s.pending = this.s.pending.filter((p) => {
        if (now <= p.seen + 8000) return true;
        this.status(p.id, "Fresh depth unavailable");
        return false;
      });
    });
  }
  private record(
    p: Position,
    d: Depth,
    now: number,
    reason: string,
    ready: number,
    result: { price: number; levels: number },
    fee: number,
    waived: boolean,
    net: number | null,
  ) {
    const order = p.id + "/" + (net === null ? "entry" : "exit");
    const receipt: Receipt = {
      id: p.id,
      order,
      symbol: p.symbol,
      tf: p.tf,
      side: p.side,
      scanner: p.scanner,
      time: now,
      reason,
      qty: p.qty,
      margin: p.margin,
      leverage: p.leverage,
      price: result.price,
      levels: result.levels,
      fee,
      waived,
      net,
      ready,
      exchange: d.exchange,
    };
    this.db
      .prepare("INSERT INTO receipts VALUES(?,?,?,?)")
      .run(
        order,
        now,
        JSON.stringify(receipt),
        JSON.stringify({ depth: d, position: p }),
      );
    this.s.used[p.symbol] = d.exchange;
    this.s.fees += fee;
  }
  depth(d: Depth, now: number, current?: Asset) {
    if (
      !executable(d, d.symbol, 0, now) ||
      d.exchange <= (this.s.used[d.symbol] ?? 0)
    )
      return;
    const p = this.s.positions.find((x) => x.symbol === d.symbol);
    if (p) {
      const long = p.side === "long",
        mark = long ? d.bids[0].price : d.asks[0].price;
      if (!p.intent) {
        const reason = atStop(long, mark, p.stop, p.asset.tick)
          ? "Stop"
          : (long ? mark >= p.target : mark <= p.target)
            ? "Target"
            : now - p.time >= step(p.tf) * 12
              ? "Time exit"
              : "";
        if (reason)
          this.write(() => {
            p.intent = { time: now, reason };
          });
        return;
      }
      const ready = p.intent.time + latency;
      if (!executable(d, p.symbol, ready, now)) return;
      const result = sweep(long ? d.bids : d.asks, p.qty);
      if (!result) return;
      const waived = now >= p.time && now - p.time <= 900000;
      const fee = waived ? 0 : costs(p.asset, p.qty, result.price);
      const gross =
          (long ? 1 : -1) * (result.price - p.entry) * p.asset.cv * p.qty,
        net = gross - p.fee - fee;
      this.write(() => {
        this.s.cash += gross - fee;
        this.s.net += net;
        this.s.closed++;
        if (net > 0) this.s.wins++;
        this.record(
          p,
          d,
          now,
          p.intent!.reason,
          ready,
          result,
          fee,
          waived,
          net,
        );
        this.s.positions = this.s.positions.filter((x) => x.id !== p.id);
      });
      return;
    }
    const ticket = this.s.pending.find((x) => x.a.symbol === d.symbol);
    if (!ticket || !executable(d, ticket.a.symbol, ticket.seen + latency, now))
      return;
    const { r, a, t, seen, id } = ticket;
    this.write(() => {
      this.s.pending = this.s.pending.filter((x) => x.id !== id);
      const reject = (why: string) => this.status(id, why);
      if (
        this.s.paused ||
        !current?.active ||
        current.id !== a.id ||
        current.cv !== a.cv ||
        current.maxLev < 5 ||
        current.tick !== a.tick ||
        current.fee !== a.fee ||
        now - seen > 8000
      )
        return reject("Expired or restricted");
      const long = t.side === "long",
        levels = long ? d.asks : d.bids;
      const leverage = 5,
        qty = Math.ceil((50 * leverage) / (levels[0].price * a.cv) - 1e-10);
      const result = sweep(levels, qty);
      if (!result) return reject("Insufficient depth");
      const { price } = result,
        margin = (price * a.cv * qty) / leverage,
        fee = costs(a, qty, price);
      if (margin < 50 - 1e-8 || margin > 100 || margin + fee > this.free())
        return reject("Margin bounds");
      if (
        (d.asks[0].price / d.bids[0].price - 1) * 10000 > 35 ||
        Math.abs(price / r.price - 1) > 0.015
      )
        return reject("Spread or price drift");
      const dist = (long ? 1 : -1) * (price - t.stop),
        risk = dist * a.cv * qty + fee + costs(a, qty, t.stop);
      if (!(
        t.stop > 0 &&
        dist > 0 &&
        dist / price + current.maintenance < 1 / leverage &&
        risk <= Math.min(this.s.cash, 1000) * 0.01
      ))
        return reject("Invalid stop or 1% risk cap");
      const exitQuote = long ? d.bids[0].price : d.asks[0].price;
      if (atStop(long, exitQuote, t.stop, a.tick))
        return reject("Stop already reached at entry");
      // Check the same quantity we are about to buy or sell. A single
      // contract inside the stop does not make the whole ticket executable.
      const unwind = sweep(long ? d.bids : d.asks, qty);
      if (!unwind || atStop(long, unwind.price, t.stop, a.tick)) {
        const why = unwind
          ? "Full exit price already at stop"
          : "Insufficient full exit depth";
        // Keep the decision and the exact book together. Never create a
        // receipt, reserve margin or charge a fee for a rejected ticket.
        this.db
          .prepare(
            "UPDATE signals SET data=json_set(data,'$.exitCheck',json(?)),status=? WHERE id=?",
          )
          .run(
            JSON.stringify({
              asset: a,
              depth: d,
              checkedAt: now,
              qty,
              entry: price,
              unwind,
            }),
            why,
            id,
          );
        return;
      }
      const existing = this.s.positions.reduce(
        (sum, x) =>
          sum +
          Math.abs(x.entry - x.stop) * x.qty * x.asset.cv +
          x.fee +
          costs(x.asset, x.qty, x.stop),
        0,
      );
      if (
        existing + risk > Math.min(this.s.cash, 1000) * 0.05 ||
        this.s.positions.length >= 10 ||
        this.s.cash < 700
      )
        return reject("Portfolio cap");
      const target =
        Math.round((price + (long ? 2 : -2) * dist) / a.tick) * a.tick;
      if (!(target > 0 && (long ? target > price : target < price)))
        return reject("Invalid target");
      // Only compare otherwise admissible tickets. Keep the decision in the
      // same transaction as its status, without exposing private L2 data.
      const review = entryReview(r, a, qty, price, unwind.price);
      this.db
        .prepare(
          "UPDATE signals SET data=json_set(data,'$.entryReview',json(?)) WHERE id=?",
        )
        .run(
          JSON.stringify({
            policy: this.entryPolicy,
            ...review,
            qty,
            entry: price,
            unwind: unwind.price,
          }),
          id,
        );
      if (this.entryPolicy === "enforce" && review.reason)
        return reject(review.reason);
      const opened: Position = {
        id,
        symbol: d.symbol,
        tf: r.tf,
        side: t.side,
        scanner: t.scanner,
        qty,
        entry: price,
        time: now,
        fee,
        asset: a,
        leverage,
        margin,
        stop: t.stop,
        target,
      };
      this.s.cash -= fee;
      this.s.positions.push(opened);
      this.record(
        opened,
        d,
        now,
        "Entry",
        seen + latency,
        result,
        fee,
        false,
        null,
      );
      this.status(id, "Filled");
    });
  }
  snapshot() {
    const { cash, start, paused, positions, closed, net, wins, fees } = this.s;
    const fills = this.db
      .prepare(
        "select data from receipts order by at desc,rowid desc limit 100",
      )
      .all()
      .map((x) => JSON.parse(String(x.data)) as Receipt);
    const signals = this.db
      .prepare(
        "select data,status from signals order by at desc,rowid desc limit 160",
      )
      .all()
      .map((x) => {
        const { id, at, symbol, tf, side, scanner, score } = JSON.parse(
          String(x.data),
        );
        return {
          id,
          at,
          symbol,
          tf,
          side,
          scanner,
          score,
          status: String(x.status),
        } as Decision;
      });
    return {
      cash,
      start,
      paused,
      positions,
      closed,
      net,
      wins,
      fees,
      totals: this.attribution(),
      available: this.free(),
      pending: this.s.pending.length,
      fills,
      signals,
    };
  }
}
