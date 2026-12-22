// Run the actual Vela Pine workers. Closed-bar compatibility is separate from execution authority.
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { ScannerRegistry } from '../server/src/scanners/registry.ts';
import { installEthPaperSources } from '../server/src/scanners/ethPaperSources.ts';
import { PinePool } from '../server/src/pine/pool.ts';
import { extractEvents } from '../server/src/scanners/extractor.ts';
import { readingOf } from '../server/src/scanners/reading.ts';
import { applyRules } from '../server/src/scanners/rules.ts';
import { csv } from './eth-combined-report.mjs';
import { pins } from './eth-author-library.mjs';
import { willyContract } from '../shared/willyContracts.ts';
const [dir, out, until] = process.argv.slice(2);
const cutoff = until ? Number(until) : Infinity;
assert(cutoff > 0);
const reg = new ScannerRegistry(),
  all = reg.all();
installEthPaperSources(all);
const ids = new Set(pins.map((x) => x.id));
assert(pins.every((x) => reg.get(x.id)?.pub === x.pub));
const scripts = all.filter(
  (x) =>
    ids.has(x.id) ||
    (!x.variantOf && ['WillyAlgoTrader', 'Zeiierman'].includes(x.author)) ||
    (x.variantOf && willyContract(x.id)),
);
const spec = JSON.parse(readFileSync(new URL('../scripts/specs.json', import.meta.url)));
const frames = ['1m', '3m', '5m', '15m', '30m'];
const raw = gunzipSync(readFileSync(join(dir, 'candles.gz')))
  .toString()
  .trim()
  .split('\n')
  .map((x) => JSON.parse(x));
const input = new Map();
for (const tf of frames) {
  const ms = parseInt(tf) * 60000,
    bars = new Map();
  for (const e of raw) {
    const { bar: b } = e.payload;
    if (
      e.kind === 'candle_closed' &&
      e.source === 'execution-candles' &&
      e.payload.historical === false &&
      e.symbol === 'ETHUSD' &&
      e.payload.tf === tf &&
      b.time + ms <= e.receivedAt &&
      e.receivedAt < cutoff &&
      !bars.has(b.time)
    )
      bars.set(b.time, b);
  }
  const sorted = [...bars.values()].sort((a, b) => a.time - b.time);
  assert(sorted.length >= 50);
  input.set(tf, sorted.slice(-500));
}
const pool = new PinePool(2, 15000),
  results = [],
  log = join(dir, 'vela-output.jsonl');
writeFileSync(log, '');
const plan = scripts
  .sort((a, b) => Number(ids.has(b.id)) - Number(ids.has(a.id)))
  .flatMap((s) => frames.map((tf) => ({ s, tf })));
console.log(
  scripts.length,
  plan.length,
  [...input.values()].map((x) => x.length),
);
async function run() {
  while (plan.length) {
    const { s, tf } = plan.shift(),
      bars = input.get(tf);
    const args = spec[s.id] ?? {};
    const reading = readingOf(args, s.id, parseInt(tf) * 60000, s.patched, s.variantOf);
    const row = {
      author: s.author,
      scanner: s.id,
      tf,
      publication: willyContract(s.id)?.publication ?? s.url?.match(/\/script\/(\w+)-/)?.[1],
      bars: bars.length,
      status: 'held',
      error: null,
      alerts: null,
      shapes: null,
      plots: null,
      warnings: null,
      context: null,
      long: null,
      short: null,
      exits: null,
    };
    if (s.status !== 'ok' || s.id.includes('machine-learning-rsi')) row.error = s.reason ?? 'Held by policy';
    else
      try {
        const r = await pool.run({
          scannerId: s.id,
          source: s.patched,
          symbol: 'ETHUSD',
          tf,
          tickSize: 0.05,
          bars,
          tailBars: 'all',
          plotTail: bars.length,
          inputs: args.inputs,
          timezone: args.timezone,
        });
        row.status = r.ok ? 'ran' : 'error';
        row.error = r.error ?? null;
        if (r.ok) {
          const derived = applyRules({
            scannerId: s.id,
            bars,
            alerts: r.alerts,
            shapes: r.shapes,
            labels: r.labels,
            plots: r.plots,
            mode: 'backtest',
            ...reading.rule,
          });
          const events = extractEvents(r.alerts, r.shapes, { ...reading.extract, derived, drawn: r.labels });
          Object.assign(row, {
            alerts: r.alerts.length,
            shapes: r.shapes.length,
            plots: r.plots.length,
            warnings: r.warnings,
            context: events.filter((e) => e.kind === 'info').length,
            long: events.filter((e) => e.kind === 'entry' && e.side === 'long').length,
            short: events.filter((e) => e.kind === 'entry' && e.side === 'short').length,
            exits: events.filter((e) => e.kind === 'exit').length,
          });
          appendFileSync(
            log,
            JSON.stringify({ row, alerts: r.alerts, shapes: r.shapes, events, warnings: r.dataWarnings }) +
              '\n',
          );
        }
      } catch (e) {
        row.status = 'error';
        row.error = e.message;
      }
    results.push(row);
    if (results.length % 100 === 0)
      console.log(results.length, results.filter((x) => x.status === 'ran').length);
  }
}
try {
  await Promise.all([run(), run()]);
} finally {
  await pool.stop();
}
csv(
  join(out, 'vela-runs.csv'),
  results.sort((a, b) => a.scanner.localeCompare(b.scanner) || parseInt(a.tf) - parseInt(b.tf)),
);
console.log(results.length, results.filter((x) => x.status === 'ran').length);
