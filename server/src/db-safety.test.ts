import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Db } from './db.ts';

test('reopening an existing journal preserves books, frozen policies, evidence scopes and schema', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'db-safety-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'book.db'),
    db = new Db(file);
  const schema = () =>
    db.all(
      "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name",
    );
  const initialSchema = schema();
  for (const [book, scope] of [
    [0, 'account'],
    [2, 'shadow'],
    [-1, 'other'],
    [-3, 'other'],
  ] as const) {
    db.run(
      `INSERT INTO positions(status,scanner_id,scanner_name,symbol,tf,side,qty,qty_open,contract_value,entry_price,entry_at,bt,evidence_scope,policy_id)
      VALUES('open','owned','Owned','BTCUSD','1h','long',2,2,1,100,1800000000000,?,?,?)`,
      book,
      scope,
      `policy-${book}`,
    );
    db.run(
      'INSERT INTO trade_policies VALUES(?,?,?,?)',
      `policy-${book}`,
      `strategy-${book}`,
      'pinned-source',
      JSON.stringify({ reader: 2, feeTaxPct: 18, book }),
    );
  }
  const before = {
    positions: db.all('SELECT * FROM positions ORDER BY id'),
    policies: db.all('SELECT * FROM trade_policies ORDER BY id'),
  };
  db.db.close();
  for (let i = 0; i < 2; i++) {
    const reopened = new Db(file);
    try {
      assert.deepEqual(
        reopened.all(
          "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name",
        ),
        initialSchema,
      );
      assert.deepEqual(
        {
          positions: reopened.all('SELECT * FROM positions ORDER BY id'),
          policies: reopened.all('SELECT * FROM trade_policies ORDER BY id'),
        },
        before,
      );
      assert.equal(reopened.integrityCheck(), 'ok');
    } finally {
      reopened.db.close();
    }
  }
});

test('observer failure cannot roll back a committed fill or suppress later observers; rollback drops all nested observers', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const seen: string[] = [];
  const result = db.transaction(() => {
    db.kvSet('fill', { qty: 2, policy: 'pinned' });
    db.afterCommit(() => {
      throw Error('observer failed');
    });
    db.afterCommit(() => seen.push('second'));
    return 'committed';
  });
  assert.equal(result, 'committed');
  assert.equal(db.inTransaction, false);
  assert.deepEqual(db.kvGet('fill'), { qty: 2, policy: 'pinned' });
  assert.deepEqual(seen, ['second']);
  assert.equal(db.errors, 1);
  assert.throws(
    () =>
      db.transaction(() => {
        db.transaction(() => {
          db.kvSet('phantom', true);
          db.afterCommit(() => seen.push('phantom'));
        });
        throw Error('outer abort');
      }),
    /outer abort/,
  );
  assert.equal(db.kvGet('phantom'), undefined);
  assert.deepEqual(seen, ['second']);
  db.transaction(() => db.afterCommit(() => seen.push('recovered')));
  assert.deepEqual(seen, ['second', 'recovered']);
});
