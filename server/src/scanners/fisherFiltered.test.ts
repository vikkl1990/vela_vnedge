import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { extractEvents } from './extractor.ts';
import { FISHER_FILTERED, FISHER_UPDATED, sourcePinError, sourceReaderConfigError } from './sourceReaders.ts';
import { DEFAULT_CONFIG, loadSpecs } from '../config.ts';
import { ScannerRegistry } from './registry.ts';
import { readingOf } from './reading.ts';
import { strategyIdentity } from './identity.ts';
import { PinePool } from '../pine/pool.ts';
import type { WorkerAlert } from '../pine/worker.ts';
const T = 1_800_000_000_000;
const condition = (title: string, time = T): WorkerAlert => ({
  type: 'alertcondition',
  title,
  message: 'Oscillator at -2.5; not an execution price',
  time,
  barIndex: 10,
});
const read = (alerts: WorkerAlert[], opts = {}) =>
  extractEvents(alerts, [], {
    scannerId: FISHER_FILTERED,
    reader: 2,
    ...opts,
  });
test('Fisher filtered reader accepts exact confirmed cross conditions, never contextual or unknown entries', () => {
  const e = read([
    condition('Fisher Buy Cross'),
    condition('Fisher Sell Cross'),
    condition('Regular Bullish Divergence'),
    condition('Hidden Bearish Divergence'),
    condition('Fisher Cross Up'),
    condition('Buy'),
    { ...condition('Fisher Buy Cross'), type: 'alert', time: T + 1 },
  ]);
  assert.deepEqual(
    e.map((x) => [x.kind, x.side, x.barTime]),
    [
      ['entry', 'long', T],
      ['entry', 'short', T],
      ['info', undefined, T],
      ['info', undefined, T],
    ],
  );
  assert.deepEqual(
    extractEvents([], [{ title: 'Buy Cross Signal', times: [T] }], {
      scannerId: FISHER_FILTERED,
      reader: 2,
      drawn: [{ time: T - 5 * 900000, createdAt: T, y: -2.5, text: 'Bull', barIndex: 5 }],
    }),
    [],
  );
  for (const x of e) {
    assert.equal(x.price, undefined);
    assert.equal(x.sl, undefined);
    assert.deepEqual(x.tp, []);
  }
});
test('Fisher filtered reader enforces receipt window, de-duplication and entry allow-lists', () => {
  const a = condition('Fisher Buy Cross');
  assert.equal(read([a, a]).length, 1);
  assert.equal(read([a], { sinceBarTime: T + 1 }).length, 0);
  assert.equal(read([a], { sources: ['shape'] }).length, 0);
  assert.equal(read([a], { sides: { 'fisher buy cross': 'none' } }).length, 0);
  assert.equal(read([a], { labels: ['Fisher Sell'] }).length, 0);
  assert.equal(read([condition('Fisher Buy Cross', NaN), condition('Fisher Buy Cross', 0)]).length, 0);
  assert.equal(read([a], { reader: 1 }).length, 0);
});
test('Fisher filtered identity is opt-in, pinned and cannot inherit another reading record', () => {
  const reg = new ScannerRegistry(),
    specs = loadSpecs(),
    sc = specs[FISHER_FILTERED];
  assert.equal(sc.enabled, false);
  assert.equal(sourceReaderConfigError(FISHER_FILTERED, sc), null);
  for (const patch of [
    { reader: 1 },
    { invert: true },
    { entryProtection: 'native' },
    { exitMode: 'script' },
    { sources: ['shape'] },
  ])
    assert.ok(sourceReaderConfigError(FISHER_FILTERED, { ...sc, ...patch } as typeof sc));
  assert.equal(sourcePinError(FISHER_FILTERED, reg.get(FISHER_FILTERED)!.source), null);
  assert.ok(sourcePinError(FISHER_FILTERED, reg.get(FISHER_FILTERED)!.source + '\n'));
  assert.notEqual(
    strategyIdentity(
      reg.get(FISHER_FILTERED)!.patched,
      {
        ...DEFAULT_CONFIG,
        scanners: Object.fromEntries(
          Object.entries(specs).map(([id, spec]) => [
            id,
            { enabled: false, symbols: null, timeframes: null, exitMode: 'both' as const, ...spec },
          ]),
        ),
      },
      FISHER_FILTERED,
    ),
    strategyIdentity(
      reg.get(FISHER_UPDATED)!.patched,
      {
        ...DEFAULT_CONFIG,
        scanners: Object.fromEntries(
          Object.entries(specs).map(([id, spec]) => [
            id,
            { enabled: false, symbols: null, timeframes: null, exitMode: 'both' as const, ...spec },
          ]),
        ),
      },
      FISHER_UPDATED,
    ),
  );
});
test(
  'actual author filtered crosses reduce density without invented prices or backdated entries; prefixes agree',
  { timeout: 90000 },
  async (t) => {
    const bars = JSON.parse(
      fs.readFileSync(
        new URL('../../test/fixtures/markittick-eth-15m-20261114.json', import.meta.url),
        'utf8',
      ),
    );
    const registry = new ScannerRegistry(),
      pool = new PinePool(1, 30000),
      counts: Record<string, number> = {};
    t.after(() => pool.stop());
    let candidateEntries: unknown[] = [];
    for (const id of ['fisher-transform-of-williams-r-divergence', FISHER_FILTERED, FISHER_UPDATED]) {
      const s = registry.get(id)!,
        opts = readingOf(loadSpecs()[id], id, 900000, s.patched);
      const run = (b: typeof bars) =>
        pool.run({
          scannerId: id,
          source: s.patched,
          symbol: 'ETHUSD',
          tf: '15m',
          tickSize: 0.05,
          bars: b,
          tailBars: 'all',
          plotTail: 0,
        });
      const r = await run(bars);
      assert.ok(r.ok, r.error);
      const all = extractEvents(r.alerts, r.shapes, { ...opts.extract, drawn: r.labels });
      const entries = all.filter((e) => e.kind === 'entry');
      counts[id] = entries.length;
      if (id === FISHER_FILTERED) {
        candidateEntries = entries;
        for (const e of entries) {
          assert.equal(e.price, undefined);
          assert.equal(e.sl, undefined);
          assert.deepEqual(e.tp, []);
        }
        for (const end of [500, 800]) {
          const r = await run(bars.slice(0, end));
          assert.ok(r.ok, r.error);
          assert.deepEqual(
            extractEvents(r.alerts, r.shapes, { ...opts.extract, drawn: r.labels }),
            all.filter((e) => e.barIndex < end),
          );
        }
      }
      if (id === FISHER_UPDATED)
        assert.deepEqual(
          entries.map((e) => [e.barTime, e.side]),
          (candidateEntries as typeof entries).map((e) => [e.barTime, e.side]),
        );
    }
    assert.ok(counts['fisher-transform-of-williams-r-divergence'] / bars.length > 0.1);
    assert.ok(counts[FISHER_FILTERED] > 0 && counts[FISHER_FILTERED] / bars.length < 0.1);
    t.diagnostic(JSON.stringify(counts));
  },
);
