import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conditionExit } from './extractor.ts';
import { ContractRegistry } from './contracts.ts';
import { ScannerRegistry } from './registry.ts';

const ID = 'volume-breakout-20-bar-operator';

test('the in-house volume breakout scanner loads and its reviewed record matches the source', () => {
  const s = new ScannerRegistry().get(ID);
  assert.ok(s, 'scanner is in the library');
  assert.equal(s.status, 'ok');
  const d = new ContractRegistry().get(s, { enabled: true, recordOnly: true, exitMode: 'both' });
  // A source edit without a new review must show here, not as stale rules on the dashboard.
  assert.equal(d.summary.sourceStatus, 'matches');
  assert.equal(d.summary.role, 'entry');
  const entries = d.author.entries as Array<{ side: string; marker: string }>;
  assert.deepEqual(entries.map((e) => e.side).sort(), ['long', 'short']);
  for (const e of entries) assert.ok(s.source.includes(`title = "${e.marker}"`), e.marker);
});

test('its exit alert titles read as exits for the right side, never as entries', () => {
  assert.deepEqual(conditionExit('Exit Long'), { side: 'long', exitType: 'close' });
  assert.deepEqual(conditionExit('Exit Short'), { side: 'short', exitType: 'close' });
  assert.equal(conditionExit('Long Breakout'), undefined);
});

test('levels and average volume exclude the current bar, and signals need a confirmed bar', () => {
  const src = new ScannerRegistry().get(ID)!.source;
  assert.match(src, /ta\.highest\(high, len\)\[1\]/);
  assert.match(src, /ta\.lowest\(low, len\)\[1\]/);
  assert.match(src, /ta\.sma\(volume, len\)\[1\]/);
  assert.match(src, /longBreak\s+= barstate\.isconfirmed and wasFlat/);
});
