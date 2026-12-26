import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../server/src/db.ts';
import { forward, metrics } from './eth-reversion.mjs';

test('forward comparison counts one final outcome per automatic observed position after fees', () => {
  const db = new Db(':memory:');
  try {
    function insert(id, verdict, pnl, mode = 'observe', reason = 'sl', book = 0) {
      db.run(
        `INSERT INTO positions(id,status,scanner_id,scanner_name,symbol,tf,side,qty,qty_open,contract_value,
        entry_price,entry_at,exit_at,realized_pnl,fees,risk_amount,levels_source,exit_reason,signal_id,bt)
        VALUES(?,'closed','x','X','ETHUSD','1m','long',10,0,1,100,?,?,?,1,1,'script',?,?,?)`,
        id,
        id,
        100 + id,
        pnl,
        reason,
        id,
        book,
      );
      for (const stage of ['received', 'pending', 'closed']) {
        const snapshot = JSON.stringify({ ethReversion: { version: 1, mode, verdict } });
        db.run(
          `INSERT INTO decision_trace(at,book,signal_id,position_id,scanner_id,symbol,tf,stage,snapshot)
          VALUES(?,?,?,?,'x','ETHUSD','1m',?,?)`,
          id,
          book,
          id,
          id,
          stage,
          snapshot,
        );
      }
    }
    insert(1, 'pass', 4);
    insert(2, 'skip', 0.5);
    insert(3, 'unknown', 1);
    insert(4, 'pass', 8, 'enforce');
    insert(5, 'skip', 7, 'observe', 'manual');
    insert(6, 'pass', 20, 'observe', 'sl', 2);
    const { observe, enforcedCloses } = forward(db.db);
    assert.equal(observe.observed.trades, 3);
    assert.equal(observe.observed.wins, 1);
    assert.equal(observe.observed.pf, 6);
    assert.equal(observe.observed.drawdown, 0.5);
    assert.equal(observe.passed.pf, 'Inf');
    assert.equal(observe.passedExtra5bps.net, 2.5);
    assert.equal(observe.skipped.net, -0.5);
    assert.equal(observe.unknown.trades, 1);
    assert.equal(enforcedCloses.net, 7);
    assert.equal(forward(db.db, 2).observe.observed.trades, 2);
    assert.equal(metrics([]).pf, null);
  } finally {
    db.db.close();
  }
});
