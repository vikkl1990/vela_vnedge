import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Db } from '../db.ts';
import { IncubatorStore } from '../incubator/store.ts';
import { FundingJournal } from './fundingJournal.ts';

test('an unrelated SQLite writer cannot stall idle marks or dispatch metrics', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'eth-writer-'));
  const db = new Db(join(root, 'test.db'));
  const lock = new DatabaseSync(db.file);
  t.after(() => {
    lock.close();
    db.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const funding = new FundingJournal(db),
    store = new IncubatorStore(db);
  const at = 1_800_000_000_000;
  const mark = (timeMs: number, markPrice: number) =>
    funding.mark({ symbol: 'ETHUSD', timeMs, markPrice, bestBid: null, bestAsk: null });
  funding.observe({
    symbol: 'ETHUSD',
    ratePct: 0.01,
    predictedRatePct: null,
    intervalSec: 3600,
    nextAt: at,
    timeMs: at - 11000,
  });
  mark(at - 10000, 1200);
  store.setDispatchStats({ pending: 0, at });
  db.db.exec('PRAGMA busy_timeout=800');
  lock.exec('BEGIN IMMEDIATE');
  const start = performance.now();
  for (let i = 0; i < 100; i++) mark(at - 10001 - i, 1300);
  mark(at + 10000, 1250);
  store.setDispatchStats({ pending: 1, at: at + 5000 });
  assert.ok(performance.now() - start < 500);
  assert.equal(db.db.prepare('PRAGMA busy_timeout').get()!.timeout, 800);
  assert.equal(db.kvGet<any>('incubator.dispatch')!.pending, 0);
  assert.equal(db.get('select mark from funding_settlements').mark, 1200);
  lock.exec('ROLLBACK');
  store.setDispatchStats({ pending: 1, at: at + 10000 });
  store.setDispatchStats({ pending: 1, at: at + 15000 });
  assert.deepEqual(db.kvGet('incubator.dispatch'), { pending: 1, at: at + 10000 });
  mark(at + 1, 1400);
  mark(at + 3, 1500);
  assert.equal(db.get('select mark from funding_settlements').mark, 1400);
  assert.equal(db.db.prepare('PRAGMA busy_timeout').get()!.timeout, 800);
  assert.equal(db.errors, 0);
});
