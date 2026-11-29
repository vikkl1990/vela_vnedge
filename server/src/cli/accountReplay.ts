/**
 * Replay paper-screen trades through the account's shared rules (analytics/accountReplay.ts).
 *
 *   node src/cli/accountReplay.ts SCREEN.jsonl [MORE.jsonl ...] [options]
 *
 * The screens must be written with TRADES=1 (each policy carries its trade list). The first row is the account as
 * configured (`config.risk`); every option below adds rows that change one thing, so a row is read against the first.
 *
 *   --policy=name               the screened policy every cell trades (default `current`)
 *   --policies=a,b              one block of rows per policy, for comparing policies fleet-wide
 *   --policy-for=id:name,...    this scanner trades another policy (e.g. trend-pulse:gateOff)
 *   --skip=id,...               leave these scanners out
 *   --max-total=8,10,12         open positions across the account
 *   --per-symbol=1,2,3          open positions per market
 *   --per-scanner=4,6           open positions per scanner
 *   --cooldown-min=60,180       minutes a market waits after a stop
 *   --burst-sec=0,120           one entry per side per window
 *   --same-side=4,6             study rule: open positions pointing the same way
 *   --per-symbol-side=1         study rule: open positions per market pointing the same way
 *   --burst-max=2,3             study rule: entries per side the burst window allows (the engine: 1)
 *   --burst-same-market=1       study rule: the burst window lets in an entry on a market a same-side entry was just taken on
 *   --combo=a:v+b:v,...         one row changing several rules at once (e.g. cooldown-min:0+burst-sec:0)
 *   --splits=3                  the difference from the first row in each equal part of the window (default 3)
 *   --stop-r=-0.9               the R at or below which a closed trade starts the stop cooldown
 *   --json=OUT.json             also write the rows
 *
 * Results are in R at equal risk a trade. Trades are replayed over the span every timeframe covers. Read-only.
 */
import fs from 'node:fs';
import { ConfigStore } from '../config.ts';
import { replayAccount, rulesFromConfig, commonWindow, pairedByDay, STOP_R, type ReplayResult, type ReplayRules, type ReplayTrade } from '../analytics/accountReplay.ts';

const args = process.argv.slice(2);
const files = args.filter(a => !a.startsWith('--'));
const opt = (k: string) => args.find(a => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const list = (k: string) => opt(k)?.split(',').filter(Boolean) ?? [];
if (!files.length) { console.error('usage: accountReplay.ts SCREEN.jsonl [MORE.jsonl ...] [--policy=current] [--policy-for=id:name] [--max-total=8,12] ... (see the file header)'); process.exit(2); }

const policyFor = new Map(list('policy-for').map(x => { const i = x.lastIndexOf(':'); return [x.slice(0, i), x.slice(i + 1)] as const; }));
const skip = new Set(list('skip'));
const rows: any[] = [];
for (const file of files) for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  try { const r = JSON.parse(line); if (r.policies && !skip.has(r.scannerId)) rows.push(r); } catch { /* a line cut by an interrupted run */ }
}

function tradesOf(policy: string): { trades: ReplayTrade[]; cells: number; missing: number } {
  const trades: ReplayTrade[] = []; let cells = 0, missing = 0;
  for (const r of rows) {
    const v = r.policies[policyFor.get(r.scannerId) ?? policy];
    if (!v) { missing++; continue; }
    if (!v.trades) continue;
    if (!Array.isArray(v.list)) { missing++; continue; }
    cells++;
    for (const [entryAt, exitAt, side, R] of v.list) trades.push({ scannerId: r.scannerId, symbol: r.symbol, tf: r.tf, entryAt, exitAt: Math.max(exitAt, entryAt), side, r: R });
  }
  return { trades, cells, missing };
}

const base = rulesFromConfig(new ConfigStore().get());
const vary: Array<[flag: string, label: (v: number) => string, set: (v: number) => Partial<ReplayRules>]> = [
  ['max-total', v => `${v} open`, v => ({ maxTotal: v })],
  ['per-symbol', v => `${v} per market`, v => ({ maxPerSymbol: v })],
  ['per-scanner', v => `${v} per scanner`, v => ({ maxPerScanner: v })],
  ['cooldown-min', v => `${v} min stop cooldown`, v => ({ reentryCooldownMs: v * 60_000 })],
  ['burst-sec', v => `${v} s burst window`, v => ({ burstWindowMs: v * 1000 })],
  ['same-side', v => `max ${v} the same way`, v => ({ maxSameSide: v })],
  ['per-symbol-side', v => `max ${v} the same way per market`, v => ({ maxPerSymbolSide: v })],
  ['burst-max', v => `burst allows ${v} per side`, v => ({ burstMax: v })],
  ['burst-same-market', v => v ? 'burst lets same-market agreement in' : 'burst refuses same-market agreement', v => ({ burstSameMarketFree: v > 0 })],
];
const variants: Array<{ name: string; rules: ReplayRules }> = [{ name: `as configured: ${base.maxTotal} open, ${base.maxPerSymbol} per market`, rules: base }];
for (const [flag, label, set] of vary) for (const raw of list(flag)) { const v = Number(raw); if (Number.isFinite(v)) variants.push({ name: label(v), rules: { ...base, ...set(v) } }); }
for (const combo of list('combo')) {
  let rules = { ...base }; const names: string[] = [];
  for (const part of combo.split('+')) { const [flag, raw] = part.split(':'); const f = vary.find(x => x[0] === flag), v = Number(raw); if (!f || !Number.isFinite(v)) { console.error(`--combo: unknown rule or value in "${part}"`); process.exit(2); } rules = { ...rules, ...f[2](v) }; names.push(f[1](v)); }
  variants.push({ name: names.join(' + '), rules });
}
const splits = Math.max(1, Number(opt('splits') ?? 3)), stopR = Number(opt('stop-r') ?? STOP_R);

const pad = (v: string | number, n: number) => String(v).padStart(n);
const out: Array<{ policy: string; rule: string } & Omit<ReplayResult, 'trades' | 'dayR' | 'refusedTrades'>> = [];
const policies = list('policies').length ? list('policies') : [opt('policy') ?? 'current'];
for (const policy of policies) {
  const { trades, cells, missing } = tradesOf(policy);
  if (!trades.length) { console.log(`\npolicy ${policy}: no trade lists (screens need TRADES=1${missing ? `; ${missing} cells lack this policy or its list` : ''})`); continue; }
  const window = commonWindow(trades);
  const overrides = [...policyFor].map(([id, p]) => `${id} on ${p}`).join(', ');
  console.log(`\npolicy ${policy}${overrides ? ` (${overrides})` : ''}: ${cells} cells of ${new Set(trades.map(t => `${t.scannerId}|${t.tf}`)).size} scanner-timeframes · ${new Date(window.from).toISOString().slice(0, 10)} to ${new Date(window.to).toISOString().slice(0, 10)}${missing ? ` · ${missing} cells without this policy's trade list` : ''}`);
  console.log('rule                                     trades   /day   total R  R/trade  max DD R  worst day  return/DD  refused: total  market scanner cooldown   burst');
  const results = variants.map(v => ({ v, x: replayAccount(trades, v.rules, window, stopR) }));
  for (const { v, x } of results) {
    const { trades: _t, dayR: _d, refusedTrades: _r, ...row } = x; out.push({ policy, rule: v.name, ...row });
    console.log(`${v.name.slice(0, 40).padEnd(40)} ${pad(x.taken, 6)} ${pad((x.taken / Math.max(x.days, 1e-9)).toFixed(1), 6)} ${pad(x.totalR.toFixed(1), 9)} ${pad(x.perTrade.toFixed(3), 8)} ${pad(x.maxDdR.toFixed(1), 9)} ${pad(x.worstDayR.toFixed(1), 10)} ${pad(Number.isFinite(x.returnOverDd) ? x.returnOverDd.toFixed(2) : '∞', 10)}         ${[x.refused.total, x.refused.symbol, x.refused.scanner, x.refused.cooldown, x.refused.burst].map(n => pad(n, 8)).join('')}`);
  }
  if (results.length < 2) continue;
  // each row against the first: where in the window the difference comes from, and whether it holds day by day
  const day0 = Math.floor(window.from / 86_400_000), span = Math.max(1, Math.floor(window.to / 86_400_000) - day0 + 1);
  const part = (x: ReplayResult) => { const p = Array(splits).fill(0); for (const [d, r] of Object.entries(x.dayR)) p[Math.max(0, Math.min(splits - 1, Math.floor((+d - day0) / span * splits)))] += r; return p as number[]; };
  const basePart = part(results[0].x);
  console.log(`\nagainst the first row                     ΔR total  ${Array.from({ length: splits }, (_, i) => `part ${i + 1}`.padStart(8)).join('')}   days better/worse   t (daily)   max DD Δ`);
  for (const { v, x } of results.slice(1)) {
    const p = part(x), pd = pairedByDay(results[0].x, x);
    console.log(`${v.name.slice(0, 40).padEnd(40)} ${pad((x.totalR - results[0].x.totalR).toFixed(1), 9)}  ${p.map((r, i) => pad((r - basePart[i]).toFixed(1), 8)).join('')}   ${pad(`${pd.better} / ${pd.worse}`, 17)}   ${pad(pd.t.toFixed(2), 9)}   ${pad((x.maxDdR - results[0].x.maxDdR).toFixed(1), 8)}`);
  }
  const b = results[0].x, mean = (r: number, n: number) => n ? (r / n).toFixed(3) : '—';
  console.log(`\nwhat the first row's rules refused, at each trade's own backtest R: cooldown ${b.refused.cooldown} trades ${b.refusedR.cooldown.toFixed(1)}R (${mean(b.refusedR.cooldown, b.refused.cooldown)} each) · burst ${b.refused.burst} trades ${b.refusedR.burst.toFixed(1)}R (${mean(b.refusedR.burst, b.refused.burst)} each) · caps ${b.refused.total + b.refused.symbol + b.refused.scanner} trades ${(b.refusedR.total + b.refusedR.symbol + b.refusedR.scanner).toFixed(1)}R · taken ${b.taken} at ${b.perTrade.toFixed(3)} each`);
}
if (opt('json')) fs.writeFileSync(opt('json')!, JSON.stringify(out, null, 2));
