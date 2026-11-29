/**
 * Extend the candle archive backwards (decision 350), so the live cells can be tested on a period no screen saw.
 *
 *   node src/cli/archiveBackfill.ts SYMBOLS [TF=5m] [DAYS=300]
 *
 * For each market: from its oldest archived bar back to DAYS before now, stopping at the market's listing. Bars
 * already archived are kept, so an interrupted run resumes. Safe beside the running server (the archive is its own
 * SQLite file in WAL mode; the server only appends new bars). Prints the coverage afterwards.
 */
import path from 'node:path';
import { DATA_DIR } from '../config.ts';
import { DeltaRest } from '../delta/rest.ts';
import { CandleArchive } from '../data/candleArchive.ts';

const [symArg, tf = '5m', daysArg = '300'] = process.argv.slice(2);
if (!symArg) { console.error('usage: archiveBackfill.ts SYMBOLS [TF=5m] [DAYS=300]'); process.exit(2); }
const rest = new DeltaRest();
const archive = new CandleArchive(path.join(DATA_DIR, 'archive.db'), { fetch: (symbol, r, a, b) => rest.candles(symbol, r, a, b, 12_000), pauseMs: 250 });
const day = (ms: number | null) => ms === null ? '—' : new Date(ms).toISOString().slice(0, 10);
const symbols = symArg.split(',');
await archive.backfill(symbols, tf, Number(daysArg), r => console.log(`${r.symbol.padEnd(13)} ${tf}  +${String(r.added).padStart(6)} bars  ${day(r.from)} to ${day(r.to)}${r.error ? `  ERROR ${r.error}` : ''}`));
console.log('\ncoverage');
for (const c of archive.coverage().filter(c => c.tf === tf && symbols.includes(c.symbol))) console.log(`${c.symbol.padEnd(13)} ${tf}  ${String(c.bars).padStart(6)} bars  ${day(c.from)} to ${day(c.to)}  (${Math.round((c.to - c.from) / 86_400_000)} days)`);
archive.close();
