import test from 'node:test';
import assert from 'node:assert/strict';
import { inboxFixture } from '../scanners/inboxFixture.ts';
import { signalTimeline } from './timeline.ts';
import { Db } from '../db.ts';
import { SignalInbox } from '../scanners/inbox.ts';

test('timeline links the original receipt, committed decision and actual fills without modifying money', async (t) => {
  const x = inboxFixture();
  t.after(() => x.db.db.close());
  await x.submit();
  const sig = x.db.signals({})[0];
  const money = x.db.all('SELECT * FROM orders');
  const v = signalTimeline(x.db, sig.id)!;
  assert.equal(v.signalId, sig.id);
  assert.equal(v.origin, 'allocated');
  assert.equal(v.fills.length, 1);
  assert.equal(v.stages.find((s) => s.key === 'first-fill')?.at, v.fills[0].at);
  assert.ok(v.stages.find((s) => s.key === 'observed')?.at);
  assert.ok(v.stages.find((s) => s.key === 'ready')?.at);
  assert.deepEqual(x.db.all('SELECT * FROM orders'), money);
  assert.equal(typeof v.sourceHash, 'string');
});
test('pending limit is not a fill, and missing old stages never get invented timestamps', async (t) => {
  const x = inboxFixture(':memory:', { limit: true });
  t.after(() => x.db.db.close());
  await x.submit();
  const id = x.db.signals({})[0].id;
  const p = signalTimeline(x.db, id)!;
  assert.equal(p.fills.length, 0);
  assert.equal(p.stages.find((s) => s.key === 'first-fill')?.at, null);
  x.db.run('UPDATE signal_inbox SET observed_at=NULL,ready_at=NULL,flow_context=NULL WHERE signal_id=?', id);
  const old = signalTimeline(x.db, id)!;
  assert.equal(old.origin, 'unknown');
  assert.equal(old.stages.find((s) => s.key === 'observed')?.basis, 'unavailable');
});
test('rejected or exit receipt cannot adopt a held positions entry or later unrelated exits', async (t) => {
  const x = inboxFixture();
  t.after(() => x.db.db.close());
  await x.submit();
  const original = x.db.signals({})[0];
  const seed = {
    ...original,
    at: original.at + 1000,
    barTime: original.barTime + 1,
    label: 'extra',
    action: 'ignored:already in position',
    positionId: original.positionId,
  };
  const id = x.db.insertSignal(seed)!;
  assert.equal(signalTimeline(x.db, id)!.fills.length, 0);
  const exitId = x.db.insertSignal({ ...seed, kind: 'exit', label: 'exit', action: 'exit-requested' })!;
  const v = signalTimeline(x.db, exitId)!;
  assert.equal(v.fills.length, 0);
  assert.ok(v.limits.some((l) => l.includes('foreign key')));
});
test('old receipt schema migrates once, read paths are bounded and invalid IDs fail clearly', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  db.run(
    `CREATE TABLE signal_inbox(event_key TEXT PRIMARY KEY,signal_id INTEGER UNIQUE,kind TEXT,received_at INTEGER,state TEXT,payload TEXT,attempts INTEGER DEFAULT 0,last_attempt_at INTEGER,last_error TEXT,completed_at INTEGER,outcome TEXT)`,
  );
  new SignalInbox(db);
  new SignalInbox(db);
  assert.equal(db.all<any>('PRAGMA table_info(signal_inbox)').filter((r) => r.name === 'ready_at').length, 1);
  assert.equal(signalTimeline(db, 999), null);
  assert.throws(() => signalTimeline(db, NaN), /Invalid signal/);
});
test('pending order clocks survive cancellation and observation failures do not gate trading', async (t) => {
  const x = inboxFixture(':memory:', { limit: true });
  t.after(() => x.db.db.close());
  x.engine.selectionStudy.collect = () => {
    throw Error('advisory writer unavailable');
  };
  await x.submit();
  const id = x.db.signals({})[0].id;
  let v = signalTimeline(x.db, id)!;
  assert.equal(v.stages.find((s) => s.key === 'order-ready')?.basis, 'scheduled');
  assert.ok(v.stages.find((s) => s.key === 'order-placed')?.at);
  x.db.run('DELETE FROM positions WHERE id=?', v.positionId!);
  v = signalTimeline(x.db, id)!;
  assert.ok(v.stages.find((s) => s.key === 'order-placed')?.at);
  assert.equal(v.fills.length, 0);
});

test('advisory collection cannot change the current bot financial decisions', async (t) => {
  const original = Date.now;
  const at = original();
  Date.now = () => at;
  t.after(() => {
    Date.now = original;
  });
  const baseline = inboxFixture(),
    candidate = inboxFixture();
  t.after(() => {
    baseline.db.db.close();
    candidate.db.db.close();
  });
  baseline.engine.selectionStudy.collect = () => {};
  await baseline.submit();
  await candidate.submit();
  assert.deepEqual(candidate.db.all('SELECT * FROM orders'), baseline.db.all('SELECT * FROM orders'));
  assert.deepEqual(candidate.db.all('SELECT * FROM positions'), baseline.db.all('SELECT * FROM positions'));
});

test('current queue window is registered before research work and a throwing collector stays advisory', async (t) => {
  const x = inboxFixture();
  t.after(() => x.db.db.close());
  const order: string[] = [];
  const enqueue = x.engine.entryCoordinator.enqueue.bind(x.engine.entryCoordinator);
  x.engine.entryCoordinator.enqueue = (...args: any[]) => {
    order.push('enqueue');
    return (enqueue as any)(...args);
  };
  x.engine.selectionStudy.collect = () => {
    order.push('observe');
    throw Error('collection unavailable');
  };
  await x.submit();
  assert.deepEqual(order, ['enqueue', 'observe']);
  assert.equal(x.paper.openPositions().length, 1);
});
