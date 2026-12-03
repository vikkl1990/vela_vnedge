import test from 'node:test';
import assert from 'node:assert/strict';
import { extractEvents } from './extractor.ts';
import { DEFAULT_CONFIG, validateConfig, TF_SECONDS } from '../config.ts';
import { validateExecutionPlans, type ExecutionPlan } from '../paper/executionPlans.ts';
import { readingOf } from './reading.ts';
import { resolveTradePolicy } from '../paper/tradePolicy.ts';

const condition = (title: string) => ({
  type: 'alertcondition' as const,
  title,
  message: title,
  time: 100,
  barIndex: 1,
});
test('reader 4 rejects ADX strength as direction while preserving explicit directional DI entries and exits', () => {
  const alerts = ['ADX Above Key Level', 'Bullish DI Cross', 'Bearish DI Cross', 'Long Stop Hit'].map(
    condition,
  );
  assert.equal(extractEvents([alerts[0]], [], {})[0].side, 'long'); // old evidence means the old reader
  const events = extractEvents(alerts, [], { reader: 4 });
  assert.deepEqual(
    events.map((e) => [e.kind, e.side]),
    [
      ['exit', 'long'],
      ['entry', 'long'],
      ['entry', 'short'],
    ],
  );
  assert.deepEqual(
    extractEvents([alerts[0]], [], { reader: 4, sides: { 'ADX Above Key Level': 'long' } }),
    [],
  );
});
test('exhaustion warnings need an explicit source interpretation, not the word up', () => {
  const a = condition('Selling Wave Drying Up');
  assert.equal(extractEvents([a], [], {})[0].side, 'long');
  assert.deepEqual(extractEvents([a], [], { reader: 4 }), []);
  assert.equal(extractEvents([a], [], { reader: 4, sides: { [a.title]: 'long' } })[0].side, 'long');
});
test('IndicatorNeo machine-text levels survive only in the versioned reader; legacy output is unchanged', () => {
  const a = {
    type: 'alert' as const,
    message: 'signal=short | entry=5.788 | stop=6.000 | target=5.576',
    time: 100,
    barIndex: 1,
  };
  const old = extractEvents([a], [], {})[0],
    current = extractEvents([a], [], { reader: 4 })[0];
  assert.equal(old.price, undefined);
  assert.equal(old.sl, undefined);
  assert.deepEqual(old.tp, []);
  assert.deepEqual([current.side, current.price, current.sl, current.tp], ['short', 5.788, 6, [5.576]]);
  const exit = extractEvents([{ ...a, message: 'SL HIT SHORT | entry=5.788 | stop=6.000' }], [], {
    reader: 4,
  })[0];
  assert.deepEqual([exit.kind, exit.price], ['exit', 6]);
});
test('reader 4 is scoped and creates a new immutable policy without changing the stop policy or risk caps', () => {
  const c = structuredClone(DEFAULT_CONFIG),
    id = 'indicatorneo-support-resistance-alerts';
  c.scanners[id] = { enabled: true, symbols: ['INJUSD'], timeframes: ['1h'], exitMode: 'both' };
  const cell = { scannerId: id, symbol: 'INJUSD', tf: '1h' };
  const old = resolveTradePolicy(c, cell, 'source');
  c.scanners[id].reader = 4;
  const current = resolveTradePolicy(c, cell, 'source');
  assert.notEqual(old.id, current.id);
  assert.notEqual(old.strategyId, current.strategyId);
  assert.deepEqual(old.paper, current.paper);
  assert.deepEqual(old.risk, current.risk);
  assert.equal(readingOf(c.scanners[id], id, 3600000).extract.reader, 4);
  assert.ok(!validateConfig(c).some((x) => /reader 4/.test(x)));
  c.scanners.other = { ...c.scanners[id], reader: 4 };
  assert.ok(validateConfig(c).some((x) => /other: reader 4/.test(x)));
});

test('isolated reader comparisons permit the reviewed adapters and refuse unrelated scanners', () => {
  const plan: ExecutionPlan = {
    id: 'integrity-reader',
    revision: 1,
    enabled: true,
    scannerId: 'average-directional-index',
    symbol: 'ETHUSD',
    tf: '1h',
    variant: 'current',
    referenceEquity: 1000,
    comparison: { group: 'integrity', role: 'candidate' },
    readingOverride: { version: 1, reader: 4 },
  };
  assert.ok(!validateExecutionPlans([plan], TF_SECONDS).some((e) => /reader/.test(e)));
  assert.ok(
    validateExecutionPlans([{ ...plan, scannerId: 'unreviewed' }], TF_SECONDS).some((e) =>
      /reader 4 requires/.test(e),
    ),
  );
});
