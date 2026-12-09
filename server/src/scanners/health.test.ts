import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { ScriptHealth, permanentReason } from './health.ts';

test('only failures that will repeat are permanent', () => {
  assert.ok(
    permanentReason('request.security(VIX): VIX is not a Delta market; external series are not supported'),
  );
  assert.ok(permanentReason('Failed to transpile Pine Script version 6: Unexpected token'));
  assert.ok(permanentReason('hung: no result within 150s'));
  assert.equal(permanentReason('worker out of memory'), null);
  assert.equal(permanentReason('ETIMEDOUT fetching candles'), null);
  assert.equal(permanentReason(null), null);
});

test('two markets of the same permanent failure quarantine the script; a good run clears it', () => {
  const h = new ScriptHealth(new Db(':memory:'));
  const err = 'request.security(SPY): SPY is not a Delta market; external series are not supported';
  assert.equal(h.record('needs-spy', err), false, 'one market could be bad data');
  assert.equal(h.isQuarantined('needs-spy'), false);
  assert.equal(h.record('needs-spy', err), true);
  assert.equal(h.isQuarantined('needs-spy'), true);
  assert.equal(h.record('needs-spy', err), false, 'already quarantined');

  h.clear('needs-spy');
  assert.equal(h.isQuarantined('needs-spy'), false);
});

test('transient failures never quarantine, and release re-opens by reason', () => {
  const h = new ScriptHealth(new Db(':memory:'));
  for (let i = 0; i < 5; i++) h.record('flaky', 'worker crashed: out of memory');
  assert.equal(h.isQuarantined('flaky'), false);
  assert.equal(h.list().length, 0);

  for (let i = 0; i < 2; i++) h.record('gappy', 'ta.size is not a function');
  for (let i = 0; i < 2; i++) h.record('external', 'NDX is not a Delta market');
  assert.equal(h.quarantined().size, 2);
  assert.equal(h.release('runtime gap'), 1);
  assert.deepEqual([...h.quarantined()], ['external']);
});

test('decision 78: three timeouts in a day quarantine a script; a success in between does not reset the count', () => {
  const db = new Db(':memory:');
  const h = new ScriptHealth(db);
  const t0 = Date.UTC(2026, 9, 4);
  assert.equal(h.record('slow', 'timeout after 90000ms', t0), false);
  h.clear('slow'); // a run that worked in between
  assert.equal(h.record('slow', 'timeout after 90000ms', t0 + 3_600_000), false);
  assert.equal(h.isQuarantined('slow'), false);
  assert.equal(
    h.record('slow', 'timeout after 90000ms', t0 + 7_200_000),
    true,
    'the third strike quarantines',
  );
  assert.equal(h.isQuarantined('slow'), true);
  assert.match(h.row('slow')?.reason ?? '', /timed out 3×/);
  // strikes older than a day fall out of the window
  const h2 = new ScriptHealth(new Db(':memory:'));
  h2.record('x', 'timeout after 90000ms', t0);
  h2.record('x', 'timeout after 90000ms', t0 + 1000);
  assert.equal(h2.record('x', 'timeout after 90000ms', t0 + 2 * 86_400_000), false);
});

test('decision 87: a repaint verdict survives a run that happened to work; a failure record does not', () => {
  const h = new ScriptHealth(new Db(':memory:'));
  assert.equal(
    h.quarantine(
      'cheat',
      'repaints: 9 of 20 earlier entries changed when the last 60 bars were hidden (45%)',
    ),
    true,
  );
  h.clear('cheat');
  assert.equal(h.isQuarantined('cheat'), true, 'a good run does not unquarantine a repainter');
  assert.match(h.row('cheat')?.reason ?? '', /^repaints/);
  assert.equal(h.release('repaints'), 1, 'only an explicit release does');
  assert.equal(h.isQuarantined('cheat'), false);
});

test('a timeout verdict survives a good run, and releasing one script lifts it without touching the others', () => {
  const h = new ScriptHealth(new Db(':memory:'));
  // the daily screen's verdict (decision 91): one timeout over the full history
  assert.equal(h.quarantine('slow', 'timed out in the daily screen (120 s over 3000 bars)'), true);
  h.quarantine('other', 'repaints 40% of its entries');
  h.clear('slow');
  assert.equal(h.isQuarantined('slow'), true, 'a run that happened to work does not clear a timeout verdict');
  assert.equal(h.releaseOne('slow'), true);
  assert.equal(h.isQuarantined('slow'), false);
  assert.equal(h.isQuarantined('other'), true);
  assert.equal(h.releaseOne('slow'), false, 'nothing left to release');
});

test('a memory verdict quarantines on the first strike and survives a good run', () => {
  const h = new ScriptHealth(new Db(':memory:'));
  assert.equal(h.record('hog', 'memory: resident 5000 MB over the guard while it ran'), true);
  assert.equal(h.isQuarantined('hog'), true);
  h.clear('hog');
  assert.equal(h.isQuarantined('hog'), true);
});

test('decision 108: runtime verdicts get one retry after a week, permanent ones and retried ones never', () => {
  const h = new ScriptHealth(new Db(':memory:'));
  const t0 = Date.UTC(2026, 9, 1);
  h.quarantine('slow', 'timed out in the daily screen (120 s over 4000 bars)', t0);
  h.quarantine('hog', 'memory: one run on STRKUSD took 1988 MB', t0);
  h.record('gap', 'ta.foo is not a function', t0);
  h.record('gap', 'ta.foo is not a function', t0);
  h.record('broken', 'Failed to transpile Pine Script version 6', t0);
  h.record('broken', 'Failed to transpile Pine Script version 6', t0);
  h.quarantine('fresh', 'hung: no result within 150s', t0 + 6 * 86_400_000);
  assert.deepEqual(
    h
      .dueForRetry(7 * 86_400_000, t0 + 8 * 86_400_000)
      .map((r) => r.scannerId)
      .sort(),
    ['gap', 'hog', 'slow'],
    'transpile failures and verdicts under a week old are not due',
  );
  assert.ok(ScriptHealth.retryable('never finishes under PineTS'));
  assert.equal(ScriptHealth.retryable('does not transpile'), false);
  // a retry that fails again is marked and never due again
  h.releaseOne('slow');
  assert.equal(h.isQuarantined('slow'), false);
  h.quarantine('slow', 'timed out in the daily screen (120 s over 4000 bars)', t0 + 8 * 86_400_000);
  h.markRetried('slow', t0 + 8 * 86_400_000);
  assert.match(h.row('slow')!.reason!, /\(retried 2026-10-09\)$/);
  assert.equal(ScriptHealth.retryable(h.row('slow')!.reason), false);
  assert.deepEqual(
    h
      .dueForRetry(0, t0 + 30 * 86_400_000)
      .map((r) => r.scannerId)
      .sort(),
    ['gap', 'hog'],
  );
});

test('nightly retry leaves both operator-held ML RSI readers quarantined', () => {
  const h = new ScriptHealth(new Db(':memory:'));
  const id = 'machine-learning-rsi-ai-classification-ranking-zeiierman';
  for (const name of [id, id + '-author-native-v1', 'other'])
    h.quarantine(name, 'timed out in the daily screen', 1);
  for (const row of h.dueForRetry(7 * 86400000)) h.releaseOne(row.scannerId);
  assert.deepEqual([...h.quarantined()].sort(), [id, id + '-author-native-v1']);
});
