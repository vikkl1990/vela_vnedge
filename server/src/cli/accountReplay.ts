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
 *   --json=OUT.json             also write the rows
 *
 * Results are in R at equal risk a trade. Trades are replayed over the span every timeframe covers. Read-only.
 */
import fs from 'node:fs';
import { ConfigStore } from '../config.ts';
import { replayAccount, rulesFromConfig, commonWindow, type ReplayResult, type ReplayRules, type ReplayTrade } from '../analytics/accountReplay.ts';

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
];
const variants: Array<{ name: string; rules: ReplayRules }> = [{ name: `as configured: ${base.maxTotal} open, ${base.maxPerSymbol} per market`, rules: base }];
for (const [flag, label, set] of vary) for (const raw of list(flag)) { const v = Number(raw); if (Number.isFinite(v)) variants.push({ name: label(v), rules: { ...base, ...set(v) } }); }

const out: Array<{ policy: string; rule: string } & ReplayResult> = [];
const policies = list('policies').length ? list('policies') : [opt('policy') ?? 'current'];
for (const policy of policies) {
  const { trades, cells, missing } = tradesOf(policy);
  if (!trades.length) { console.log(`\npolicy ${policy}: no trade lists (screens need TRADES=1${missing ? `; ${missing} cells lack this policy or its list` : ''})`); continue; }
  const window = commonWindow(trades);
  const overrides = [...policyFor].map(([id, p]) => `${id} on ${p}`).join(', ');
  console.log(`\npolicy ${policy}${overrides ? ` (${overrides})` : ''}: ${cells} cells of ${new Set(trades.map(t => `${t.scannerId}|${t.tf}`)).size} scanner-timeframes · ${new Date(window.from).toISOString().slice(0, 10)} to ${new Date(window.to).toISOString().slice(0, 10)}${missing ? ` · ${missing} cells without this policy's trade list` : ''}`);
  console.log('rule                                     trades   /day   total R  R/trade  max DD R  worst day  return/DD  refused: total  market scanner   burst cooldown');
  for (const v of variants) {
    const x = replayAccount(trades, v.rules, window);
    out.push({ policy, rule: v.name, ...x });
    console.log(`${v.name.slice(0, 40).padEnd(40)} ${String(x.taken).padStart(6)} ${(x.taken / Math.max(x.days, 1e-9)).toFixed(1).padStart(6)} ${x.totalR.toFixed(1).padStart(9)} ${x.perTrade.toFixed(3).padStart(8)} ${x.maxDdR.toFixed(1).padStart(9)} ${x.worstDayR.toFixed(1).padStart(10)} ${(Number.isFinite(x.returnOverDd) ? x.returnOverDd.toFixed(2) : '∞').padStart(10)}         ${[x.refused.total, x.refused.symbol, x.refused.scanner, x.refused.burst, x.refused.cooldown].map(n => String(n).padStart(8)).join('')}`);
  }
}
if (opt('json')) fs.writeFileSync(opt('json')!, JSON.stringify(out, null, 2));
