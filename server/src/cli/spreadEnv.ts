/**
 * Print each market's bid/ask spread as the live account has paid it, in the form paperScreen.ts reads:
 *
 *   SPREADS=$(node src/cli/spreadEnv.ts [--days=14] [--min=5])  node src/cli/paperScreen.ts ...
 *
 * Source: the cost rule's own refusals ("0.32% stop vs 0.24% round-trip cost"), which carry the round trip the
 * engine priced at that signal. A market's spread is its median round trip less the fee-only round trip, taken as
 * the lowest median of any market (BTC and ETH cross a book with no measurable spread). Markets with fewer than
 * --min refusals in the last --days days are left out, so the screen charges them no spread: check the list.
 * Read-only.
 */
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR } from '../config.ts';

const opt = (k: string) => process.argv.slice(2).find(a => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const days = Number(opt('days') ?? 14), min = Number(opt('min') ?? 5);
const db = new DatabaseSync(path.join(DATA_DIR, 'vnedge.db'), { readOnly: true });
const rows = db.prepare(`SELECT symbol, action FROM signals WHERE kind='entry' AND at >= ? AND action LIKE 'rejected:stop too tight%'`).all(Date.now() - days * 86_400_000) as Array<{ symbol: string; action: string }>;
db.close();
const by = new Map<string, number[]>();
for (const r of rows) { const m = /vs ([\d.]+)% round-trip/.exec(r.action); if (m) (by.get(r.symbol) ?? by.set(r.symbol, []).get(r.symbol)!).push(Number(m[1])); }
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const kept = [...by].filter(([, xs]) => xs.length >= min);
if (!kept.length) { console.error(`no market has ${min}+ cost-rule refusals in the last ${days} days`); process.exit(1); }
const feeOnly = Math.min(...kept.map(([, xs]) => median(xs)));
console.log(kept.map(([s, xs]) => `${s}:${Math.max(0, median(xs) - feeOnly).toFixed(3)}`).join(','));
