import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { verifiedSource, pins } from './eth-author-library.mjs';
import { WILLY_CONTRACTS } from '../shared/willyContracts.ts';
import { willyDirections } from '../shared/willyDirections.ts';
import { extractEvents } from '../server/src/scanners/extractor.ts';
import { applyPatches } from '../server/src/pine/patches.ts';
import { candleIndex, windowAt, patterns, splitRun, outcome } from './eth-playbook.mjs';

test('all roles have directional notes, all private imports start disabled and research cannot trigger a close', () => {
  const spec = JSON.parse(readFileSync(new URL('../scripts/specs.json', import.meta.url)));
  for (const c of WILLY_CONTRACTS) {
    assert.equal(willyDirections(c).length, 2);
    assert(willyDirections(c).every((x) => x.length > 0));
  }
  assert.equal(new Set(pins.map((p) => p.publication)).size, 14);
  for (const p of pins) {
    const config = spec[p.id];
    assert.equal(config.enabled, false);
    if (['ict-structure-engine', 'harmonic-gartley-engine'].includes(p.id)) {
      assert.equal(config.reader, 3);
      continue;
    }
    for (const message of [
      'SL HIT | Entry: 1500 | SL: 1480',
      JSON.stringify({ action: 'sell', price: 100, sl: 104, tp1: 99, tp2: 98, tp3: 97 }),
    ]) {
      const events = extractEvents([{ message, time: 1, barIndex: 1, type: 'alert' }], [], {
        scannerId: p.id,
      });
      assert.equal(events.length, 1);
      assert.equal(events[0].kind, 'info');
    }
  }
});
test('source pin rejects a replaced revision, digest or access type', () => {
  const source = '//@version=5\nindicator("Test")\nplot(close)\n' + '//example\n'.repeat(200);
  const p = { ...pins[0], sha256: createHash('sha256').update(source).digest('hex') };
  const body = { scriptAccess: 'open_no_auth', source, version: p.version };
  assert.equal(verifiedSource(p, body), source);
  for (const delta of [{ scriptAccess: 'private' }, { version: 'unexpected' }, { source: source + '\n' }])
    assert.throws(() => verifiedSource(p, { ...body, ...delta }));
});
test('only reviewed drawing series use the typed handle and the shift is evaluated once', () => {
  const line = '    candle.wickH.shift().delete()';
  assert.equal(applyPatches(line, 'tG4HXiE1-test.pine').source, '    line.delete(candle.wickH.shift())');
  assert.equal(applyPatches(line, 'other.pine').source, line);
});
const raw = Array.from({ length: 35 }, (_, i) => ({
  kind: 'candle_closed',
  source: 'execution-candles',
  symbol: 'ETHUSD',
  receivedAt: 60000 * (i + 1) + 10,
  payload: {
    tf: '1m',
    historical: false,
    bar: { time: i * 60000, low: 99, open: 100, close: 101, high: 102 },
  },
}));
test('entry tags use the first sealed receipt and cannot see later corrections or jump gaps', () => {
  const at = raw.at(-1).receivedAt;
  const correction = structuredClone(raw.at(-1));
  correction.receivedAt += 20;
  correction.payload.bar.low = 90;
  const idx = candleIndex([correction, ...raw]);
  assert.equal(windowAt(idx, '1m', 34 * 60000, at), undefined);
  assert.equal(windowAt(idx, '1m', 34 * 60000, at + 30).at(-1).low, 99);
  idx.delete('1m/60000');
  assert.equal(windowAt(idx, '1m', 34 * 60000, at + 30), undefined);
});
test('mirrored sweeps, breakouts and integer scale-outs preserve the original side and lot budget', () => {
  const bars = raw.map((e) => ({ ...e.payload.bar }));
  Object.assign(bars.at(-1), { low: 97, close: 101 });
  const reflect = (x) => 200 - x;
  const mirrored = bars.map((b) => ({
    open: reflect(b.open),
    close: reflect(b.close),
    low: reflect(b.high),
    high: reflect(b.low),
  }));
  const long = patterns(bars, 'long', 101),
    short = patterns(mirrored, 'short', 99);
  assert(long.sweepReclaim && short.sweepReclaim);
  assert.equal(long.referenceStop, reflect(short.referenceStop));
  Object.assign(bars.at(-2), { high: 105, close: 104 });
  Object.assign(bars.at(-1), { low: 100, open: 102, close: 103, high: 104 });
  assert(patterns(bars, 'long', 103).breakRetest);
  const r = splitRun({}, { qty: 17 });
  assert.deepEqual([...r.remaining, r.runner], [6, 6, 5]);
  assert.equal(outcome([]).splitNet, null);
});
