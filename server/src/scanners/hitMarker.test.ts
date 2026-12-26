import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HIT_MARKER, INFO_ONLY, extractEvents } from './extractor.ts';

test('a shape that marks a stop or target being hit is never read as an entry', () => {
  for (const title of [
    'SL Hit Long',
    'SL Hit Short',
    'TP1 Hit',
    'TP 2 hit long',
    'Stop hit short',
    'Stop-loss hit',
    'Target hit',
  ])
    assert.ok(HIT_MARKER.test(title), title);
  for (const title of ['Buy', 'Pullback Sell', 'Long', 'Bullish breakout', 'Hit and run long', 'Slope long'])
    assert.ok(!HIT_MARKER.test(title), title);
  const drops: Record<string, number> = {};
  const events = extractEvents(
    [],
    [
      { title: 'SL Hit Long', times: [60_000] },
      { title: 'SL Hit Short', times: [120_000] },
      { title: 'Pullback Sell', times: [180_000] },
    ],
    { drops },
  );
  assert.deepEqual(
    events.map((e) => [e.kind, e.side, e.label]),
    [['entry', 'short', 'Pullback Sell']],
  );
  assert.equal(drops['shape: a stop or target was hit, not an entry'], 2);
});

test("a scanner's own reading of a title still wins over the hit rule", () => {
  const events = extractEvents([], [{ title: 'Target hit long', times: [60_000] }], {
    sides: { 'Target hit long': 'long' },
  });
  assert.deepEqual(
    events.map((e) => [e.kind, e.side]),
    [['entry', 'long']],
  );
});

test('a cloud twist alert is context, a cloud break is a setup', () => {
  assert.ok(INFO_ONLY.test('⚡▲ KUMO TWIST BULL | DELTA:ETHUSD | TF: 1 | Senkou A crossed above Senkou B'));
  assert.ok(!INFO_ONLY.test('☁️▲ KUMO BREAK UP | DELTA:ETHUSD | TF: 15 | Price: 1578.40'));
  const alert = (message: string, time: number) => ({ message, time }) as never;
  const events = extractEvents(
    [
      alert('⚡▼ KUMO TWIST BEAR | DELTA:ETHUSD | TF: 1 | Senkou A crossed below Senkou B', 60_000),
      alert('☁️▲ KUMO BREAK UP | DELTA:ETHUSD | TF: 15 | Price: 1578.40', 120_000),
    ],
    [],
  );
  assert.deepEqual(
    events.map((e) => [e.kind, e.side ?? null]),
    [
      ['info', null],
      ['entry', 'long'],
    ],
  );
});
