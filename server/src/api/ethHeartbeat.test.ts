import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quietReason } from './ethHeartbeat.ts';
import type { RunFunnel } from '../scanners/engine.ts';
test('quiet scanner reasons distinguish context, drops and missing decisions without inventing signals', () => {
  const f: RunFunnel = {
    ethClose: { at: 1, completedAt: 2, source: 'live' },
    events: { info: 0, entries: 0, exits: 0 },
    raw: { alerts: 4, labels: 12, conditions: 1, shapes: 0, plots: 1 },
    drops: {},
    actions: {},
  };
  assert.equal(quietReason(f), 'No setup');
  f.events.info = 1;
  assert.equal(quietReason(f), 'Context only');
  f.events.entries = 1;
  assert.equal(quietReason(f), 'No recorded decision');
  f.drops = { stale_signal: 2 };
  assert.equal(quietReason(f), 'stale signal ×2');
  f.ethClose!.source = 'recovered';
  assert.equal(quietReason(f), null);
  assert.equal(quietReason(undefined), null);
});
