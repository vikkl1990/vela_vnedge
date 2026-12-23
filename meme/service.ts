import {
  renameSync,
  writeFileSync,
  chmodSync,
  rmSync,
  mkdirSync,
} from "node:fs";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import {
  frames,
  type Desk,
  type Quote,
  type Reading,
  type Asset,
  type Frame,
} from "../shared/meme.ts";
import { PaperBook, latency } from "./book.ts";
import { analyze, windowBars, step, markets } from "./scanners.ts";

const data = process.env.MEME_DIR,
  dir = process.env.MEME_VIEW;
if (
  !data ||
  !dir ||
  !data.startsWith("/") ||
  !dir.startsWith("/") ||
  data === dir
)
  throw Error("Dedicated state and runtime directories required");
mkdirSync(data, { recursive: true, mode: 0o700 });
mkdirSync(dir, { recursive: true, mode: 0o750 });
const book = new PaperBook(join(data, "meme.db"));
const assets = new Map<string, Asset>(),
  quotes = new Map<string, Quote>(),
  rows = new Map<string, Reading>();
const completed = new Map<string, number>();
let productsAt = 0,
  blockedUntil = 0;
const retries = new Map<string, number>();
const errors = new Map<string, number>();
function fault(where: string) {
  errors.set(where, Date.now());
}
async function get(path: string) {
  if (Date.now() < blockedUntil) throw Error("Backoff");
  const resp = await fetch("https://api.india.delta.exchange/v2/" + path, {
    signal: AbortSignal.timeout(4000),
    headers: { "User-Agent": "VN-Meme-Paper/1" },
  });
  if (resp.status === 429)
    blockedUntil =
      Date.now() +
      Math.max(3000, Number(resp.headers.get("X-RATE-LIMIT-RESET")) || 5000);
  if (!resp.ok) throw Error("Public data unavailable");
  const body: any = await resp.json();
  if (!body?.success || !body.result) throw Error("Missing result");
  return body.result;
}
async function discover() {
  const list = markets(
    await get(
      "products?contract_types=perpetual_futures&states=live&page_size=500",
    ),
  );
  if (!list.length) throw Error("No eligible products");
  assets.clear();
  for (const a of list) assets.set(a.symbol, a);
  for (const [k, v] of rows) if (!assets.has(v.symbol)) rows.delete(k);
  productsAt = Date.now();
}
async function tickers() {
  const result = await get("tickers?contract_types=perpetual_futures");
  for (const t of result) {
    if (
      !assets.has(t.symbol) &&
      !book.s.positions.some((x) => x.symbol === t.symbol)
    )
      continue;
    const b = t.quotes;
    if (!b) continue;
    const q = {
      at: Math.floor(t.timestamp / 1000),
      bid: +b.best_bid,
      ask: +b.best_ask,
      bidQty: +b.bid_size,
      askQty: +b.ask_size,
      turnover: +t.turnover_usd,
      change: +t.ltp_change_24h,
    };
    if (
      Object.values(q).every(Number.isFinite) &&
      q.bid > 0 &&
      q.ask > q.bid &&
      q.at >= Date.now() - 15000 &&
      q.at <= Date.now() + 1000
    )
      quotes.set(t.symbol, q);
  }
}
function publish(name: string, obj: unknown) {
  const path = join(dir!, name + ".json");
  writeFileSync(path + ".tmp", JSON.stringify(obj), { mode: 0o640 });
  renameSync(path + ".tmp", path);
}
function snapshot() {
  const at = Date.now();
  const view: Desk = {
    version: 1,
    desk: "meme",
    mode: "paper",
    at,
    productsAt,
    symbols: [...assets.keys()].sort(),
    rows: [...rows.values()],
    quotes: Object.fromEntries(quotes),
    errors: [...errors]
      .filter(([, time]) => at - time < 30000)
      .map(([m]) => m)
      .slice(-8),
    ...book.snapshot(),
  };
  publish("view", view);
}
async function scan(a: Asset, tf: Frame, end: number) {
  const now = Date.now(),
    dt = step(tf),
    key = a.symbol + "-" + tf;
  const raw = await get(
    "history/candles?resolution=" +
      tf +
      "&symbol=" +
      a.symbol +
      "&start=" +
      (end - 100 * dt) / 1000 +
      "&end=" +
      end / 1000,
  );
  const bars = windowBars(raw, tf, end),
    q = quotes.get(a.symbol);
  if (
    !q ||
    Date.now() - q.at > 15000 ||
    Date.now() >= end + dt ||
    assets.get(a.symbol)?.id !== a.id
  )
    throw Error("Stale input");
  const r = analyze(a, tf, bars, q);
  if (
    !Object.values(r).every((v) => typeof v !== "number" || Number.isFinite(v))
  )
    throw Error("Invalid reading");
  publish(key, { at: Date.now(), symbol: a.symbol, tf, bars });
  rows.set(key, r);
  completed.set(key, end);
  if (now >= end && Date.now() - productsAt < 600000) {
    for (const t of r.triggers) book.signal(a, r, t, Date.now());
  }
}
async function cycles() {
  while (true) {
    const now = Date.now();
    const work = frames.flatMap((tf) => {
      const end = Math.floor((now - 1800) / step(tf)) * step(tf);
      return [...assets.values()]
        .filter(
          (a) =>
            completed.get(a.symbol + "-" + tf) !== end &&
            now >= (retries.get(a.symbol + "-" + tf) ?? 0) &&
            now - (quotes.get(a.symbol)?.at ?? 0) < 15000,
        )
        .map((a) => ({ tf, a, end }));
    });
    const queue = work.sort((a, b) => b.end - a.end);
    async function worker() {
      while (queue.length) {
        const { tf, a, end } = queue.shift()!;
        try {
          await scan(a, tf, end);
          retries.delete(a.symbol + "-" + tf);
          errors.delete(a.symbol + " " + tf + " data retry");
        } catch {
          const key = a.symbol + "-" + tf;
          retries.set(key, Date.now() + (retries.has(key) ? 30000 : 4800));
          fault(a.symbol + " " + tf + " data retry");
        }
        await delay(175);
      }
    }
    await Promise.all([worker(), worker(), worker()]);
    await delay(1250);
  }
}
async function observe() {
  const next = new Map<string, number>();
  while (true) {
    const now = Date.now();
    book.expire(now);
    const symbols = [
      ...book.s.positions.map((p) => p.symbol),
      ...book.s.pending
        .filter((t) => now >= t.seen + latency)
        .map((t) => t.a.symbol),
    ];
    const tasks = symbols
      .filter((s) => now >= (next.get(s) ?? 0))
      .sort((a, b) => (next.get(a) ?? 0) - (next.get(b) ?? 0))
      .slice(0, 3);
    await Promise.all(
      tasks.map(async (symbol) => {
        const requested = Date.now();
        next.set(symbol, requested + 1500);
        try {
          const x = await get("l2orderbook/" + symbol + "?depth=50");
          if (x.symbol !== symbol) throw Error("Cross-market depth");
          const levels = (side: any[]) =>
            side.map((l) => ({ price: Number(l.price), size: Number(l.size) }));
          const received = Date.now();
          book.depth(
            {
              symbol,
              requested,
              received,
              exchange: Math.floor(x.last_updated_at / 1000),
              bids: levels(x.buy),
              asks: levels(x.sell),
            },
            received,
            received - productsAt < 600000 ? assets.get(symbol) : undefined,
          );
        } catch {
          fault(symbol + " depth retry");
        }
      }),
    );
    await delay(180);
  }
}

const socket = join(dir, "controls.sock");
rmSync(socket, { force: true });
const control = createServer((req, res) => {
  const route = req.url ?? "";
  const m = /^\/(pause|resume|close)$/.exec(route);
  if (!m || req.method !== "POST") {
    res.writeHead(404);
    res.end();
    return;
  }
  try {
    book.control(m[1], String(req.headers["x-position"] ?? ""), Date.now());
    snapshot();
    res.end("ok");
  } catch {
    res.writeHead(409);
    res.end();
  }
});
control.listen(socket, () => chmodSync(socket, 0o660));
async function loop(ms: number, label: string, task: () => Promise<void>) {
  while (true) {
    try {
      await task();
      await delay(ms);
    } catch {
      fault(label);
      await delay(Math.min(ms, 10000));
    }
  }
}
snapshot();
setInterval(snapshot, 1500);
void loop(300000, "Products unavailable", discover);
void loop(4000, "Quotes unavailable", tickers);
void observe();
void cycles();
