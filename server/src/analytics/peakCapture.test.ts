import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Db } from '../db.ts';
import { peakCapture, peakCaptures, fixedPathExposure } from './peakCapture.ts';
import { dailyReport } from './daily.ts';
import { Journal, journalFilter } from './journal.ts';

function fixture() {
  const db = new Db(':memory:');
  db.run(
    "INSERT INTO trade_policies(id,strategy_id,source_hash,snapshot) VALUES('bound','strategy','source','{}')",
  );
  const fills = JSON.stringify({ fills: [{ reason: 'entry', at: 100, price: 100, qty: 2 }] });
  db.run(
    `INSERT INTO positions(id,status,scanner_id,scanner_name,symbol,tf,side,qty,qty_open,contract_value,entry_price,entry_at,exit_at,realized_pnl,fees,risk_amount,exit_reason,peak_r,bt,policy_id,fills)
    VALUES(1,'closed','s','S','XUSD','15m','long',2,0,1,100,100,1000,7,2,10,'trail',99,0,'bound',?)`,
    fills,
  );
  const point = (at: number, r: number) =>
    db.run('INSERT INTO position_path(position_id,at,price,r) VALUES(1,?,100,?)', at, r);
  return { db, point };
}

test('capture uses sampled net risk R, never a mixed legacy peak or a stop-distance conversion', () => {
  const { db, point } = fixture();
  point(200, 0.8);
  point(300, 0.6);
  point(99, 50);
  point(1001, 60);
  const c = peakCapture(db, 1);
  assert.equal(c.basis, 'sampled-marked-net-r-v1');
  assert.equal(c.peakR, 0.8);
  assert.equal(c.peakAt, 200);
  assert.equal(c.netR, 0.5);
  assert.ok(Math.abs(c.givebackR! - 0.3) < 1e-12);
  assert.equal(c.kept, 0.625);
  assert.equal(c.coverage, 'sampled');
  const day = dailyReport(db, 1000, 1, 2000)[0].account;
  assert.equal(day.trailKeeps, 0.625);
  assert.equal(day.trailCaptureSamples, 1);
  const journal = new Journal(db);
  assert.equal(journal.page(journalFilter(new URLSearchParams())).rows[0].peakCapture?.peakR, 0.8);
  assert.equal(journal.detail('paper', 1).row.peakCapture?.kept, 0.625);
  const plan = db.all<{ detail: string }>(
    'EXPLAIN QUERY PLAN SELECT at,r FROM position_path WHERE position_id=? AND at>=? AND at<? AND r BETWEEN -1e100 AND 1e100 ORDER BY r DESC,at LIMIT 1',
    1,
    100,
    1000,
  );
  assert.ok(plan.some((r) => r.detail.includes('idx_position_path_net_peak')));
  assert.ok(!plan.some((r) => r.detail.includes('TEMP B-TREE')));
  db.db.close();
});

test('unobserved, adopted and multi-entry risk bases stay unavailable', () => {
  const { db, point } = fixture();
  point(1000, 99);
  assert.equal(peakCapture(db, 1).coverage, 'unavailable', 'a close row alone is not pre-close coverage');
  point(200, 0.8);
  db.run('UPDATE positions SET policy_adopted_at=150 WHERE id=1');
  assert.match(peakCapture(db, 1).reason!, /adopted/);
  db.run(
    'UPDATE positions SET policy_adopted_at=NULL,fills=? WHERE id=1',
    JSON.stringify({
      fills: [
        { reason: 'entry', at: 100, price: 100, qty: 1 },
        { reason: 'entry', at: 150, price: 100, qty: 1 },
      ],
    }),
  );
  assert.equal(peakCapture(db, 1).peakR, null);
  db.db.close();
});

test('final cash result and funding corrections share the denominator, without impossible >100% retention', () => {
  const { db, point } = fixture();
  point(200, 0.2);
  assert.equal(peakCapture(db, 1).peakR, 0.5);
  assert.equal(peakCapture(db, 1).kept, 1);
  db.run('UPDATE positions SET realized_pnl=-2,fees=1 WHERE id=1');
  assert.equal(peakCapture(db, 1).netR, -0.3);
  assert.equal(peakCapture(db, 1).givebackR, 0.5);
  assert.equal(
    peakCapture(db, 1).kept,
    -1.4999999999999998,
    'negative retention is not silently clamped to zero',
  );
  db.run('UPDATE position_path SET r=-0.1');
  assert.equal(peakCapture(db, 1).kept, null, 'no positive observed high means no capture percentage');
  db.db.close();
});

test('missing policies, changed entry prices and unsettled accounting cannot claim a measured high', () => {
  const { db, point } = fixture();
  point(200, 0.8);
  db.run("UPDATE positions SET policy_id='missing' WHERE id=1");
  assert.equal(peakCapture(db, 1).peakR, null);
  db.run("UPDATE positions SET policy_id='bound',entry_price=101 WHERE id=1");
  assert.equal(peakCapture(db, 1).peakR, null);
  db.run('UPDATE positions SET entry_price=100 WHERE id=1');
  db.run(
    "INSERT INTO execution_accounting(source_order_id,scope,position_id,expected_qty,state,updated_at) VALUES(1,'paper',1,2,'pending',1000)",
  );
  assert.equal(peakCapture(db, 1).reason, 'Execution accounting incomplete');
  db.db.close();
});

test('batched capture preserves per-trade coverage and caps SQLite parameter batches', () => {
  const { db } = fixture();
  db.run(`WITH RECURSIVE n(id) AS (SELECT 2 UNION ALL SELECT id+1 FROM n WHERE id<405)
    INSERT INTO positions(id,status,scanner_id,scanner_name,symbol,tf,side,qty,qty_open,contract_value,entry_price,entry_at,exit_at,realized_pnl,fees,risk_amount,exit_reason,peak_r,bt,policy_id,fills)
    SELECT n.id,p.status,p.scanner_id,p.scanner_name,p.symbol,p.tf,p.side,p.qty,p.qty_open,p.contract_value,p.entry_price,p.entry_at,p.exit_at,p.realized_pnl,p.fees,p.risk_amount,p.exit_reason,p.peak_r,p.bt,p.policy_id,p.fills FROM positions p CROSS JOIN n WHERE p.id=1`);
  db.run('INSERT INTO position_path(position_id,at,price,r) SELECT id,200,100,0.8 FROM positions');
  const read = db.all.bind(db);
  let calls = 0;
  db.all = <T>(sql: string, ...params: any[]): T[] => {
    calls++;
    assert.ok(params.length <= 400);
    return read<T>(sql, ...params);
  };
  const captures = peakCaptures(db, [1, 1, -1, 999, ...Array.from({ length: 405 }, (_, i) => i + 1)]);
  assert.equal(calls, 2);
  assert.equal(captures.size, 405);
  assert.equal(captures.get(405)?.kept, 0.625);
  assert.equal(captures.has(999), false);
  db.db.close();
});

test('legacy malformed fill metadata and partial exits omit price projections instead of breaking paths', () => {
  for (const value of [null, 'null', 'bad-json', '{}', '[null]', '{"fills":{}}'])
    assert.equal(fixedPathExposure(value, null), false);
  const events = [{ reason: 'entry' }, { reason: 'funding' }, { reason: 'trail' }];
  assert.equal(fixedPathExposure(JSON.stringify({ fills: events }), null), true);
  assert.equal(fixedPathExposure(JSON.stringify({ fills: events }), 123), false);
  assert.equal(fixedPathExposure(JSON.stringify({ fills: [...events, { reason: 'tp1' }] }), null), false);
});
