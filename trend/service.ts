// Trend Paper: the daily breakout desk as its own service. It reads public Delta India market
// data over HTTP GET, keeps its own ledger, and publishes a read-only view. It has no exchange
// key, places no real order, and shares nothing with the ETH desk.
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { TREND_SYMBOLS } from "../shared/trend.ts";
import { TrendBook } from "./book.ts";
import { TrendDesk } from "./desk.ts";
import { trendHistory } from "./history.ts";

const data = process.env.TREND_DIR,
  dir = process.env.TREND_VIEW;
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
const desk = new TrendDesk(new TrendBook(join(data, "state.json")));
const symbols: readonly string[] = TREND_SYMBOLS;
const errors = new Map<string, number>();
const fault = (where: string) => errors.set(where, Date.now());
const market = (symbol: string) => {
  let m = desk.markets.get(symbol);
  if (!m) desk.markets.set(symbol, (m = {}));
  return m;
};
let blockedUntil = 0;
async function get(path: string) {
  if (Date.now() < blockedUntil) throw Error("Backoff");
  const resp = await fetch("https://api.india.delta.exchange/v2/" + path, {
    signal: AbortSignal.timeout(6000),
    headers: { "User-Agent": "VN-Trend-Paper/1" },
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
async function products() {
  const list = await get(
    "products?contract_types=perpetual_futures&states=live&page_size=500",
  );
  for (const p of list) {
    const value = Number(p.contract_value);
    if (symbols.includes(p.symbol) && Number.isFinite(value) && value > 0)
      market(p.symbol).contractValue = value;
  }
}
async function tickers() {
  const now = Date.now();
  for (const t of await get("tickers?contract_types=perpetual_futures")) {
    if (!symbols.includes(t.symbol) || !t.quotes) continue;
    const m = market(t.symbol);
    const q = {
      at: Math.floor(t.timestamp / 1000),
      bid: +t.quotes.best_bid,
      ask: +t.quotes.best_ask,
    };
    if (Object.values(q).every(Number.isFinite) && q.at <= now + 1000)
      m.quote = q;
    const rate = Number(t.funding_rate),
      mark = Number(t.mark_price);
    if (Number.isFinite(rate) && mark > 0) {
      m.ratePct = rate;
      m.mark = mark;
    }
  }
  for (const symbol of symbols) {
    try {
      const done = desk.step(symbol, Date.now());
      if (done.includes("opened") || done.includes("closed")) {
        const p = desk.book.position(symbol);
        console.log(
          new Date().toISOString(),
          symbol,
          done.join("+"),
          p ? `${p.side} ${p.qty} @ ${p.entryPrice}` : "flat",
        );
      }
    } catch {
      fault(symbol + " ledger step failed");
    }
  }
}
async function candles() {
  const end = Math.floor(Date.now() / 1000),
    start = end - 90 * 86_400;
  for (const symbol of symbols) {
    try {
      const rows = await get(
        `history/candles?resolution=1d&symbol=${symbol}&start=${start}&end=${end}`,
      );
      market(symbol).bars = rows.map((r: any) => ({
        time: Number(r.time),
        open: Number(r.open),
        high: Number(r.high),
        low: Number(r.low),
        close: Number(r.close),
      }));
    } catch {
      fault(symbol + " daily candles retry");
    }
    await delay(300);
  }
}
function write(name: string, value: unknown) {
  const path = join(dir!, name + ".json");
  writeFileSync(path + ".tmp", JSON.stringify(value), { mode: 0o640 });
  renameSync(path + ".tmp", path);
}
function publish() {
  const at = Date.now();
  const view = desk.view(
    at,
    [...errors]
      .filter(([, time]) => at - time < 120_000)
      .map(([m]) => m)
      .slice(-8),
  );
  write("view", view);
  // Closed trades and day totals for the shared book.
  write("history", trendHistory(desk.book.s.trades, desk.book.s.start, at));
}
async function loop(ms: number, label: string, task: () => Promise<void>) {
  while (true) {
    try {
      await task();
      await delay(ms);
    } catch {
      fault(label);
      await delay(Math.min(ms, 15_000));
    }
  }
}
publish();
setInterval(publish, 5000);
void loop(1_800_000, "Products unavailable", products);
// Daily levels change once a day; a ten-minute refresh picks up the new day soon after 00:00 UTC.
void loop(600_000, "Daily candles unavailable", candles);
void loop(5000, "Quotes unavailable", tickers);
