/**
 * One-off paper screen: backtest every runnable scanner on the given markets under the account's
 * own policy (fees, stops, sizing at the configured purse), read exactly as the live path reads it
 * (decisions 85 and 195: same reading, rules and extraction as ValidationService.runPair).
 *
 *   node src/cli/paperScreen.ts SYMBOLS TF BARS OUT.jsonl [WORKERS]
 *   (env ARCHIVE=1 reads data/archive.db instead of the exchange, ARCHIVE_TO=ISO only its bars before that time;
 *    CANDLES_TO=ISO the exchange's own candles that opened before that time, newest BARS of them (decision 361);
 *    LIMIT=n screens the first n scanners; IDS=a,b only the listed ones; POLICY_SET=live the configured
 *    rules with and without the trend gate; INVERT=1 adds each policy on the inverted reading as `<policy>_inv`)
 *
 * Results are appended per cell, so an interrupted run resumes where it stopped. Concurrency is
 * bounded: holding every job's bars at once is what exhausted the server's heap at warm-up.
 * Pass rule (per cell and policy): >= 20 trades, profit factor >= 1.2 after fees, and positive net
 * P&L in each of three segments: the first and second half of the earliest 70% and the final 30%
 * holdout (>= 5 trades there). Several paper policies are evaluated from one script run (see
 * POLICIES); strict policies trade rarely, so pool a scanner's cells across markets to judge it.
 * Diagnostic: it changes no configuration.
 */
import fs from 'node:fs';
import { DeltaRest, marketSpec } from '../delta/rest.ts';
import { PinePool } from '../pine/pool.ts';
import { ScannerRegistry } from '../scanners/registry.ts';
import { extractEvents } from '../scanners/extractor.ts';
import { applyRules } from '../scanners/rules.ts';
import { readingOf } from '../scanners/reading.ts';
import { runBacktest } from '../paper/backtest.ts';
import { backtestPolicy } from '../paper/policy.ts';
import { candleReplayBlock } from '../paper/basket.ts';
import { ConfigStore, DATA_DIR, TF_SECONDS, type ScannerConfig } from '../config.ts';
import { momentsOf } from '../validation/overfit.ts';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

const [symArg, tf = '15m', barsArg = '4000', out = 'paper-screen.jsonl', workersArg] = process.argv.slice(2);
if (!symArg) { console.error('usage: paperScreen.ts SYMBOLS TF BARS OUT.jsonl [WORKERS]'); process.exit(2); }
const symbols = symArg.split(',');
const cfg = new ConfigStore().get();
const registry = new ScannerRegistry();
const rest = new DeltaRest();
const workers = Number(workersArg ?? 6);
const pool = new PinePool(workers, 180_000);
const tfMs = (TF_SECONDS[tf] ?? 0) * 1000;
/**
 * Paper rules compared per cell. `current` is the configured policy; the others raise the cost rule
 * (minimum stop distance, in round trips of fees) and/or stop closing on an opposite signal. Chosen on
 * a BTC 15m sample where tight-stop entries and one-bar reversals produced most of the losses.
 */
const POLICIES: Record<string, Partial<typeof cfg.paper>> = process.env.POLICY_SET === 'live' ? {
  // POLICY_SET=live: the account's own rules as configured, with and without its trend gate
  current: {},
  noTrendGate: { trendGate: { enabled: false, emaLen: 200, tf: '', mode: 'follow' } },
} : process.env.POLICY_SET === 'widen' ? {
  // POLICY_SET=widen: an ATR-fallback stop that is too tight for the cost rule is widened to the rule's floor
  // instead of refusing the trade, at the configured ratio and at looser ones
  current: {},
  widen16: { widenStopToFee: true },
  widen12: { widenStopToFee: true, minRiskFeeRatio: 12 },
  widen8: { widenStopToFee: true, minRiskFeeRatio: 8 },
  fall3atr: { fallbackAtrSl: 3 },
} : process.env.POLICY_SET === 'slip' ? {
  // POLICY_SET=slip: the configured rules with and without the bar-stop runaway charge (decision 339)
  current: {},
  noSlip: { stopSlipAtr: 0 },
} : process.env.POLICY_SET === 'maker' ? {
  // POLICY_SET=maker: the configured rules, and resting maker-limit entries on this timeframe at 0 / 0.1 / 0.25 ATR
  // back from the signal price (2 bars to fill), so the entry pays the maker fee and the cost rule admits more
  current: {},
  ...Object.fromEntries([0, 0.1, 0.25].map(a => [`maker${a}`, { limitEntry: { ...cfg.paper.limitEntry!, enabled: true, tfs: [...new Set([...(cfg.paper.limitEntry?.tfs ?? []), tf])], atrByTf: { ...(cfg.paper.limitEntry?.atrByTf ?? {}), [tf]: a }, bars: 2, books: ['account', 'shadow'] as Array<'account' | 'shadow'> } }])),
} : process.env.POLICY_SET === 'exits' ? {
  // POLICY_SET=exits: the configured exit (TP 1/2/3R, 40/30/30, break-even after TP1) against trailing, wider and
  // time-stopped variants on the same signals (decision 345)
  current: {},
  noBE: { breakEvenAfterTp1: false },
  trail1R: { breakEvenAfterTp1: false, trailAfterR: 1, trailDistanceR: 1 },
  trailGive40: { breakEvenAfterTp1: false, trailAfterR: 1, trailGiveBackPct: 40 },
  trailAtr2: { breakEvenAfterTp1: false, trailAfterR: 1, trailAtrMult: 2 },
  rrWide: { fallbackRR: [1, 2.5, 5] },
  runner: { tpSplit: [0.25, 0.25, 0.5] },
  stale36: { staleBars: 36, staleMinR: 0.25 },
} : process.env.POLICY_SET === 'trend' ? {
  // POLICY_SET=trend: the configured trend gate (EMA200 follow on 1h/4h, and on Trend Pulse 5m) against it off, on
  // every timeframe, and on a shorter EMA (decision 346). A scanner's own trendGateTfs still replaces the tfs.
  current: {},
  gateOff: { trendGate: { ...cfg.paper.trendGate!, enabled: false } },
  gateAllTf: { trendGate: { ...cfg.paper.trendGate!, enabled: true, tfs: ['5m', '15m', '1h', '4h'] } },
  ema100: { trendGate: { ...cfg.paper.trendGate!, emaLen: 100 } },
  ema50: { trendGate: { ...cfg.paper.trendGate!, emaLen: 50 } },
} : process.env.POLICY_SET === 'gate' ? {
  // POLICY_SET=gate: the configured rules with the EMA200 follow gate on every timeframe (`current`, as the
  // reader-4 screen ran it) and off (`noTrendGate`), whatever timeframes the live gate now covers
  current: { trendGate: { enabled: true, emaLen: 200, tf: '', mode: 'follow' } },
  noTrendGate: { trendGate: { enabled: false, emaLen: 200, tf: '', mode: 'follow' } },
} : {
  current: {},
  cost8x: { minRiskFeeRatio: 8, minRiskFeeRatioBySymbol: undefined },
  cost12x: { minRiskFeeRatio: 12, minRiskFeeRatioBySymbol: undefined },
  cost12x_noRev: { minRiskFeeRatio: 12, minRiskFeeRatioBySymbol: undefined, allowReversal: false },
};
/** INVERT=1: every policy is also run on the inverted reading (`<policy>_inv`), so a scanner whose signals work faded shows up too. */
const WITH_INVERT = process.env.INVERT === '1';
const WITH_LATE = process.env.LATE === '1';
const WITH_TRADES = process.env.TRADES === '1';
/** Time blocks per cell for the PBO check (screenVerdict.ts); even, as CSCV splits them in halves. */
const BLOCKS = 10;

const done = new Set<string>();
if (fs.existsSync(out)) for (const line of fs.readFileSync(out, 'utf8').split('\n')) { try { const r = JSON.parse(line); done.add(`${r.scannerId}|${r.symbol}`); } catch { /* partial line */ } }

const FROM_ARCHIVE = process.env.ARCHIVE === '1';
/** ARCHIVE_TO=ISO: only archive bars that opened before this time, so a screen can run on an older, unseen period (decision 350). */
const ARCHIVE_TO = process.env.ARCHIVE_TO ? Date.parse(process.env.ARCHIVE_TO) : Number.MAX_SAFE_INTEGER;
if (!Number.isFinite(ARCHIVE_TO)) { console.error(`ARCHIVE_TO is not a date: ${process.env.ARCHIVE_TO}`); process.exit(2); }
/** CANDLES_TO=ISO: exchange candles that opened before this time only, for a period a cell was not chosen on (decision 361). */
const CANDLES_TO = process.env.CANDLES_TO ? Date.parse(process.env.CANDLES_TO) : null;
if (CANDLES_TO !== null && !Number.isFinite(CANDLES_TO)) { console.error(`CANDLES_TO is not a date: ${process.env.CANDLES_TO}`); process.exit(2); }
/** The newest `limit` exchange candles that opened before `toMs`, oldest first. */
async function candlesBefore(symbol: string, tf: string, limit: number, toMs: number) {
  const sec = TF_SECONDS[tf], endSec = Math.floor(toMs / 1000) - 1;
  const list = await rest.candles(symbol, tf, endSec - sec * (limit + 5), endSec, limit + 10);
  return list.filter((c: any) => c.time * 1000 < toMs).slice(-limit);
}
/** 5m archive bars aggregated to `tf` (5m, 15m, 1h, 4h…): a bucket is kept only when all its 5m bars are there. */
function archiveBars(symbol: string, tf: string, limit: number) {
  const db = new DatabaseSync(path.join(DATA_DIR, 'archive.db'), { readOnly: true });
  const five = db.prepare("SELECT time, open, high, low, close, volume FROM candles WHERE symbol=? AND tf='5m' AND time < ? ORDER BY time").all(symbol, ARCHIVE_TO) as any[];
  db.close();
  const step = (TF_SECONDS[tf] ?? 300) * 1000, per = step / 300_000;
  if (!(per >= 1 && Number.isInteger(per))) throw new Error(`ARCHIVE needs a multiple of 5m, not ${tf}`);
  const out: any[] = [];
  let cur: any = null, n = 0;
  for (const b of five) {
    const t = Math.floor(b.time / step) * step;
    if (!cur || cur.time !== t) { if (cur && n === per) out.push(cur); cur = { time: t, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume }; n = 1; continue; }
    cur.high = Math.max(cur.high, b.high); cur.low = Math.min(cur.low, b.low); cur.close = b.close; cur.volume += b.volume; n++;
  }
  if (cur && n === per) out.push(cur);
  return out.slice(-limit);
}
const markets: Record<string, { info: ReturnType<typeof marketSpec>; bars: any[] }> = {};
const MIN_BARS = Number(process.env.MIN_BARS ?? 1000);
for (const symbol of symbols) {
  const info = marketSpec(await rest.product(symbol));
  // ARCHIVE=1: the closed 5m bars of data/archive.db (decision 336), aggregated to `tf` (a multiple of 5m), newest BARS of them
  const bars = FROM_ARCHIVE ? archiveBars(symbol, tf, Number(barsArg))
    : (CANDLES_TO !== null ? await candlesBefore(symbol, tf, Number(barsArg), CANDLES_TO)
      : (await rest.recentCandles(symbol, tf, Number(barsArg), TF_SECONDS[tf])).slice(0, -1)).map((c: any) => ({ time: c.time * 1000, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume }));
  // a market not yet listed in the screened period (ARCHIVE_TO) has no bars to screen, or too few to warm an indicator up
  if (bars.length < MIN_BARS) { console.log(`${symbol}: ${bars.length} bars, under ${MIN_BARS}: skipped`); continue; }
  markets[symbol] = { info, bars };
  console.log(`${symbol}: ${bars.length} bars from ${new Date(bars[0].time).toISOString()} to ${new Date(bars.at(-1).time).toISOString()}`);
}

/**
 * SPREADS=SYM:pct,... charges each market's bid/ask spread (in %) as the live account pays it: in the cost
 * rule's admission cost and on every fill. Without it a screen charges fees and flat slippage only, which
 * flatters wide-spread markets against the live engine (it quotes the real book).
 */
const spreads: Record<string, number> = Object.fromEntries((process.env.SPREADS ?? '').split(',').filter(Boolean).map(x => { const [s, v] = x.split(':'); return [s, Number(v)]; }));
const limit = Number(process.env.LIMIT ?? 0);   // LIMIT=n: a quick trial on the first n scanners
const ids = process.env.IDS ? new Set(process.env.IDS.split(',')) : null;   // IDS=a,b: screen only these scanners
const scanners = registry.runnable().filter(s => !candleReplayBlock(s.id) && (!ids || ids.has(s.id))).slice(0, limit > 0 ? limit : undefined);
const jobs = symbols.filter(symbol => markets[symbol]).flatMap(symbol => scanners.map(s => ({ s, symbol }))).filter(j => !done.has(`${j.s.id}|${j.symbol}`));
console.log(`${scanners.length} scanners × ${symbols.length} markets; ${done.size} cells already screened, ${jobs.length} to go, ${workers} workers`);

const median = (xs: number[]) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const stats = (ts: any[]) => {
  let pnl = 0, gp = 0, gl = 0, r = 0;
  for (const t of ts) { pnl += t.pnl; if (t.pnl > 0) gp += t.pnl; else gl -= t.pnl; r += t.rMultiple ?? 0; }
  return { trades: ts.length, pnl, pf: gl > 0 ? gp / gl : gp > 0 ? 99 : 0, avgR: ts.length ? r / ts.length : 0 };
};

let finished = 0, passed = 0;
const started = Date.now();
async function screen(s: ReturnType<ScannerRegistry['runnable']>[number], symbol: string) {
  const m = markets[symbol];
  const row: any = { scannerId: s.id, name: s.name, symbol, tf, bars: m.bars.length };
  try {
    const sc: ScannerConfig = cfg.scanners[s.id] ?? { enabled: false, symbols: null, timeframes: null, exitMode: 'both' };
    const rule = sc.rule ?? null;
    const res = await pool.run({ scannerId: s.id, source: s.patched, symbol, tf, tickSize: m.info.tickSize, bars: m.bars, tailBars: 'all', plotTail: rule ? m.bars.length : 10,
      inputs: sc.inputs && Object.keys(sc.inputs).length ? sc.inputs : undefined, timezone: sc.timezone }, { priority: 'background' });
    if (!res.ok) { row.error = String(res.error ?? 'script error').slice(0, 160); return row; }
    const READ = readingOf(sc, s.id, tfMs, s.patched, s.variantOf);
    const derived = applyRules({ scannerId: s.id, alerts: res.alerts, shapes: res.shapes, labels: res.labels, plots: res.plots, rule, bars: m.bars, mode: 'backtest', ...READ.rule });
    const events = extractEvents(res.alerts, res.shapes, { barMs: tfMs, drawn: res.labels, scannerId: s.id, derived, ...READ.extract });
    row.reader = READ.extract.reader ?? 1;
    row.entries = events.filter(e => e.kind === 'entry').length;
    if (!row.entries) { row.silent = true; return row; }
    const inverted = WITH_INVERT ? extractEvents(res.alerts, res.shapes, { barMs: tfMs, drawn: res.labels, scannerId: s.id, derived, ...READ.extract, invert: !READ.extract.invert }) : null;
    const t0 = m.bars[0].time, span = m.bars.at(-1).time - t0, trainEnd = t0 + span * 0.7, mid = t0 + span * 0.35;
    // every policy is backtested on the same events: one script run, several paper rules
    row.policies = {};
    const late = (evs: typeof events) => evs.map(e => e.kind === 'entry' ? { ...e, barTime: e.barTime + tfMs, barIndex: e.barIndex + 1, price: undefined as any } : e).filter(e => e.barIndex < m.bars.length);
    const base = Object.entries(POLICIES).flatMap(([name, over]) => [[name, over, events] as const, ...(inverted ? [[`${name}_inv`, over, inverted] as const] : [])]);
    // LATE=1: every policy again with each entry taken one bar later — how fast the edge decays with entry delay
    const runs = WITH_LATE ? base.flatMap(r => [r, [`${r[0]}_late`, r[1], late(r[2])] as const]) : base;
    for (const [name, over, evs] of runs) {
      // a policy that sets the cost rule sets it for this scanner too, over the scanner's own (decision 344)
      const pcfg = { ...cfg, paper: { ...cfg.paper, ...over }, ...('minRiskFeeRatio' in over ? { scanners: { ...cfg.scanners, [s.id]: { ...cfg.scanners[s.id], minRiskFeeRatio: undefined } } } : {}) };
      const bt = runBacktest({ scannerId: s.id, scannerName: s.name, symbol, tf, bars: m.bars, events: structuredClone(evs),
        ...backtestPolicy(pcfg, s.id, tf, 'account', { executor: false, productFees: m.info.productFees }), exitMode: sc.exitMode, contractValue: m.info.contractValue, tickSize: m.info.tickSize, ...(spreads[symbol] ? { spreadPct: spreads[symbol] } : {}) });
      const all = stats(bt.trades), seg = [stats(bt.trades.filter(t => t.entryAt < mid)), stats(bt.trades.filter(t => t.entryAt >= mid && t.entryAt < trainEnd)), stats(bt.trades.filter(t => t.entryAt >= trainEnd))];
      row.policies[name] = { trades: all.trades, pnl: all.pnl, pf: all.pf, avgR: all.avgR, maxDd: bt.stats.maxDrawdownPct, early: seg[0], middle: seg[1], holdout: seg[2],
        pass: all.trades >= 20 && all.pf >= 1.2 && seg.every(x => x.pnl > 0) && seg[2].trades >= 5,
        // for screenVerdict's selection-bias checks: R by tenth of the window (PBO) and the per-trade R moments (Deflated Sharpe)
        blocks: Array.from({ length: BLOCKS }, (_, b) => bt.trades.filter(t => Math.min(BLOCKS - 1, Math.floor((t.entryAt - t0) / span * BLOCKS)) === b).reduce((a, t) => a + (t.rMultiple ?? 0), 0)),
        moments: momentsOf(bt.trades.map(t => t.rMultiple ?? 0)),
        // style: how long trades are held and how soon they reach their best price (minutes, medians)
        holdMin: median(bt.trades.filter(t => t.exitAt).map(t => (t.exitAt! - t.entryAt) / 60_000)),
        peakMin: median(bt.trades.filter(t => t.peakAt).map(t => (t.peakAt! - t.entryAt) / 60_000)),
        winRate: bt.trades.length ? bt.trades.filter(t => t.pnl > 0).length / bt.trades.length : 0,
        // TRADES=1: every trade as [entryAt, exitAt, side (1 long / -1 short), R] for portfolio studies
        ...(WITH_TRADES ? { list: bt.trades.map(t => [t.entryAt, t.exitAt ?? t.entryAt, t.side === 'long' ? 1 : -1, +(t.rMultiple ?? 0).toFixed(4)]) } : {}) };
    }
    // the current policy stays at the top level for existing readers
    Object.assign(row, row.policies.current);
    return row;
  } catch (e: any) { row.error = String(e?.message ?? e).slice(0, 160); return row; }
}

// bounded: a few jobs per worker in flight, never the whole list at once
let next = 0;
await Promise.all(Array.from({ length: workers * 2 }, async () => {
  while (next < jobs.length) {
    const j = jobs[next++];
    const row = await screen(j.s, j.symbol);
    fs.appendFileSync(out, JSON.stringify(row) + '\n');
    finished++; if (row.pass) passed++;
    if (finished % 100 === 0) {
      const rate = finished / ((Date.now() - started) / 1000);
      console.log(`${finished}/${jobs.length} cells · ${passed} pass · ${rate.toFixed(1)} cells/s · ~${Math.round((jobs.length - finished) / rate / 60)} min left`);
    }
  }
}));
await pool.stop();
console.log(`done: ${finished} cells screened this run, ${passed} pass`);
