// The setup watcher (decision 387): every few minutes, refresh prices, ask the live rules for setups,
// and bring the ledger up to date. Record-only: it reads public candles and writes one file.
//
//   node research/lab/watch.mjs            LAB_DIR=data/lab  LAB_OFFLINE=1
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { aggregate, market } from './engine.mjs';
import { prices, rules } from './run.mjs';
import { ledgerSummary, updateLedger } from './setups.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(here, '../..', process.env.LAB_DIR ?? 'data/lab');

export async function watch(now = Math.floor(Date.now() / 1000)) {
  fs.mkdirSync(dir, { recursive: true });
  const data = await prices(path.join(dir, 'eth1m.csv'), now, process.env.LAB_OFFLINE === '1');
  if (data.rows.length < 100_000)
    throw new Error(`only ${data.rows.length} bars held: ${data.error ?? 'no data'}`);
  const m = market(data.rows),
    frames = new Map();
  // Only bars whose period has fully passed: a setup must not be read off a bar still forming.
  const ctx = {
    m1: data.rows,
    frame: (minutes) =>
      frames.get(minutes) ??
      frames.set(minutes, aggregate(data.rows, minutes, minutes >= 60 ? 0.9 : 1, m.last + 60)).get(minutes),
  };
  const live = (await rules()).map((r) => r.rule).filter((r) => r.live);
  const file = path.join(dir, 'setups.json');
  const before = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  const ledger = { ...updateLedger(before, live, ctx, m, now), priceError: data.error ?? null };
  // Written whole and renamed, so a reader never sees half a file.
  fs.writeFileSync(file + '.tmp', JSON.stringify(ledger, null, 1));
  fs.renameSync(file + '.tmp', file);
  return ledger;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const ledger = await watch();
  console.log(
    JSON.stringify({
      goLive: ledger.goLive,
      lastBar: ledger.lastBar,
      priceError: ledger.priceError,
      ...ledgerSummary(ledger),
    }),
  );
}
