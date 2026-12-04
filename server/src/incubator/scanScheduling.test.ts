import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { IncubatorStore } from './store.ts';

test('one scheduling transaction preserves every per-cell receipt, success watermark and financial row', (t) => {
  t.mock.method(Date, 'now', () => 100000);
  const a = new Db(':memory:'),
    b = new Db(':memory:');
  t.after(() => {
    a.db.close();
    b.db.close();
  });
  const sa = new IncubatorStore(a),
    sb = new IncubatorStore(b);
  const cells = Array.from({ length: 300 }, (_, i) => ({ scannerId: 's' + i, symbol: 'BTCUSD', tf: '15m' }));
  for (const store of [sa, sb]) {
    store.noteShadowScan(cells[0], 100, 'scanned', null, 2);
    store.noteShadowScan(cells[1], 300, 'scanned', null, 1);
  }
  let commits = 0;
  const transaction = b.transaction.bind(b);
  b.transaction = ((fn: () => unknown) => {
    commits++;
    return transaction(fn);
  }) as typeof b.transaction;
  for (const cell of cells) sa.noteShadowScan(cell, 200, 'scheduled');
  sb.noteScheduledShadowScans(cells, 200);
  assert.equal(commits, 1);
  assert.deepEqual(
    b.all('SELECT * FROM shadow_scan_activity ORDER BY scanner_id'),
    a.all('SELECT * FROM shadow_scan_activity ORDER BY scanner_id'),
  );
  assert.equal(b.get<{ n: number }>('SELECT count(*) n FROM shadow_scan_activity')!.n, 300);
  for (const table of ['positions', 'trade_policies', 'evidence_restorations'])
    assert.deepEqual(b.all('SELECT * FROM ' + table), a.all('SELECT * FROM ' + table));
});
