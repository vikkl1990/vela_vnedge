import test from 'node:test';
import assert from 'node:assert/strict';
import { Db } from './db.ts';
import { timeDbOperation, type DbOperationTiming } from './dbTiming.ts';
const wait = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 65);
test('slow SQL observations identify call sites without values and cannot alter results or errors', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const records: DbOperationTiming[] = [];
  db.observeOperation = (r) => records.push(r);
  db.db.function('slow_probe', (value) => {
    wait();
    return value;
  });
  assert.equal(
    db.get<{ answer: string }>('SELECT slow_probe(?) answer', 'private-account-value')!.answer,
    'private-account-value',
  );
  assert.equal(records.length, 1);
  assert.ok(records[0].elapsedMs >= 50);
  assert.ok(records[0].cpuMs >= 0);
  assert.equal(records[0].operation, 'SELECT');
  assert.match(records[0].sqlHash, /^[a-f0-9]{16}$/);
  assert.ok(!JSON.stringify(records).includes('private-account-value'));
  db.observeOperation = () => {
    throw Error('diagnostic failed');
  };
  assert.equal(db.get<{ answer: number }>('SELECT slow_probe(?) answer', 7)!.answer, 7);
  const error = Error('original query failure');
  assert.throws(
    () =>
      timeDbOperation(
        () => {
          throw Error('diagnostic failure');
        },
        'UPDATE positions SET price=?',
        () => {
          wait();
          throw error;
        },
      ),
    (e) => e === error,
  );
  assert.equal(db.get<any>('SELECT count(*) n FROM orders')!.n, 0);
});
test('disabled and short observations do not emit records, and transaction callbacks execute once', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  let seen = 0,
    calls = 0;
  db.observeOperation = () => {
    seen++;
  };
  db.transaction(() => {
    calls++;
    db.kvSet('probe', { value: 1 });
  });
  assert.equal(calls, 1);
  assert.equal(seen, 0);
  assert.deepEqual(db.kvGet('probe'), { value: 1 });
  db.observeOperation = undefined;
  assert.equal(
    timeDbOperation(undefined, 'SELECT 1', () => 5),
    5,
  );
});
