import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../db.ts';
import { CoverageReader, COVERAGE_SQL, type CoverageSubject } from './coverageRead.ts';
test('file-backed coverage reads are isolated, scoped and retain legacy row order without financial writes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-read-'));
  const db = new Db(path.join(dir, 'evidence.db'));
  const reader = new CoverageReader();
  t.after(() => {
    reader.stop();
    db.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const subjects: CoverageSubject[] = [
    ['b', '15m', 'current-b'],
    ['a', '1h', 'current-a'],
  ];
  for (const [sc, symbol, tf, sig] of [
    ['a', 'ETHUSD', '1h', 'current-a'],
    ['old', 'ETHUSD', '1h', 'legacy'],
    ['b', 'BTCUSD', '15m', 'current-b'],
    ['a', 'BTCUSD', '1h', 'old-a'],
    ['a', 'SOLUSD', '1h', 'current-a'],
  ])
    db.run(
      'INSERT INTO pair_screen_evidence VALUES(?,?,?,?,?,?)',
      sc,
      symbol,
      tf,
      100,
      sig,
      '{"pass":true,"trades":2}',
    );
  const expected = db
    .all<any>('SELECT * FROM pair_screen_evidence')
    .filter((r) =>
      subjects.some(([id, tf, sig]) => r.scanner_id === id && r.tf === tf && r.signature === sig),
    )
    .map((r) => ({ ...r }));
  const original = db.all.bind(db);
  db.all = ((sql: string, ...args: any[]) => {
    assert.ok(
      !sql.includes('pair_screen_evidence'),
      'primary connection must not do the research table read',
    );
    return original(sql, ...args);
  }) as typeof db.all;
  const reading = reader.read(db, subjects);
  await assert.rejects(reader.read(db, subjects), /busy/);
  assert.deepEqual(await reading, expected);
  assert.equal(db.get<any>('SELECT count(*) n FROM orders')!.n, 0);
  assert.equal(db.get<any>('SELECT count(*) n FROM positions')!.n, 0);
  const plan = original<any>('EXPLAIN QUERY PLAN ' + COVERAGE_SQL, JSON.stringify(subjects));
  assert.ok(
    plan.some((r) => r.detail.includes('idx_pair_screen_current')),
    JSON.stringify(plan),
  );
  const stopped = reader.read(db, subjects);
  reader.stop();
  await assert.rejects(stopped, /stopped/);
  assert.deepEqual(await reader.read(db, subjects), expected);
});
test('missing file evidence fails closed and the read-only child cannot create a replacement journal', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-missing-'));
  const file = path.join(dir, 'missing.db');
  const reader = new CoverageReader();
  try {
    await assert.rejects(reader.read({ file } as Db, [['a', '15m', 'x']]), /failed|unavailable|exited/);
    assert.equal(fs.existsSync(file), false);
  } finally {
    reader.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('large file-backed evidence responses fully drain before the worker disconnects', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-large-'));
  const db = new Db(path.join(dir, 'evidence.db'));
  const reader = new CoverageReader();
  const payload = JSON.stringify({ pass: true, trades: 2, detail: 'x'.repeat(128 * 1024) });
  try {
    for (let i = 0; i < 16; i++)
      db.run('INSERT INTO pair_screen_evidence VALUES(?,?,?,?,?,?)', 'a', `S${i}`, '15m', i, 'x', payload);
    const expected = db.all<any>('SELECT * FROM pair_screen_evidence ORDER BY rowid').map((r) => ({ ...r }));
    assert.deepEqual(await reader.read(db, [['a', '15m', 'x']]), expected);
  } finally {
    reader.stop();
    db.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
