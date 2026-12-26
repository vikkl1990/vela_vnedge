/**
 * Replay scanners on Delta's published trade tape:
 *
 *   TAPE=/data/ETHUSD_2026-11.csv,/data/ETHUSD_2026-12.csv npm run tapereplay
 *
 *   SYMBOL=ETHUSD  SCANNERS=id,id (default: every enabled scanner assigned to the market)
 *   TFS=1m,3m,5m,15m,30m  FROM=2026-12-01 TO=2026-12-08  RISK_USD=10
 *   LATENCY_MS=1500  MAKER_WAIT_MS=30000  CHUNK=3000  WORKERS=3  OUT=report.json
 *   EVENTS=dir (save each cell's signals for `npm run tapevariants`)
 *   EQUITY=540 (desk sizing: the wallet each entry is sized on)  SIZING=risk (fixed RISK_USD instead)
 *
 * Each scanner reads candles built from the prints, in windows with `historyBars` of warm-up as the engine
 * runs it. Each entry is then taken twice, as a market order and as a post-only limit, and walked along the
 * one-second tape by the live exit engine. See research/tapeReplay.ts for what is real and what is modelled.
 * Read-only research: no account, no orders, no configuration changes.
 */
import fs from 'node:fs';
import os from 'node:os';
import { DeltaRest, marketSpec } from '../delta/rest.ts';
import { PinePool } from '../pine/pool.ts';
import { ScannerRegistry } from '../scanners/registry.ts';
import { observeHistoricalRun } from '../scanners/profile.ts';
import { backtestPolicy } from '../paper/policy.ts';
import { exitConfigFor } from '../paper/logic.ts';
import { ConfigStore, TF_SECONDS, scopeEthScannerPaper } from '../config.ts';
import type { ScanEvent } from '../scanners/extractor.ts';
import { loadTape, tapeBars } from '../research/deltaTape.ts';
import { replayOnTape, summarize, type EntryStyle, type ReplayTrade } from '../research/tapeReplay.ts';

const env = process.env;
const files = (env.TAPE ?? '').split(',').filter(Boolean);
if (!files.length) {
  console.error(
    'usage: TAPE=file.csv[,file.csv] npm run tapereplay   (see the header of src/cli/tapereplay.ts)',
  );
  process.exit(1);
}
const symbol = env.SYMBOL ?? 'ETHUSD';
const tfs = (env.TFS ?? '1m,3m,5m,15m,30m').split(',').filter((tf) => TF_SECONDS[tf]);
const riskUsd = Number(env.RISK_USD ?? 10),
  latencyMs = Number(env.LATENCY_MS ?? 1500),
  makerWaitMs = Number(env.MAKER_WAIT_MS ?? 30_000),
  chunk = Math.max(500, Number(env.CHUNK ?? 3000));
const cfg = new ConfigStore().get();
const registry = new ScannerRegistry();
const assigned = (id: string, tf: string) => {
  const sc = cfg.scanners[id];
  if (!sc?.enabled) return false;
  return sc.pairs
    ? sc.pairs.some((p) => p.symbol === symbol && p.tf === tf)
    : !!sc.symbols?.includes(symbol) && (sc.timeframes ?? cfg.timeframes).includes(tf);
};
const ids = env.SCANNERS
  ? env.SCANNERS.split(',').filter(Boolean)
  : Object.keys(cfg.scanners).filter((id) => tfs.some((tf) => assigned(id, tf)));
if (!ids.length) throw Error(`no scanner is assigned to ${symbol}; pass SCANNERS=id,id`);

const started = Date.now();
const tape = await loadTape(files, symbol);
if (!tape.n) throw Error(`no ${symbol} prints in ${files.join(', ')}`);
const from = env.FROM ? Date.parse(env.FROM + 'T00:00:00Z') : tape.at[0];
const to = env.TO ? Date.parse(env.TO + 'T00:00:00Z') : tape.at[tape.n - 1] + 1;
console.log(
  `${symbol}: ${tape.n.toLocaleString()} prints ${new Date(tape.at[0]).toISOString()} → ${new Date(tape.at[tape.n - 1]).toISOString()}` +
    (tape.rejected ? `, ${tape.rejected} unreadable rows left out` : '') +
    ` (${((Date.now() - started) / 1000).toFixed(1)} s)`,
);
const rest = new DeltaRest();
const product = await rest.product(symbol);
if (!product) throw Error(`unknown Delta product ${symbol}`);
const market = marketSpec(product);
const pool = new PinePool(Math.max(1, Number(env.WORKERS ?? Math.min(3, os.cpus().length - 1))), 300_000);
const warm = cfg.historyBars;
// SIZING=risk compares scanners at a fixed risk per trade instead of the desk's margin sizing.
const desk =
  env.SIZING === 'risk'
    ? undefined
    : {
        equity: Number(env.EQUITY ?? 540),
        maxLeverage: market.maxLeverage,
        maintenanceMarginPct: market.maintenanceMarginPct,
      };

type Cell = {
  scanner: string;
  name: string;
  tf: string;
  style: EntryStyle;
  signals: number;
  open: number;
  skipped: Record<string, number>;
  trades: ReplayTrade[];
};
const cells: Cell[] = [];
const failed: Array<{ scanner: string; tf: string; error: string }> = [];

async function signalsOf(id: string, tf: string, bars: ReturnType<typeof tapeBars>, first: number) {
  const s = registry.get(id)!;
  const sc = cfg.scanners[id];
  const events: ScanEvent[] = [];
  // Windows as the engine reads them: a bounded history with warm-up, never one run over the whole period.
  for (let at = first; at < bars.length; at += chunk) {
    const window = bars.slice(Math.max(0, at - warm), Math.min(bars.length, at + chunk));
    const res = await pool.run({
      scannerId: s.id,
      source: s.patched,
      symbol,
      tf,
      tickSize: market.tickSize,
      bars: window,
      tailBars: 'all',
      plotTail: window.length,
      inputs: sc?.inputs,
      timezone: sc?.timezone,
    });
    if (!res.ok) throw Error(res.error);
    const seen = observeHistoricalRun(s, sc, symbol, tf, window, res, 'tape-replay').events;
    const lo = bars[at].time,
      hi = bars[Math.min(bars.length, at + chunk) - 1].time;
    for (const ev of seen) if (ev.barTime >= lo && ev.barTime <= hi) events.push(ev);
  }
  return events;
}

try {
  for (const tf of tfs) {
    const tfMs = TF_SECONDS[tf] * 1000;
    // Warm-up candles come from before FROM when the tape has them.
    const bars = tapeBars(tape, tfMs, from - warm * tfMs, to).filter((b) => b.time + tfMs <= to);
    const first = Math.max(
      bars.findIndex((b) => b.time >= from),
      Math.min(warm, bars.length - 1),
    );
    if (first < 0 || bars.length - first < 2) {
      console.log(`${tf}: not enough candles after ${warm} of warm-up; skipped`);
      continue;
    }
    const begin = bars[first].time;
    const todo = ids.filter((id) => env.SCANNERS || assigned(id, tf));
    console.log(
      `${tf}: ${bars.length - first} candles from ${new Date(begin).toISOString()} (${first} of warm-up), ${todo.length} scanners`,
    );
    await Promise.all(
      todo.map(async (id) => {
        const s = registry.get(id);
        try {
          if (!s) throw Error('unknown scanner');
          if (s.status !== 'ok') throw Error(`${s.status}: ${s.reason}`);
          const policy = backtestPolicy(cfg, id, tf, 'account', { productFees: market.productFees });
          // The desk's own rules where this cell is an ETH Paper cell: scanner stops, margin sizing, its exits only.
          const scoped = scopeEthScannerPaper(policy.cfg, cfg, { symbol, tf }, 0);
          const exits = exitConfigFor(scoped, symbol, policy.scannerExit, tf);
          const events = await signalsOf(id, tf, bars, first);
          // EVENTS=dir keeps each cell's signals and effective rules, so `tapevariants` can test changes without re-running Pine.
          if (env.EVENTS) {
            fs.mkdirSync(env.EVENTS, { recursive: true });
            fs.writeFileSync(
              `${env.EVENTS}/${id}__${tf}.json`,
              JSON.stringify({
                scanner: id,
                name: s.name,
                symbol,
                tf,
                begin,
                exitMode: policy.exitMode,
                cfg: exits,
                market,
                desk,
                events,
              }),
            );
          }
          for (const style of ['taker', 'maker'] as const) {
            const r = replayOnTape({
              tape,
              bars,
              tfMs,
              events,
              cfg: exits,
              exitMode: policy.exitMode,
              scannerId: id,
              scannerName: s.name,
              symbol,
              tf,
              tickSize: market.tickSize,
              contractValue: market.contractValue,
              style,
              riskUsd,
              desk,
              latencyMs,
              makerWaitMs,
              from: begin,
            });
            cells.push({
              scanner: id,
              name: s.name,
              tf,
              style,
              signals: r.signals,
              open: r.open,
              skipped: r.skipped,
              trades: r.trades,
            });
          }
        } catch (e: any) {
          failed.push({ scanner: id, tf, error: String(e?.message ?? e).slice(0, 160) });
        }
      }),
    );
  }
} finally {
  pool.stop();
}

const money = (v: number) => (v >= 0 ? '+' : '−') + '$' + Math.abs(v).toFixed(2);
const pad = (s: string | number, n: number) => String(s).padStart(n);
for (const style of ['taker', 'maker'] as const) {
  const mine = cells.filter((c) => c.style === style);
  const all = summarize(mine.flatMap((c) => c.trades));
  const signals = mine.reduce((a, c) => a + c.signals, 0);
  console.log(
    `\n=== ${style} entries · ${desk && cfg.ethScannerPaper ? 'desk sizing on a $' + desk.equity + ' wallet' : 'risk $' + riskUsd + ' per trade'} · ${all.trades} trades from ${signals} signals ===\n` +
      `net ${money(all.net)}  gross ${money(all.gross)}  fees $${all.fees.toFixed(2)}  win ${all.winRatePct?.toFixed(1) ?? '-'}%  ` +
      `avg ${all.avgR?.toFixed(3) ?? '-'}R  PF ${all.profitFactor?.toFixed(2) ?? '-'}`,
  );
  console.log(
    `${'scanner'.padEnd(44)} ${'tf'.padEnd(4)} ${pad('trades', 6)} ${pad('win%', 6)} ${pad('net', 10)} ${pad('fees', 8)} ${pad('avgR', 7)} ${pad('missed', 6)}`,
  );
  const rows = mine
    .map((c) => ({ c, s: summarize(c.trades) }))
    .filter((x) => x.c.signals)
    .sort((a, b) => b.s.net - a.s.net);
  for (const { c, s } of rows)
    console.log(
      `${c.name.slice(0, 44).padEnd(44)} ${c.tf.padEnd(4)} ${pad(s.trades, 6)} ${pad(s.winRatePct?.toFixed(1) ?? '-', 6)} ${pad(money(s.net), 10)} ${pad(s.fees.toFixed(2), 8)} ${pad(s.avgR?.toFixed(3) ?? '-', 7)} ${pad(c.skipped['limit not filled'] ?? 0, 6)}`,
    );
}
if (failed.length) {
  console.log(`\n${failed.length} scanner runs could not be replayed:`);
  for (const f of failed) console.log(`  ${f.scanner} ${f.tf}: ${f.error}`);
}
if (env.OUT) {
  fs.writeFileSync(
    env.OUT,
    JSON.stringify({
      at: Date.now(),
      symbol,
      files,
      from,
      to,
      prints: tape.n,
      settings: { riskUsd, desk: desk ?? null, latencyMs, makerWaitMs, chunk, warm },
      cells: cells.map((c) => ({ ...c, summary: summarize(c.trades) })),
      failed,
    }),
  );
  console.log(`\nwrote ${env.OUT}`);
}
console.log(`\ndone in ${((Date.now() - started) / 1000).toFixed(0)} s`);
process.exit(0);
