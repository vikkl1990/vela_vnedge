/** Explicit research only. Never writes the journal, allocations, policies or promotion evidence. */
import fs from 'node:fs';
import { resolve } from 'node:path';
import { CandleArchiveStore } from '../research/archive/store.ts';
import { evaluateArchive } from '../research/archive/evaluate.ts';
import { ScannerRegistry } from '../scanners/registry.ts';
import { ConfigStore } from '../config.ts';
import { DeltaRest, marketSpec } from '../delta/rest.ts';
import { PinePool } from '../pine/pool.ts';
const [file, id, symbol, tf, ...dates] = process.argv.slice(2);
if (!file || !id || !symbol || !tf || dates.length < 4 || dates.length % 2)
  throw Error(
    'usage: node src/cli/archive-oos.ts ARCHIVE SCANNER SYMBOL TF FROM1 TO1 FROM2 TO2 [...] (ISO UTC dates; end exclusive)',
  );
const scanner = new ScannerRegistry().get(id);
if (!scanner || scanner.status !== 'ok') throw Error('scanner unavailable');
const periods = [];
for (let i = 0; i < dates.length; i += 2)
  periods.push({ from: Date.parse(dates[i]), to: Date.parse(dates[i + 1]) });
const cfg = new ConfigStore().get(),
  rest = new DeltaRest(),
  product = await rest.product(symbol);
if (!product) throw Error('market unavailable');
const store = new CandleArchiveStore(resolve(file), true),
  pool = new PinePool(1, 180000);
try {
  const result = await evaluateArchive(store, scanner, cfg, symbol, tf, marketSpec(product), periods, (job) =>
    pool.run(job, { priority: 'background' }),
  );
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
} finally {
  store.close();
  await pool.stop();
}
