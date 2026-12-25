/**
 * Test changes to entries, stops and targets on the trade tape, with a held-out period:
 *
 *   TAPE=a.csv,b.csv EVENTS=dir SPLIT=2026-11-21 npm run tapevariants
 *
 * `EVENTS` is the directory `tapereplay` wrote with EVENTS=dir: every scanner's signals and its effective
 * exit rules, so no Pine runs here. Each variant is one rule or a small combination (see `VARIANTS`).
 * Everything before SPLIT is where a change may be chosen; everything from SPLIT on was not looked at when
 * choosing and is the only evidence that a change works. A variant that wins before SPLIT and not after
 * it has fitted noise.
 *
 *   STYLE=taker|maker  TFS=15m,30m  OUT=report.json  PICK=1 (also test "keep only cells profitable before SPLIT")
 *
 * Research only: reads files, writes a report. No account, no orders, no configuration.
 */
import fs from 'node:fs';
import { TF_SECONDS } from '../config.ts';
import { loadTape, tapeBars } from '../research/deltaTape.ts';
import {
  replayOnTape,
  summarize,
  type EntryStyle,
  type ReplayRules,
  type ReplayTrade,
} from '../research/tapeReplay.ts';

const env = process.env;
const files = (env.TAPE ?? '').split(',').filter(Boolean);
if (!files.length || !env.EVENTS || !env.SPLIT) {
  console.error('usage: TAPE=file.csv[,..] EVENTS=dir SPLIT=YYYY-MM-DD npm run tapevariants');
  process.exit(1);
}
const split = Date.parse(env.SPLIT + 'T00:00:00Z');
const style = (env.STYLE === 'maker' ? 'maker' : 'taker') as EntryStyle;
const only = env.TFS?.split(',');

export const VARIANTS: Array<{ name: string; rules: ReplayRules; tfs?: string[] }> = [
  { name: 'as the desk trades today', rules: {} },
  { name: 'refuse stops under 3 fees', rules: { refuseStopUnderCosts: 3 } },
  { name: 'refuse stops under 6 fees', rules: { refuseStopUnderCosts: 6 } },
  { name: 'widen stop to 1.5 ATR', rules: { minStopAtr: 1.5 } },
  { name: 'widen stop to 3 ATR', rules: { minStopAtr: 3 } },
  { name: 'widen stop to 6 fees', rules: { minStopCosts: 6 } },
  { name: 'one target at 1R', rules: { targetR: 1 } },
  { name: 'one target at 2R', rules: { targetR: 2 } },
  { name: 'one target at 3R', rules: { targetR: 3 } },
  { name: 'skip candles that ran over 1.5 ATR', rules: { maxSignalBarAtr: 1.5 } },
  { name: 'clean trend only (efficiency 0.3)', rules: { minEr: 0.3 } },
  { name: 'clean trend only (efficiency 0.5)', rules: { minEr: 0.5 } },
  { name: 'with the 200-candle trend', rules: { trendEma: 200 } },
  { name: 'with the 50-candle trend', rules: { trendEma: 50 } },
  { name: 'stop 3 ATR + target 1R', rules: { minStopAtr: 3, targetR: 1 } },
  { name: 'stop 3 ATR + target 2R', rules: { minStopAtr: 3, targetR: 2 } },
  { name: 'stop 6 fees + target 1R', rules: { minStopCosts: 6, targetR: 1 } },
  { name: 'stop 6 fees + target 2R', rules: { minStopCosts: 6, targetR: 2 } },
  { name: 'stop 6 fees + trend 200 + target 2R', rules: { minStopCosts: 6, trendEma: 200, targetR: 2 } },
  { name: 'stop 3 ATR + clean trend 0.3 + target 2R', rules: { minStopAtr: 3, minEr: 0.3, targetR: 2 } },
  { name: '15m and 30m only', rules: {}, tfs: ['15m', '30m'] },
  { name: '30m only', rules: {}, tfs: ['30m'] },
  { name: '15m+30m, stop 6 fees, target 2R', rules: { minStopCosts: 6, targetR: 2 }, tfs: ['15m', '30m'] },
  { name: '15m+30m, trend 200', rules: { trendEma: 200 }, tfs: ['15m', '30m'] },
  { name: '15m+30m, clean trend 0.3', rules: { minEr: 0.3 }, tfs: ['15m', '30m'] },
];

const cells = fs
  .readdirSync(env.EVENTS)
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(fs.readFileSync(`${env.EVENTS}/${f}`, 'utf8')))
  .filter((c) => TF_SECONDS[c.tf] && (!only || only.includes(c.tf)));
if (!cells.length) throw Error(`no cached signals in ${env.EVENTS}`);
const started = Date.now();
const tape = await loadTape(files, cells[0].symbol);
const barsOf = new Map<string, ReturnType<typeof tapeBars>>();
for (const tf of new Set<string>(cells.map((c) => c.tf)))
  barsOf.set(tf, tapeBars(tape, TF_SECONDS[tf] * 1000));
console.log(
  `${tape.n.toLocaleString()} prints, ${cells.length} scanner-timeframe cells, ${style} entries, choose before ${env.SPLIT}, verify after (${((Date.now() - started) / 1000).toFixed(0)} s)`,
);

type Half = ReturnType<typeof summarize>;
const run = (rules: ReplayRules, tfs: string[] | undefined, keep?: Set<string>) => {
  const before: ReplayTrade[] = [],
    after: ReplayTrade[] = [];
  const perCell = new Map<string, ReplayTrade[]>();
  for (const c of cells) {
    if (tfs && !tfs.includes(c.tf)) continue;
    const key = c.scanner + '/' + c.tf;
    if (keep && !keep.has(key)) continue;
    const r = replayOnTape({
      tape,
      bars: barsOf.get(c.tf)!,
      tfMs: TF_SECONDS[c.tf] * 1000,
      events: c.events,
      cfg: c.cfg,
      exitMode: c.exitMode,
      scannerId: c.scanner,
      scannerName: c.name,
      symbol: c.symbol,
      tf: c.tf,
      tickSize: c.market.tickSize,
      contractValue: c.market.contractValue,
      style,
      riskUsd: 10,
      desk: c.desk ?? undefined,
      latencyMs: Number(env.LATENCY_MS ?? 1500),
      makerWaitMs: Number(env.MAKER_WAIT_MS ?? 30_000),
      from: c.begin,
      rules,
    });
    perCell.set(key, r.trades);
    // A trade belongs to the period in which its signal was decided.
    for (const t of r.trades) (t.signalAt < split ? before : after).push(t);
  }
  return { before: summarize(before), after: summarize(after), perCell };
};
const money = (v: number) => (v >= 0 ? '+' : '−') + '$' + Math.abs(v).toFixed(0);
const cell = (h: Half) =>
  `${String(h.trades).padStart(6)} ${(h.winRatePct?.toFixed(1) ?? '-').padStart(5)}% ${money(h.net).padStart(8)} ${money(h.gross).padStart(8)} ${(h.trades ? (h.net / h.trades).toFixed(3) : '-').padStart(7)}`;
console.log(
  `\n${'variant'.padEnd(42)} | ${'before: trades  win%      net    gross  $/trade'} | ${'after:  trades  win%      net    gross  $/trade'}`,
);
const report: Array<{ name: string; rules: ReplayRules; tfs?: string[]; before: Half; after: Half }> = [];
let base: ReturnType<typeof run> | undefined;
for (const v of VARIANTS) {
  const r = run(v.rules, v.tfs);
  base ??= r;
  report.push({ ...v, before: r.before, after: r.after });
  console.log(`${v.name.padEnd(42)} | ${cell(r.before)} | ${cell(r.after)}`);
}
if (env.PICK && base) {
  // The selection uses trades decided before SPLIT only; the right-hand column never informed it.
  for (const min of [20, 50]) {
    const keep = new Set(
      [...base.perCell]
        .filter(([, ts]) => {
          const b = ts.filter((t) => t.signalAt < split);
          return b.length >= min && b.reduce((a, t) => a + t.net, 0) > 0;
        })
        .map(([k]) => k),
    );
    const r = run({}, undefined, keep);
    const name = `keep cells profitable before (≥${min} trades): ${keep.size}`;
    report.push({ name, rules: {}, before: r.before, after: r.after });
    console.log(`${name.padEnd(42)} | ${cell(r.before)} | ${cell(r.after)}`);
  }
}
if (env.OUT) fs.writeFileSync(env.OUT, JSON.stringify({ at: Date.now(), split, style, files, report }));
console.log(`\ndone in ${((Date.now() - started) / 1000).toFixed(0)} s`);
process.exit(0);
