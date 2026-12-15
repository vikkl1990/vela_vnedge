// Display-only Binance data. No dependencies on the order or scanner clients.
export const markets = ['eth', 'spot', 'btc'] as const
export type Market = (typeof markets)[number]
export const label = { eth: 'ETH futures', spot: 'ETH spot', btc: 'BTC futures' }
export const symbol = (m: Market) => (m === 'btc' ? 'BTCUSDT' : 'ETHUSDT')
export const frames = ['1m', '3m', '5m', '15m', '30m', '1h', '4h', '1d'] as const
export type Frame = (typeof frames)[number]
export type Bar = {
  time: number
  open: number
  high: number
  low: number
  close: number
  volume: number
  count: number
}
export type Level = { price: number; value: number; side: 'ask' | 'bid'; distance: number }
export type Book = { at: number; bids: Level[]; asks: Level[]; mid: number }
export type Print = { at: number; buy: boolean; value: number; count: number }
export const windows = [300, 120, 60, 45, 30, 15, 5]
export const sec = (tf: Frame) => parseInt(tf) * (tf.endsWith('m') ? 60 : tf.endsWith('h') ? 3600 : 86400)
const positive = (n: number) => Number.isFinite(n) && n > 0
export function bar(v: unknown): Bar | null {
  if (!Array.isArray(v)) return null
  const [time, open, high, low, close, , , volume, count] = v.map(Number)
  if (
    ![time, open, high, low, close].every(positive) ||
    high < Math.max(open, close) ||
    low > Math.min(open, close) ||
    !(volume >= 0 && Number.isFinite(volume) && count >= 0 && Number.isSafeInteger(count))
  )
    return null
  return { time, open, high, low, close, volume, count }
}
export function merge(bars: Bar[], next: Bar, tf: Frame) {
  const prev = bars.at(-1)
  if (!prev) return [next]
  if (next.time < prev.time || (prev.time === next.time && next.count < prev.count)) return bars
  if (prev.time === next.time) return [...bars.slice(0, -1), next]
  if (next.time - prev.time !== sec(tf) * 1000) return [next]
  return [...bars.slice(-239), next]
}
export function orderBook(b: unknown, a: unknown, at: number): Book | null {
  function parse(raw: unknown, side: Level['side']) {
    if (!Array.isArray(raw)) return []
    return raw
      .flatMap((row) => {
        if (!Array.isArray(row)) return []
        const price = Number(row[0]),
          value = price * Number(row[1])
        return positive(price) && positive(value) ? [{ price, value, side, distance: 0 }] : []
      })
      .sort((x, y) => (side === 'bid' ? y.price - x.price : x.price - y.price))
  }
  const asks = parse(a, 'ask'),
    bids = parse(b, 'bid')
  if (!bids.length || !asks.length || bids[0].price >= asks[0].price || !positive(at)) return null
  const mid = (bids[0].price + asks[0].price) / 2
  for (const x of [...bids, ...asks]) x.distance = (100 * Math.abs(x.price - mid)) / mid
  return { bids, asks, at, mid }
}
export function totals(tape: Print[], now: number) {
  return windows.map((seconds) => {
    let buy = 0,
      sell = 0,
      buys = 0,
      sells = 0
    for (const p of tape)
      if (p.at > now - seconds * 1000 && p.at <= now) {
        if (p.buy) {
          buy += p.value
          buys += p.count
        } else {
          sell += p.value
          sells += p.count
        }
      }
    return { seconds, buy, sell, buys, sells }
  })
}
export function bands(rows: Bar[], i: number) {
  if (i < 19) return null
  const tail = rows.slice(i - 19, i + 1)
  const mean = tail.reduce((a, b) => a + b.close, 0) / 20
  const width = 2 * Math.sqrt(tail.reduce((a, b) => a + (b.close - mean) ** 2, 0) / 20)
  return [mean + width, mean, mean - width]
}
function natr(b: Bar[], n: number) {
  if (b.length < n + 1) return null
  const a = b.slice(-n - 1)
  return (
    (a
      .slice(1)
      .reduce(
        (sum, c, i) =>
          sum + Math.max(c.high - c.low, Math.abs(c.high - a[i].close), Math.abs(c.low - a[i].close)),
        0,
      ) /
      n /
      a[n].close) *
    100
  )
}
function correlation(a: Bar[], b: Bar[]) {
  const x = a.slice(-21),
    y = b.slice(-21)
  if (x.length !== 21 || y.length !== 21 || x.some((v, i) => y[i].time !== v.time)) return null
  const norm = (r: Bar[]) => {
    const values = r.slice(1).map((v, i) => v.close / r[i].close - 1)
    const mean = values.reduce((a, b) => a + b, 0) / values.length
    return values.map((v) => v - mean)
  }
  const u = norm(x),
    v = norm(y)
  const dot = (l: number[], r: number[]) => l.reduce((s, z, i) => s + z * r[i], 0)
  const den = Math.sqrt(dot(u, u) * dot(v, v))
  return den > 0 ? dot(u, v) / den : null
}
export const ranks = {
  r5: 'Range 5m',
  r15: 'Range 15m',
  r60: 'Range 1h',
  r180: 'Range 3h',
  trades: 'Trades 15m',
  volume: 'Volume 15m',
  gTrades: 'Trades growth',
  gVolume: 'Volume growth',
  n1: 'NATR 1m',
  n5: 'NATR 5m',
  corr: 'BTC correlation',
  hi: 'Near daily high',
  lo: 'Near daily low',
  change: 'Change 24h',
  wall: 'Nearest density',
}
export type Rank = keyof typeof ranks
export function metrics(
  one: Bar[],
  five: Bar[],
  btc: Bar[],
  day?: { high: number; low: number; change: number; volume: number },
  wall?: number,
) {
  const px = one.at(-1)?.close
  function range(n: number) {
    const t = one.slice(-n)
    return px && t.length === n
      ? ((Math.max(...t.map((b) => b.high)) - Math.min(...t.map((b) => b.low))) / px) * 100
      : null
  }
  const volume = (n: number, key: 'volume' | 'count', back = 0) =>
    one.length < n + back
      ? null
      : one.slice(one.length - n - back, one.length - back).reduce((a, b) => a + b[key], 0)
  const growth = (key: 'volume' | 'count') => {
    const base = volume(15, key, 180),
      v = volume(15, key)
    return base && v != null ? (v / base - 1) * 100 : null
  }
  return {
    r5: range(5),
    r15: range(15),
    r60: range(60),
    r180: range(180),
    volume: volume(15, 'volume'),
    hour: volume(60, 'volume'),
    trades: volume(15, 'count'),
    gVolume: growth('volume'),
    gTrades: growth('count'),
    n1: natr(one, 30),
    n5: natr(five, 14),
    corr: correlation(five, btc),
    hi: day && px ? Math.max(0, ((day.high - px) / px) * 100) : null,
    lo: day && px ? Math.max(0, ((px - day.low) / px) * 100) : null,
    change: day?.change ?? null,
    wall: wall ?? null,
  }
}
export function rankValue(r: Rank, n: number | null) {
  return n == null ? -Infinity : ['hi', 'lo', 'wall'].includes(r) ? -n : n
}
export const decimal = (n: number) =>
  n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 })
export const size = (n: number) => compact.format(n)
export const clock = (time: number, day = false) =>
  new Date(time).toLocaleString('en-GB', {
    timeZone: 'Asia/Kolkata',
    ...(day ? { month: 'short', day: 'numeric' } : { hour: '2-digit', minute: '2-digit' }),
  })
