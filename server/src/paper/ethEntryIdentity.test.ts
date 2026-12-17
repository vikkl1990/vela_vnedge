import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Db } from '../db.ts';
import { ETH_STRAT } from '../scanners/ethStrat.ts';
import { spentEthEntry } from './ethEntryIdentity.ts';

const T = 1800000000000;
const message = (setupTime: number) =>
  JSON.stringify({ ind: 'STRAT', v: '1.9.0', sym: 'ETHUSD', tf: '1', action: 'trigger_bull', setupTime });
const event = { side: 'long' as const, barTime: T, message: message(T - 120000) };
function receipt(db: Db) {
  db.run(
    `INSERT INTO signals(id,at,bar_time,scanner_id,scanner_name,symbol,tf,kind,side,label,message,source,action,position_id)
    VALUES(7,?,?,?,'STRAT','ETHUSD','1m','entry','long','first',?,'alert','opened',51)`,
    T + 61000,
    T,
    ETH_STRAT,
    event.message,
  );
  db.run(
    `INSERT INTO positions(id,status,scanner_id,scanner_name,symbol,tf,side,qty,qty_open,contract_value,entry_price,entry_at,signal_id,bt)
    VALUES(51,'closed',?,'STRAT','ETHUSD','1m','long',18,0,0.01,1393,?,7,0)`,
    ETH_STRAT,
    T + 63500,
  );
}
test('ETH 1m consumes a journaled candle and the native setup across bars, with immediate fresh signals allowed', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  receipt(db);
  assert.match(spentEthEntry(db, ETH_STRAT, { ...event, message: 'other label' })!, /candle.*51/);
  const next = { ...event, barTime: T + 60000 };
  assert.match(spentEthEntry(db, ETH_STRAT, next)!, /setup.*51/);
  assert.equal(spentEthEntry(db, ETH_STRAT, { ...next, message: message(T) }), undefined);
  assert.equal(spentEthEntry(db, ETH_STRAT, { ...next, message: 'trap_long' }), undefined);
  assert.equal(spentEthEntry(db, ETH_STRAT, { ...event, side: 'short' }), undefined);
  assert.equal(spentEthEntry(db, 'precision-sniper', event), undefined);
  db.run("UPDATE signals SET message='{}'");
  assert.equal(spentEthEntry(db, ETH_STRAT, next), undefined);
});
test('only a linked ETH paper fill consumes the decision, with no state surviving a rolled back fill', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  assert.throws(
    () =>
      db.transaction(() => {
        receipt(db);
        throw Error('rollback');
      }),
    /rollback/,
  );
  assert.equal(spentEthEntry(db, ETH_STRAT, event), undefined);
  receipt(db);
  for (const override of [
    'bt=2',
    "status='pending'",
    'signal_id=42',
    "tf='5m'",
    "symbol='BTCUSD'",
    'entry_price=0',
  ]) {
    db.run('SAVEPOINT trial');
    db.run('UPDATE positions SET ' + override);
    assert.equal(spentEthEntry(db, ETH_STRAT, event), undefined, override);
    db.run('ROLLBACK TO trial');
    db.run('RELEASE trial');
  }
});
