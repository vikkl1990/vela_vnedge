/**
 * Outage replay (decision 355): after a restart, the candles the engine missed are read from the exchange and run past
 * every open trade before a new price can reach it (PaperEngine.holdOutage / replayOutage / releaseOutage).
 *
 *   const held = holdOutages([paper, shadow]);       // synchronous, before the feeds start
 *   void replayHeld(held, fetch, { notify });        // reads 1m candles from each trade's last observation to now
 *
 * 1m candles are used where the exchange still serves them; an older front of the gap falls back to 5m. A market whose
 * candles cannot be read is retried, its trades held meanwhile (the replay covers the wait as well); after the last
 * attempt they are released unreplayed and an alert says so.
 */
import type { Position, PriceBar } from './logic.ts';
import { logger } from '../log.ts';

const log = logger.scoped('outage');
const MIN = 60_000, DAY = 86_400_000;

export interface OutageEngine {
  readonly book: number;
  holdOutage(minGapMs?: number): Array<{ id: number; symbol: string; from: number }>;
  outageHeld(): Array<{ id: number; symbol: string; from: number }>;
  replayOutage(symbol: string, bars: PriceBar[], barMs?: number): Position[];
  releaseOutage(symbol?: string): void;
}
export interface HeldMarket { engine: OutageEngine; symbol: string; from: number; ids: number[] }
export interface SourceCandle { time: number; open: number; high: number; low: number; close: number; volume?: number }
/** Candles of `symbol` at `tf` between two epoch seconds, as the exchange returns them (time in seconds). */
export type CandleFetch = (symbol: string, tf: string, fromSec: number, toSec: number) => Promise<SourceCandle[]>;
export interface OutageResult { book: number; symbol: string; from: number; bars: number; closed: Position[]; error?: string }

/** Hold the trades each engine has not watched for longer than `minGapMs`, grouped by market. Call before feeds start. */
export function holdOutages(engines: OutageEngine[], minGapMs = 3 * MIN): HeldMarket[] {
  const out: HeldMarket[] = [];
  for (const engine of engines) {
    const by = new Map<string, HeldMarket>();
    for (const h of engine.holdOutage(minGapMs)) {
      const m = by.get(h.symbol) ?? { engine, symbol: h.symbol, from: h.from, ids: [] };
      m.from = Math.min(m.from, h.from); m.ids.push(h.id); by.set(h.symbol, m);
    }
    out.push(...by.values());
  }
  return out;
}

const toBars = (list: SourceCandle[], barMs: number, now: number): PriceBar[] => list
  .map(c => ({ time: c.time * 1000, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume ?? 0 }))
  .filter(b => b.time + barMs <= now)               // closed bars only: the bar in progress belongs to the live feed
  .sort((a, b) => a.time - b.time);

async function gapBars(symbol: string, from: number, now: number, fetch: CandleFetch): Promise<{ five: PriceBar[]; one: PriceBar[] }> {
  const start = Math.floor(from / MIN) * MIN, one: PriceBar[] = [];
  for (let a = start; a < now; a += DAY) one.push(...toBars(await fetch(symbol, '1m', Math.floor(a / 1000), Math.floor(Math.min(a + DAY, now) / 1000)), MIN, now));
  const seen = new Set<number>(), uniq = one.filter(b => seen.has(b.time) ? false : (seen.add(b.time), true)).sort((a, b) => a.time - b.time);
  // the exchange keeps 1m candles for a limited time: the part of the gap before the first one is read at 5m
  const first = uniq[0]?.time ?? now;
  const five = first - start > 10 * MIN ? toBars(await fetch(symbol, '5m', Math.floor(start / 1000), Math.floor(first / 1000)), 5 * MIN, first + 1) : [];
  return { five, one: uniq };
}

/** Replay the gap for every held market, then release it. Never throws; a market that cannot be read is reported. */
export async function replayHeld(held: HeldMarket[], fetch: CandleFetch, opts: { now?: () => number; notify?: (text: string) => void; attempts?: number; retryMs?: number } = {}): Promise<OutageResult[]> {
  const now = opts.now ?? (() => Date.now()), attempts = opts.attempts ?? 10, retryMs = opts.retryMs ?? 30_000;
  const iso = (t: number) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
  const results: OutageResult[] = [];
  for (const m of held) {
    const res: OutageResult = { book: m.engine.book, symbol: m.symbol, from: m.from, bars: 0, closed: [] };
    log.info(`${m.symbol}: ${m.ids.length} open trade(s) not watched since ${iso(m.from)} UTC; replaying the gap`);
    for (let i = 1; i <= attempts; i++) {
      try {
        const { five, one } = await gapBars(m.symbol, m.from, now(), fetch);
        res.bars = five.length + one.length; res.error = undefined;
        if (five.length) res.closed.push(...m.engine.replayOutage(m.symbol, five, 5 * MIN));
        res.closed.push(...m.engine.replayOutage(m.symbol, one, MIN));
        break;
      } catch (e: any) {
        res.error = String(e?.message ?? e);
        log.warn(`${m.symbol}: gap candles not read (attempt ${i} of ${attempts}): ${res.error}`);
        if (i < attempts) await new Promise(r => setTimeout(r, retryMs));
      }
    }
    m.engine.releaseOutage(m.symbol);
    for (const p of res.closed) {
      const text = `Outage replay: ${p.symbol} ${p.side} #${p.id} closed at its stop (${p.exitReason}) at ${p.exitPrice} on ${iso(p.exitAt ?? 0)} UTC. The stop was crossed while the server was off (not watched since ${iso(m.from)} UTC).`;
      log.warn(text); opts.notify?.(text);
    }
    if (res.error) {
      const text = `Outage replay failed for ${m.symbol}: ${res.error}. Its ${m.ids.length} open trade(s) were not watched since ${iso(m.from)} UTC and are valued at current prices; check their stops against the exchange's candles.`;
      log.error(text); opts.notify?.(text);
    } else if (!res.closed.length) log.info(`${m.symbol}: ${res.bars} bars replayed, no stop was crossed`);
    results.push(res);
  }
  return results;
}
