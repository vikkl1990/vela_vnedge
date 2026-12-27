import type {
  Asset,
  Bar,
  Frame,
  Quote,
  Reading,
  Trigger,
  Side,
} from "../shared/meme.ts";
export const step = (tf: Frame) => parseInt(tf, 10) * 60000;
const clamp = (n: number) => Math.max(0, Math.min(100, n));
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
export function ema(values: number[], n: number) {
  const out: number[] = [];
  for (const v of values)
    out.push(out.length ? out.at(-1)! + ((v - out.at(-1)!) * 2) / (n + 1) : v);
  return out;
}
export function markets(products: any[]): Asset[] {
  return products.flatMap((x) => {
    if (
      x.contract_type !== "perpetual_futures" ||
      x.state !== "live" ||
      x.notional_type !== "vanilla" ||
      !Array.isArray(x.product_specs?.tags) ||
      !x.product_specs.tags.includes("meme") ||
      !/^[A-Z0-9]{1,24}USD$/.test(x.symbol) ||
      ["ETHUSD", "BTCUSD", "SOLUSD"].includes(x.symbol)
    )
      return [];
    const a = {
      symbol: String(x.symbol),
      id: Number(x.id),
      cv: Number(x.contract_value),
      tick: Number(x.tick_size),
      fee: Number(x.taker_commission_rate),
      maintenance: Number(x.maintenance_margin) / 100,
      maxLev: Math.floor(100 / Number(x.initial_margin)),
      active:
        x.trading_status === "operational" &&
        x.product_specs.only_reduce_only_orders_allowed === false,
    };
    return [a.id, a.tick, a.cv, a.maxLev, a.maintenance, a.fee].every(
      (v) => Number.isFinite(v) && v > 0,
    ) && a.fee < 0.01
      ? [a]
      : [];
  });
}
export function windowBars(raw: any[], tf: Frame, end: number): Bar[] {
  const dt = step(tf);
  const bars = raw
    .map((v) => ({
      time: Number(v.time) * 1000,
      open: +v.open,
      high: +v.high,
      low: +v.low,
      close: +v.close,
      volume: +v.volume,
    }))
    .filter((b) => b.time < end)
    .sort((a, b) => a.time - b.time)
    .slice(-96);
  if (
    end % dt ||
    bars.length < 50 ||
    bars.some(
      (b, i) =>
        b.time !== end - (bars.length - i) * dt ||
        !Object.values(b).every(Number.isFinite) ||
        b.low <= 0 ||
        b.high < Math.max(b.open, b.close) ||
        b.low > Math.min(b.open, b.close) ||
        b.volume < 0,
    )
  )
    throw Error("Closed candle gap");
  return bars;
}
export function analyze(asset: Asset, tf: Frame, b: Bar[], q: Quote): Reading {
  const x = b.at(-1)!,
    price = x.close,
    closes = b.map((v) => v.close),
    fast = ema(closes, 9),
    slow = ema(closes, 21),
    last = (xs: number[]) => xs.at(-1)!;
  if (
    ![q.bid, q.ask, q.bidQty, q.askQty, q.at, price].every(
      (v) => Number.isFinite(v) && v > 0,
    ) ||
    q.ask < q.bid ||
    !(q.turnover >= 0 && Number.isFinite(q.turnover))
  )
    throw Error("Quote unavailable");
  const ranges = b
    .slice(1)
    .map((v, i) => Math.max(v.high, b[i].close) - Math.min(v.low, b[i].close));
  const atr = Math.max(asset.tick, mean(ranges.slice(-14))),
    spread = ((q.ask - q.bid) / q.bid) * 10000;
  const body = closes.slice(-20),
    mid = mean(body),
    sd = Math.sqrt(mean(body.map((v) => (v - mid) ** 2)));
  const delta = closes
    .slice(-14)
    .map((v, i) => v - closes[closes.length - 15 + i]);
  const rsi =
    (100 * delta.reduce((n, v) => n + Math.max(0, v), 0)) /
    (delta.reduce((n, v) => n + Math.abs(v), 0) || 1);
  const relative =
    x.volume / (mean(b.slice(-21, -1).map((v) => v.volume)) || 1);
  const move = 100 * (price / closes.at(-6)! - 1);
  const imbalance = (q.bidQty - q.askQty) / (q.bidQty + q.askQty);
  const momentum = clamp(
    50 +
      (14 * (price - closes.at(-6)!)) / atr +
      (10 * (last(fast) - last(slow))) / atr,
  );
  const quoted = Math.min(q.bid * q.bidQty, q.ask * q.askQty) * asset.cv;
  const liquidity = clamp(
    13 * Math.log10(1 + q.turnover / 1000) +
      15 * Math.log10(1 + quoted / 10) +
      Math.min(relative, 3) * 6 -
      spread,
  );
  const risk = clamp(
    spread * 2 +
      (atr / price) * 1750 +
      Math.max(0, 50 - liquidity) +
      Math.abs(imbalance) * 10,
  );
  const score = clamp(
    0.55 * Math.abs(momentum - 50) * 2 + 0.45 * liquidity - 0.3 * risk,
  );
  const triggers: Trigger[] = [];
  function add(scanner: string, side: Side) {
    const edge =
      side === "long"
        ? Math.min(...b.slice(-5).map((z) => z.low)) - asset.tick
        : Math.max(...b.slice(-5).map((z) => z.high)) + asset.tick;
    if (edge > 0)
      triggers.push({
        scanner,
        side,
        stop: Math.round(edge / asset.tick) * asset.tick,
      });
  }
  const cross = last(fast) - last(slow),
    prior = fast.at(-2)! - slow.at(-2)!;
  if (x.volume > 0) {
    if (cross > 0 && prior <= 0) add("EMA 9/21", "long");
    if (cross < 0 && prior >= 0) add("EMA 9/21", "short");
    const high = Math.max(...b.slice(-13, -1).map((v) => v.high)),
      low = Math.min(...b.slice(-13, -1).map((v) => v.low));
    if (price > high && momentum > 65) add("Momentum", "long");
    if (price < low && momentum < 35) add("Momentum", "short");
    if (relative >= 1.5 && imbalance > 0.2 && price > x.open && cross > 0)
      add("Liquidity", "long");
    if (relative >= 1.5 && imbalance < -0.2 && price < x.open && cross < 0)
      add("Liquidity", "short");
    if (x.low < low && price > low && price > x.open && x.low < mid - 2 * sd)
      add("Band reclaim", "long");
    if (
      x.high > high &&
      price < high &&
      price < x.open &&
      x.high > mid + 2 * sd
    )
      add("Band reclaim", "short");
  }
  return {
    symbol: asset.symbol,
    tf,
    at: x.time + step(tf),
    price,
    move,
    score,
    momentum,
    liquidity,
    risk,
    relative,
    spread,
    imbalance,
    atr,
    rsi: delta.every((v) => v === 0) ? 50 : rsi,
    macd: last(ema(closes, 12)) - last(ema(closes, 26)),
    upper: mid + 2 * sd,
    lower: mid - 2 * sd,
    ema9: last(fast),
    ema21: last(slow),
    volume: q.turnover,
    activePrior12: b.slice(-13, -1).filter((bar) => bar.volume > 0).length,
    spark: closes.slice(-24),
    triggers,
  };
}
