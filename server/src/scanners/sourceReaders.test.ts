import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PRECISION_NATIVE,
  NEO_NATIVE,
  FISHER_UPDATED,
  SOURCE_PINS,
  sourcePinError,
  sourceReaderConfigError,
  sourceGeometryError,
} from './sourceReaders.ts';
import { extractEvents } from './extractor.ts';
import { DEFAULT_CONFIG, loadSpecs, validateConfig } from '../config.ts';
import { ScannerRegistry } from './registry.ts';
import { strategyIdentity } from './identity.ts';
import { readingLegacy } from './legacy.ts';
const T = 1_800_000_000_000,
  H = 900000,
  tid = `test:DELTA:ETHUSD:15:${T}`;
const member = (event_type = 'entry', patch: Record<string, unknown> = {}) => ({
  event_type,
  trade_id: tid,
  event_id: `${tid}:${T}:${event_type}`,
  direction: 'Long',
  bar_time: T - H,
  time_close: T,
  entry: 100,
  initial_stop: 98,
  stop: 98,
  tp1: 102,
  tp2: 104,
  tp3: 106,
  remaining: 1,
  position_closed: false,
  level_price: 100,
  ...patch,
});
const packet = (events: unknown[], patch: Record<string, unknown> = {}) => ({
  schema_version: 2,
  script_version: '2.3.0',
  execution_model: 'close_entry_old_stop_first_next_bar_trail',
  events,
  ...patch,
});
const alert = (p: unknown, time = T - H) => ({
  type: 'alert' as const,
  time,
  barIndex: 10,
  message: typeof p === 'string' ? p : JSON.stringify(p),
});
const read = (p: unknown, opts: Record<string, unknown> = {}) =>
  extractEvents([alert(p)], [], { scannerId: PRECISION_NATIVE, reader: 2, barMs: H, ...opts });
test('Precision explicit batch entry retains exact native geometry and source trade identity', () => {
  const e = read(packet([member()]))[0];
  assert.equal(e.kind, 'entry');
  assert.equal(e.authorEntryAt, T);
  assert.equal(e.price, 100);
  assert.equal(e.sl, 98);
  assert.deepEqual(e.tp, [102, 104, 106]);
});
test('Precision old close precedes same-bar same-side entry without deduping the new trade', () => {
  const old = tid.replace(String(T), String(T - H));
  const e = read(
    packet([
      member('exit', {
        trade_id: old,
        event_id: `${old}:${T}:exit`,
        remaining: 0,
        position_closed: true,
        exit_reason: 'SL',
      }),
      member(),
    ]),
  );
  assert.deepEqual(
    e.map((e) => [e.kind, e.authorEntryAt]),
    [
      ['exit', T - H],
      ['entry', T],
    ],
  );
  assert.equal(e[0].price, undefined);
});
test('Precision milestones never close a position; only explicit full exit does', () => {
  const e = read(
    packet([
      member('tp1_hit'),
      member('tp2_hit'),
      member('tp3_hit'),
      member('exit', { remaining: 0, position_closed: true, exit_reason: 'TP3' }),
    ]),
  );
  assert.deepEqual(
    e.map((e) => e.kind),
    ['info', 'info', 'info', 'exit'],
  );
  assert.equal(e[3].exitType, 'close');
});
test('Precision stop changes require next-bar timing and tighten the original risk', () => {
  for (const patch of [
    { new_stop: 100, stop: 100, bar_close: 103, stop_effective: 'next_bar' },
    { new_stop: 97, stop: 97, bar_close: 103, stop_effective: 'next_bar' },
    { new_stop: 100, stop: 100, bar_close: 99, stop_effective: 'next_bar' },
    { new_stop: 100, stop: 100, bar_close: 103, stop_effective: 'same_bar' },
  ]) {
    const e = read(packet([member('stop_changed', patch)]));
    assert.equal(e.length, patch.new_stop === 100 && patch.stop_effective === 'next_bar' ? 1 : 0);
    if (e.length) assert.equal(e[0].exitType, 'stop_update');
  }
});
test('Precision rejects unknown schemas, malformed times, stale entry IDs, invalid geometry and non-default partial states', () => {
  for (const p of [
    packet([null]),
    packet([member()], { script_version: '9' }),
    packet([member()], { schema_version: 1 }),
    packet([member('unknown')]),
    packet([member('entry', { time_close: T + 1 })]),
    packet([member('entry', { initial_stop: 101 })]),
    packet([member('entry', { tp2: 101 })]),
    packet([member('entry', { remaining: 0.5 })]),
    packet([member('exit', { remaining: 0.5, position_closed: true })]),
    packet([member('candidate_cancelled')]),
  ])
    assert.equal(read(p).length, 0);
});
test('Precision batch duplicates are deduped and entry filters do not suppress independent closes', () => {
  assert.equal(read(packet([member(), member()])).length, 1);
  const p = packet([member('exit', { remaining: 0, position_closed: true }), member()]);
  for (const opts of [
    { sources: ['shape'] },
    { labels: ['SHORT'] },
    { sides: { 'LONG native entry': 'none' } },
  ])
    assert.deepEqual(
      read(p, opts).map((e) => e.kind),
      ['exit'],
    );
  assert.equal(read(p, { reader: 1 }).length, 0);
  assert.equal(read(p, { invert: true }).length, 0);
});
const neo =
  'market=ETHUSD | signal=long | entry=100 | stop=98 | target=102 | ref=Support_Resistance_Alerts[neo_gallage]';
const rn = (s: string, opts: Record<string, unknown> = {}) =>
  extractEvents([alert(s)], [], { scannerId: NEO_NATIVE, reader: 2, ...opts });
test('IndicatorNeo exact key=value native levels survive market prefix and exponent prices', () => {
  const e = rn(neo)[0];
  assert.equal(e.kind, 'entry');
  assert.equal(e.side, 'long');
  assert.equal(e.price, 100);
  assert.equal(e.sl, 98);
  assert.deepEqual(e.tp, [102]);
  assert.equal(rn(neo.replace('entry=100', 'entry=1e2'))[0].price, 100);
  assert.equal(
    rn(
      neo
        .replace('signal=long', 'signal=short')
        .replace('stop=98', 'stop=102')
        .replace('target=102', 'target=98'),
    )[0].side,
    'short',
  );
});
test('IndicatorNeo duplicate keys, unknown reference and missing/inverted/non-numeric geometry cannot fall back to ATR', () => {
  for (const s of [
    neo + ' | entry=101',
    neo.replace('entry=100', 'entry=100junk'),
    neo.replace('stop=98', 'stop=NaN'),
    neo.replace('stop=98', 'stop=101'),
    neo.replace('ref=Support', 'ref=OtherSupport'),
    neo.replace('target=102', 'target=-102'),
    neo.replace('signal=long', 'signal=long-short'),
  ])
    assert.equal(rn(s).length, 0);
});
test('IndicatorNeo uses alerts only and obeys all entry filters', () => {
  for (const opts of [
    { reader: 1 },
    { sources: ['shape'] },
    { labels: ['SHORT'] },
    { invert: true },
    { sides: { 'LONG native breakout': 'short' } },
  ])
    assert.equal(rn(neo, opts).length, 0);
  assert.equal(
    extractEvents(
      [{ ...alert(neo), type: 'alertcondition', title: 'Long entry' }],
      [{ title: 'Long entry', times: [T] }],
      { scannerId: NEO_NATIVE, reader: 2 },
    ).length,
    0,
  );
});
test('source pins, config contracts and geometry fail on drift; new profiles have separate evidence identities', () => {
  const reg = new ScannerRegistry(),
    specs = loadSpecs(),
    c = structuredClone(DEFAULT_CONFIG);
  for (const id of Object.keys(SOURCE_PINS)) {
    const s = reg.get(id)!;
    assert.equal(s.status, 'ok', s.reason ?? '');
    assert.equal(sourcePinError(id, s.source), null);
    assert.ok(sourcePinError(id, s.source + '\n'));
    c.scanners[id] = { ...c.scanners[id], ...specs[id] };
  }
  assert.equal(sourceReaderConfigError(PRECISION_NATIVE, c.scanners[PRECISION_NATIVE]), null);
  assert.ok(
    sourceReaderConfigError(PRECISION_NATIVE, {
      ...c.scanners[PRECISION_NATIVE],
      inputs: { webhookInput: true, tp1Pct: 50 },
    }),
  );
  assert.equal(sourceGeometryError(NEO_NATIVE, 'long', 100, 98, [102]), null);
  assert.ok(sourceGeometryError(NEO_NATIVE, 'long', 103, 98, [102]));
  assert.notEqual(
    strategyIdentity(reg.get(FISHER_UPDATED)!.patched, c, FISHER_UPDATED),
    strategyIdentity(
      reg.get('fisher-transform-of-williams-r-divergence')!.patched,
      c,
      'fisher-transform-of-williams-r-divergence',
    ),
  );
  assert.equal(
    readingLegacy().has(FISHER_UPDATED),
    readingLegacy().has('fisher-transform-of-williams-r-divergence'),
  );
  assert.deepEqual(validateConfig(c), []);
});
