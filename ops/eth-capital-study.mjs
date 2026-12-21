// Compare overlapping allocations at the entry clock. No simulated proceeds on rejected signals.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { IndicatorTape } from '../server/src/research/ethIndicators.ts';
import { overlap } from '../server/src/research/ethCapital.ts';
import { analyze, measure, windowData } from './paper-desk-study.mjs';
import { csv } from './eth-combined-report.mjs';

// Research only. Never change a sealed review or replace a valid observation.
// Same-millisecond receipts are not known to have preceded the decision.
export function reconstruct(list, events) {
  const tape = new IndicatorTape(),
    frames = events
      .filter(
        (e) =>
          e.kind === 'candle_closed' &&
          e.source === 'execution-candles' &&
          e.symbol === 'ETHUSD' &&
          e.receivedAt === e.payload?.receivedAt &&
          Number.isSafeInteger(e.receivedAt),
      )
      .sort((a, b) => a.receivedAt - b.receivedAt);
  let i = 0;
  return new Map(
    list
      .toSorted((a, b) => a.at - b.at)
      .map((c) => {
        while (i < frames.length && frames[i].receivedAt < c.at) tape.push(frames[i++].payload);
        const v = JSON.parse(c.snapshot),
          old = v.review.indicators;
        if (old && !old.signal?.seeded && !old.context?.seeded) return [c.id, c];
        const next = tape.setup(c.tf, c.side, c.at);
        if (!next) return [c.id, c];
        v.review.indicators = next;
        return [c.id, { ...c, snapshot: JSON.stringify(v) }];
      }),
  );
}

export function compare(rows, ledger, rule) {
  const omitted = new Set(),
    entries = new Map(ledger.map((x) => [x.id, x]));
  assert.equal(entries.size, ledger.length);
  return rows
    .toSorted((a, b) => a.at - b.at || a.id - b.id)
    .map((r) => {
      const p = entries.get(r.id);
      assert(
        p &&
          p.scannerId === r.scanner &&
          p.tf === r.tf &&
          p.side === r.side &&
          p.entry_at === r.entryAt &&
          r.at <= r.entryAt,
      );
      const held = ledger.filter(
        (x) => !omitted.has(x.id) && x.entry_at < r.at && (x.exit_at == null || x.exit_at >= r.at),
      );
      const e = overlap(p, held);
      // Reserve a new duplicate only when it has a complete, weak score. Unknown signals remain unchanged.
      const withheld =
        r.points != null &&
        r.points < 3 &&
        (rule === 'broad' ||
          (rule === 'frame' && e.sameFrame >= 2) ||
          (rule === 'scanner' && e.sameScanner >= 1));
      if (withheld) omitted.add(r.id);
      return { ...r, ...e, withheld, reserve: withheld ? 0 : r.actual };
    });
}

if (import.meta.main) {
  const [dir, callsFile, bars, positions, ...inputs] = process.argv.slice(2);
  assert(inputs.length === 4);
  const list = JSON.parse(readFileSync(callsFile)),
    calls = new Map(list.map((c) => [c.id, c]));
  assert.equal(calls.size, list.length);
  const expanded = reconstruct(
    list,
    gunzipSync(readFileSync(bars))
      .toString()
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l)),
  );
  const ledger = JSON.parse(readFileSync(positions));
  const runs = [windowData(...inputs.slice(0, 2)), windowData(...inputs.slice(2))];
  assert(runs[0].data.cutoff <= runs[1].data.start);
  const results = [],
    details = [];
  for (const [source, m] of [
    ['recorded', calls],
    ['research', expanded],
  ]) {
    const cases = runs.flatMap(({ data, replay }, index) => {
      const byId = new Map(data.positions.map((p) => [p.id, p]));
      return analyze({ data, replay }, m).rows.map((r) => {
        const id = byId.get(r.id).signal_id;
        assert(ledger.find((x) => x.id === r.id)?.signal_id === id);
        return { ...r, window: index ? 'later' : 'first', at: m.get(id)?.at ?? r.entryAt };
      });
    });
    assert.equal(new Set(cases.map((x) => x.id)).size, cases.length);
    for (const rule of ['scanner-only', 'broad', 'frame', 'scanner']) {
      const series = compare(cases, ledger, rule);
      for (const window of ['first', 'later', 'both']) {
        const subset = series.filter((r) => window === 'both' || r.window === window);
        const groups = new Map([['All', subset]]);
        for (const [scanner, tf] of runs[0].data.assigned)
          groups.set(
            scanner + ' / ' + tf,
            subset.filter((x) => x.tf === tf && x.scanner === scanner),
          );
        for (const tf of ['1m', '3m', '5m', '15m', '30m'])
          groups.set(
            tf,
            subset.filter((x) => x.tf === tf),
          );
        for (const [group, rows] of groups) {
          const metrics = measure(rows, 'reserve');
          results.push({
            source,
            rule,
            window,
            group,
            paired: rows.length,
            scored: rows.filter((r) => r.points != null).length,
            ...metrics,
            fees: rows.reduce((n, r) => n + (r.withheld ? 0 : r.fees), 0),
            missedProfit: rows.reduce((n, r) => n + (r.withheld ? Math.max(0, r.actual) : 0), 0),
          });
        }
      }
      for (const x of series)
        details.push({
          source,
          rule,
          id: x.id,
          at: x.at,
          scanner: x.scanner,
          tf: x.tf,
          side: x.side,
          sameFrame: x.sameFrame,
          sameScanner: x.sameScanner,
          points: x.points,
          actual: x.actual,
          reserve: x.reserve,
          withheld: x.withheld,
        });
    }
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  csv(join(dir, 'allocation.csv'), results);
  csv(join(dir, 'paired.csv'), details);
  const summary = results.filter((x) => x.group === 'All');
  writeFileSync(
    join(dir, 'allocation.json'),
    JSON.stringify(
      {
        promotionEligible: false,
        windows: runs.map((w) => ({
          start: w.data.start,
          through: w.data.cutoff,
          closed: w.data.positions.length,
        })),
        summary,
      },
      null,
      2,
    ),
  );
  for (const x of summary)
    console.log(x.source, x.rule, x.window, x.scored, x.wins, x.closed, x.net.toFixed(3), x.cut);
}
