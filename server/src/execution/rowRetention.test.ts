import test from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { initRowRetention, retainNewestRows } from './rowRetention.ts';

function fixture(t: any) {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  db.db
    .exec(`CREATE TABLE advisory_flow_minutes(symbol TEXT,open_time INTEGER,covered INTEGER,PRIMARY KEY(symbol,open_time));
    CREATE INDEX advisory_flow_time ON advisory_flow_minutes(open_time);
    CREATE TABLE advisory_market_samples(symbol TEXT,bucket INTEGER,payload TEXT,PRIMARY KEY(symbol,bucket));
    CREATE INDEX advisory_market_time ON advisory_market_samples(bucket);`);
  return db;
}
test('retention counts seed existing rows, ignore duplicates, track upserts/deletes and roll back atomically', (t) => {
  const db = fixture(t);
  db.run("INSERT INTO advisory_flow_minutes VALUES('a',1,1)");
  initRowRetention(db, 'advisory_flow_minutes');
  const count = () =>
    db.get<any>("SELECT n FROM maintenance_row_counts WHERE name='advisory_flow_minutes'").n;
  assert.equal(count(), 1);
  db.run("INSERT OR IGNORE INTO advisory_flow_minutes VALUES('a',1,0)");
  db.run(
    "INSERT INTO advisory_flow_minutes VALUES('a',1,0) ON CONFLICT(symbol,open_time) DO UPDATE SET covered=0",
  );
  assert.equal(count(), 1);
  db.run("INSERT INTO advisory_flow_minutes VALUES('b',2,1)");
  assert.equal(count(), 2);
  assert.throws(
    () =>
      db.transaction(() => {
        db.run("INSERT INTO advisory_flow_minutes VALUES('c',3,1)");
        retainNewestRows(db, 'advisory_flow_minutes', 1);
        assert.equal(count(), 1);
        throw Error('rollback');
      }),
    /rollback/,
  );
  assert.equal(count(), 2);
  assert.equal(db.get<any>('SELECT count(*) n FROM advisory_flow_minutes').n, 2);
  db.run('DELETE FROM advisory_flow_minutes WHERE open_time=1');
  assert.equal(count(), 1);
  initRowRetention(db, 'advisory_flow_minutes');
  db.run("INSERT INTO advisory_flow_minutes VALUES('d',4,1)");
  assert.equal(count(), 2, 'reopening must not install duplicate counting triggers');
});
test('counted retention preserves the old offset row set under ties, out-of-order arrivals and age pruning', (t) => {
  const db = fixture(t);
  for (const [table, time] of [
    ['advisory_flow_minutes', 'open_time'],
    ['advisory_market_samples', 'bucket'],
  ] as const) {
    initRowRetention(db, table);
    for (let i = 0; i < 100; i++)
      db.run(
        `INSERT INTO ${table} VALUES(?,?,?)`,
        `s${i}`,
        (i * 17) % 9,
        table === 'advisory_flow_minutes' ? 1 : '{}',
      );
    db.transaction(() => {
      db.run(`DELETE FROM ${table} WHERE ${time}<2`);
      const before = db.all<any>(`SELECT rowid FROM ${table}`).map((r) => r.rowid);
      const deleted = new Set(
        db
          .all<any>(`SELECT rowid FROM ${table} ORDER BY ${time} DESC LIMIT -1 OFFSET 50`)
          .map((r) => r.rowid),
      );
      retainNewestRows(db, table, 50);
      assert.deepEqual(
        db
          .all<any>(`SELECT rowid FROM ${table}`)
          .map((r) => r.rowid)
          .sort((a, b) => a - b),
        before.filter((id) => !deleted.has(id)).sort((a, b) => a - b),
      );
      assert.equal(db.get<any>('SELECT n FROM maintenance_row_counts WHERE name=?', table).n, 50);
    });
  }
});
test('below-limit retention never counts or scans the observation table; absent counts fail closed', (t) => {
  const db = fixture(t);
  initRowRetention(db, 'advisory_flow_minutes');
  const get = db.get.bind(db),
    run = db.run.bind(db);
  db.get = ((sql: string, ...args: any[]) => {
    assert.ok(!sql.includes('count(*)') && !sql.includes('FROM advisory_flow_minutes'));
    return get(sql, ...args);
  }) as typeof db.get;
  db.run = (sql: string, ...args: any[]) => {
    assert.ok(!sql.startsWith('DELETE FROM advisory_flow_minutes'));
    return run(sql, ...args);
  };
  db.transaction(() => retainNewestRows(db, 'advisory_flow_minutes', 500000));
  assert.throws(() => retainNewestRows(db, 'advisory_flow_minutes', 500000), /producer transaction/);
  run("DELETE FROM maintenance_row_counts WHERE name='advisory_flow_minutes'");
  assert.throws(
    () => db.transaction(() => retainNewestRows(db, 'advisory_flow_minutes', 500000)),
    /count unavailable/,
  );
});
