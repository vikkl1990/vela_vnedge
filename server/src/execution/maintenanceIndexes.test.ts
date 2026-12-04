import test from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { OpenTradeMonitor } from '../research/openTradeMonitor.ts';
import { installMaintenanceIndexes } from './maintenanceIndexes.ts';
const T = 1800000000000;

function fixture(t: any) {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  new OpenTradeMonitor(db, T);
  const scanners = ['trend-impulse-channels-zeiierman', 'ai-predictive-flow-zeiierman', 'other'];
  for (let id = 1; id <= 24; id++) {
    const book = id % 3 === 0 ? 0 : 2;
    db.run(
      'INSERT INTO trade_policies VALUES(?,?,?,?)',
      `policy-${id}`,
      `strategy-${id}`,
      `source-${id}`,
      '{}',
    );
    db.run(
      `INSERT INTO positions(id,status,scanner_id,scanner_name,symbol,tf,side,qty,qty_open,contract_value,
      entry_price,entry_at,exit_at,risk_amount,fills,bt,evidence_scope,policy_id,realized_pnl,fees)
      VALUES(?,?,?,?,?,'15m','long',10,0,1,100,?,?,10,?,?,?,?,?,?)`,
      id,
      id === 24 ? 'open' : 'closed',
      scanners[id % 3],
      'Fixture',
      'BTCUSD',
      id < 3 ? T - 100000 : T + id,
      T + 1000 + id,
      JSON.stringify({ fills: [{ reason: 'funding', at: T + 500, qty: 0, pnl: 0.2 }] }),
      book,
      id === 5 ? 'legacy-shadow' : book === 0 ? 'account' : 'shadow',
      `policy-${id}`,
      id / 10,
      0.1,
    );
  }
  const payload = JSON.stringify({
    position: { realizedPnl: 2, fees: 0.1, fills: [] },
    originalQty: 10,
    reports: [{ at: T + 700, qty: 10 }],
  });
  for (const [id, positionId, status, entryAt, triggerAt] of [
    [1, 3, 'filled', T + 3, T + 600],
    [2, 999, 'filled', T + 999, T + 600],
    [3, 4, 'unpriced', T + 4, T + 600],
    [4, 6, 'waiting', T + 6, T + 20000],
    [5, 7, 'unpriced', T + 7, T - 91 * 86400000],
  ] as const) {
    db.run(
      `INSERT INTO advisory_exits(id,position_id,entry_at,book,scope,symbol,rule,trigger_at,ready_at,
      status,payload,market_qty,net,updated_at) VALUES(?,?,?,2,'shadow','BTCUSD',?,?,?, ?,?,10,1,?)`,
      id,
      positionId,
      entryAt,
      `fixture-${id}`,
      triggerAt,
      triggerAt + 1000,
      status,
      payload,
      T,
    );
  }
  db.run('INSERT OR IGNORE INTO advisory_reconcile VALUES(?,?)', 3, T + 3);
  return { db, monitor: new OpenTradeMonitor(db, T) };
}
function advisoryRows(db: Db) {
  return Object.fromEntries(
    db
      .all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'advisory_%' ORDER BY name",
      )
      .map(({ name }) => {
        const cols = db.all<{ name: string }>(`PRAGMA table_info(${name})`).map((c) => `"${c.name}"`);
        return [name, db.all(`SELECT * FROM ${name} ORDER BY ${cols.join(',')}`)];
      }),
  );
}

test('maintenance indexes preserve reconciliation, funding, censoring, retention and all financial rows', (t) => {
  const old = fixture(t),
    candidate = fixture(t);
  const positions = candidate.db.all('SELECT * FROM positions ORDER BY id');
  const policies = candidate.db.all('SELECT * FROM trade_policies ORDER BY id');
  installMaintenanceIndexes(candidate.db);
  installMaintenanceIndexes(candidate.db);
  for (let n = 0; n < 2; n++) {
    old.monitor.resolve(T + 2000 + n);
    candidate.monitor.resolve(T + 2000 + n);
    assert.deepEqual(advisoryRows(candidate.db), advisoryRows(old.db));
  }
  assert.deepEqual(candidate.db.all('SELECT * FROM positions ORDER BY id'), positions);
  assert.deepEqual(candidate.db.all('SELECT * FROM trade_policies ORDER BY id'), policies);
  assert.equal(candidate.db.get<any>('SELECT status FROM advisory_exits WHERE id=2').status, 'censored');
  assert.equal(candidate.db.get('SELECT id FROM advisory_exits WHERE id=5'), undefined);
  assert.equal(candidate.db.get<any>('SELECT status FROM advisory_exits WHERE id=4').status, 'waiting');
  assert.equal(candidate.db.all('SELECT * FROM orders').length, 0);
});

test('real reconciliation SQL uses compact covering metadata and ordered checkpoint-id access', (t) => {
  const { db, monitor } = fixture(t);
  installMaintenanceIndexes(db);
  const run = db.run.bind(db),
    plans: string[] = [];
  db.run = (sql: string, ...params: any[]) => {
    if (
      sql.startsWith('INSERT OR IGNORE INTO advisory_intrabar_cohort') ||
      sql.startsWith('DELETE FROM advisory_checkpoints')
    )
      plans.push(...db.all<any>('EXPLAIN QUERY PLAN ' + sql, ...params).map((r) => r.detail));
    return run(sql, ...params);
  };
  monitor.resolve(T + 2000);
  assert.ok(
    plans.some((p) => p.includes('COVERING INDEX idx_maintenance_closed_subject')),
    plans.join('\n'),
  );
  assert.ok(
    plans.some((p) => p.includes('COVERING INDEX idx_maintenance_closed_scanner')),
    plans.join('\n'),
  );
  assert.ok(
    plans.some((p) => p.includes('COVERING INDEX idx_maintenance_checkpoint_id')),
    plans.join('\n'),
  );
});

test('read-only projections never install indexes; decision transactions cannot run migrations', (t) => {
  assert.doesNotThrow(() => installMaintenanceIndexes({ readOnly: true } as Db));
  const { db } = fixture(t);
  const before = db.all("SELECT name FROM sqlite_master WHERE name LIKE 'idx_maintenance_%' ORDER BY name");
  assert.throws(() => db.transaction(() => installMaintenanceIndexes(db)), /before execution/);
  assert.deepEqual(
    db.all("SELECT name FROM sqlite_master WHERE name LIKE 'idx_maintenance_%' ORDER BY name"),
    before,
  );
});

test('filled-trial metadata filter equals the original reconciliation rows before fetching position payloads', (t) => {
  const { db, monitor } = fixture(t);
  installMaintenanceIndexes(db);
  const all = db.all.bind(db);
  let captured = false;
  db.all = ((sql: string, ...args: any[]) => {
    if (sql.includes('SELECT a.id,a.payload,p.fills,p.qty,a.net')) {
      captured = true;
      const before = all<any>(
        `SELECT a.id,a.payload,p.fills,p.qty,a.net FROM advisory_exits a JOIN positions p ON p.id=a.position_id AND p.entry_at=a.entry_at WHERE a.status='filled' AND p.status='closed' AND (a.actual_net IS NULL OR EXISTS(SELECT 1 FROM advisory_reconcile r WHERE r.position_id=p.id AND r.entry_at=p.entry_at))`,
      );
      const after = all<any>(sql, ...args);
      assert.deepEqual(
        after.sort((a, b) => a.id - b.id),
        before.sort((a, b) => a.id - b.id),
      );
      const plans = all<any>('EXPLAIN QUERY PLAN ' + sql, ...args);
      assert.ok(
        plans.some((p) => p.detail.includes('idx_maintenance_trial_state')),
        JSON.stringify(plans),
      );
      return after;
    }
    return all(sql, ...args);
  }) as typeof db.all;
  monitor.resolve(T + 2000);
  assert.equal(captured, true);
});

test('actual scanner cohort queries use the covering selectors and preserve their original row sets', (t) => {
  const { db, monitor } = fixture(t);
  const run = db.run.bind(db);
  let checked = 0;
  db.run = (sql: string, ...params: any[]) => {
    if (sql.startsWith('INSERT OR IGNORE INTO advisory_scanner_exit_cohort')) {
      const select = sql.slice(sql.indexOf('SELECT p.id'));
      const legacy = select.replace(/ INDEXED BY idx_maintenance_\w+/g, '');
      const sort = (rows: any[]) => rows.sort((a, b) => a.id - b.id);
      assert.deepEqual(sort(db.all<any>(select, ...params)), sort(db.all<any>(legacy, ...params)));
      const plans = db.all<any>('EXPLAIN QUERY PLAN ' + sql, ...params).map((r) => r.detail);
      assert.ok(
        plans.some((p) => p.includes('idx_maintenance_scanner_close_metadata')),
        plans.join('\n'),
      );
      assert.ok(
        plans.some((p) => p.includes('COVERING INDEX idx_maintenance_policy_source')),
        plans.join('\n'),
      );
      if (checked === 0)
        assert.ok(
          plans.some((p) => p.includes('COVERING INDEX idx_maintenance_scanner_close_metadata')),
          plans.join('\n'),
        );
      checked++;
    }
    return run(sql, ...params);
  };
  monitor.resolve(T + 2000);
  assert.equal(checked, 3);
});

test('trial retention preserves the global 50k boundary, 90-day cutoff and waiting/partial exclusions', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const monitor = new OpenTradeMonitor(db, T);
  const run = db.run.bind(db);
  let sql = '';
  let params: any[] = [];
  db.run = (query: string, ...args: any[]) => {
    if (query.startsWith('DELETE FROM advisory_exits ')) {
      sql = query;
      params = args;
    }
    return run(query, ...args);
  };
  monitor.resolve(T);
  assert.ok(sql);
  db.transaction(() => {
    for (let id = 1; id <= 50010; id++) {
      const status = id % 3 === 0 ? 'waiting' : id % 3 === 1 ? 'partial' : 'unpriced';
      const at = id % 11 === 0 ? T - 91 * 86400000 : T;
      run(
        `INSERT INTO advisory_exits(id,position_id,entry_at,book,scope,symbol,rule,trigger_at,ready_at,status,payload,market_qty,updated_at)
        VALUES(?,?,?,2,'shadow','BTCUSD','fixture',?,?,?,'{}',1,?)`,
        id,
        id,
        id,
        at,
        at,
        status,
        T,
      );
    }
  });
  const legacy = `SELECT id FROM advisory_exits WHERE status NOT IN ('waiting','partial') AND (trigger_at<? OR id IN (SELECT id FROM advisory_exits ORDER BY id DESC LIMIT -1 OFFSET 50000)) ORDER BY id`;
  const expected = db.all<any>(legacy, ...params).map((r) => r.id);
  const financial = db.all('SELECT * FROM positions');
  const plans = db.all<any>('EXPLAIN QUERY PLAN ' + sql, ...params).map((r) => r.detail);
  assert.ok(
    plans.some((p) => p.includes('COVERING INDEX idx_maintenance_trial_retention')),
    plans.join('\n'),
  );
  assert.ok(
    plans.some((p) => p.includes('COVERING INDEX idx_maintenance_trial_id')),
    plans.join('\n'),
  );
  const before = new Set(db.all<any>('SELECT id FROM advisory_exits').map((r) => r.id));
  run(sql, ...params);
  const after = new Set(db.all<any>('SELECT id FROM advisory_exits').map((r) => r.id));
  assert.deepEqual(
    [...before].filter((id) => !after.has(id)).sort((a, b) => a - b),
    expected,
  );
  assert.ok(after.has(1) && after.has(3) && after.has(50010));
  assert.deepEqual(db.all('SELECT * FROM positions'), financial);
});

test('all maintenance statements avoid broad position reads and retain legacy observer outcomes', (t) => {
  const legacy = fixture(t),
    candidate = fixture(t);
  for (const { db } of [legacy, candidate]) {
    db.run('UPDATE positions SET sl_original=99 WHERE id=3');
    db.run(
      `INSERT INTO advisory_scanner_exit_cohort(position_id,entry_at,book,scanner,symbol,tf,policy_id,source_hash,qty,entry_price,original_stop,status,last_at)
      VALUES(3,?,0,'trend-impulse-channels-zeiierman','BTCUSD','15m','policy-3','source-3',10,100,99,'watching',?)`,
      T + 3,
      T + 1000,
    );
    db.run(
      'INSERT INTO advisory_intrabar_cohort VALUES(?,?,?,?,?,0)',
      'intrabar-flow-protection-v1',
      3,
      T + 3,
      'watching',
      JSON.stringify({
        qty: 10,
        entryPrice: 100,
        stop: 99,
        risk: 10,
        policyId: 'policy-3',
        lastAt: T + 1003,
        lastExecutableAt: T + 1003,
        continuityVersion: 1,
      }),
    );
  }
  const positions = candidate.db.all('SELECT * FROM positions ORDER BY id');
  const strip = (sql: string) => sql.replace(/ INDEXED BY idx_maintenance_\w+/g, '');
  const oldRun = legacy.db.run.bind(legacy.db),
    oldAll = legacy.db.all.bind(legacy.db);
  legacy.db.run = (sql: string, ...args: any[]) => oldRun(strip(sql), ...args);
  legacy.db.all = ((sql: string, ...args: any[]) => oldAll(strip(sql), ...args)) as typeof legacy.db.all;
  const run = candidate.db.run.bind(candidate.db),
    all = candidate.db.all.bind(candidate.db);
  const plans: string[] = [];
  candidate.db.run = (sql: string, ...args: any[]) => {
    plans.push(...all<any>('EXPLAIN QUERY PLAN ' + sql, ...args).map((r) => r.detail));
    return run(sql, ...args);
  };
  candidate.db.all = ((sql: string, ...args: any[]) => {
    plans.push(...all<any>('EXPLAIN QUERY PLAN ' + sql, ...args).map((r) => r.detail));
    return all(sql, ...args);
  }) as typeof candidate.db.all;
  legacy.monitor.resolve(T + 2000);
  candidate.monitor.resolve(T + 2000);
  assert.deepEqual(advisoryRows(candidate.db), advisoryRows(legacy.db));
  assert.deepEqual(candidate.db.all('SELECT * FROM positions ORDER BY id'), positions);
  assert.equal(
    candidate.db.get<any>('SELECT status FROM advisory_scanner_exit_cohort WHERE position_id=3').status,
    'unchanged',
  );
  assert.ok(
    plans.some((p) => p.includes('COVERING INDEX idx_maintenance_position_observation')),
    plans.join('\n'),
  );
  assert.ok(!plans.some((p) => p.includes('idx_positions_status')), plans.join('\n'));
});
