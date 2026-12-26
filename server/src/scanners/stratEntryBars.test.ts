import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { DEFAULT_CONFIG } from '../config.ts';
import { PaperEngine } from '../paper/engine.ts';
import { ETH_STRAT, StratEntryBars } from './ethStrat.ts';

function store() {
  const kv = new Map<string, unknown>();
  return {
    kv,
    db: { kvGet: (k: string) => kv.get(k), kvSet: (k: string, v: unknown) => void kv.set(k, v) } as any,
  };
}
// Trade 50836: short filled at 1,523.00, 28 s into the 1m candle; the stop was 1,525.60.
const START = 1_798_000_000_000 - (1_798_000_000_000 % 60_000);
const p = {
  id: 50836,
  scannerId: ETH_STRAT,
  symbol: 'ETHUSD',
  tf: '1m',
  entryAt: START + 28_096,
  entryPrice: 1523,
} as any;

test('only prints from the fill to the end of the entry candle count', () => {
  const { db } = store();
  const bars = new StratEntryBars(db, START - 60_000);
  bars.observe([p], 'ETHUSD', 1525.65, START + 12_754); // above the stop, before the fill
  bars.observe([p], 'ETHUSD', 1524.3, START + 40_000);
  bars.observe([p], 'ETHUSD', 1522.4, START + 55_000);
  bars.observe([p], 'ETHUSD', 1530, START + 61_000); // the next candle
  bars.observe([p], 'BTCUSD', 99_000, START + 41_000);
  bars.observe([{ ...p, id: 7, scannerId: 'another-scanner' }], 'ETHUSD', 1600, START + 42_000);
  assert.equal(bars.range(p, START - 60_000), undefined, 'the entry candle has not closed');
  assert.deepEqual(bars.range(p, START), { high: 1524.3, low: 1522.4 });
});

test('the range is frozen once read, and survives a restart', () => {
  const { db } = store();
  const first = new StratEntryBars(db, START - 60_000);
  first.observe([p], 'ETHUSD', 1524.3, START + 40_000);
  const read = first.range(p, START);
  first.observe([p], 'ETHUSD', 1519, START + 50_000);
  assert.deepEqual(first.range(p, START + 60_000), read, 'later runs read the same candle');
  const restarted = new StratEntryBars(db, START + 600_000);
  assert.deepEqual(restarted.range(p, START + 600_000), read);
});

test('a candle with no print after the fill has the fill as its only price', () => {
  const { db } = store();
  assert.deepEqual(new StratEntryBars(db, START - 1).range(p, START), { high: 1523, low: 1523 });
});

test('a position that was open before this process started has no trusted range', () => {
  const { db, kv } = store();
  const late = new StratEntryBars(db, p.entryAt + 5_000); // restarted inside the entry candle
  late.observe([p], 'ETHUSD', 1524, p.entryAt + 6_000);
  assert.equal(late.range(p, START), undefined);
  assert.equal(kv.size, 0, 'nothing is recorded for a partly observed candle');
});

test('STRAT releases ranges on committed closes and voids, including before the first scan', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const paper = new PaperEngine(db, () => DEFAULT_CONFIG);
  const bars = new StratEntryBars(db, START - 1);
  bars.attach(paper);
  const key = (id: number) => 'eth-strat.entry-bar.' + id;
  let open = [p];
  paper.openPositions = () => open;
  for (let id = 1; id <= 1000; id++) {
    const start = START + id * 120_000;
    const position = { ...p, id, entryAt: start + 500 };
    open = [position];
    paper.onExecutablePrint!('ETHUSD', 1524, start + 1000);
    assert.equal(bars['live'].size, 1);
    if (id % 2) {
      assert.deepEqual(bars.range(position, start), { high: 1524, low: 1523 });
      paper.onExecutablePrint!('ETHUSD', 1528, start + 60_000);
      assert.equal(bars['live'].size, 0, 'a later bar cannot recreate the range');
      assert.ok(db.kvGet(key(id)));
    }
    if (id <= 2) {
      assert.throws(
        () =>
          db.transaction(() => {
            paper.emit('position', { type: 'closed', position });
            throw Error('rollback');
          }),
        /rollback/,
      );
      if (id === 1) assert.ok(db.kvGet(key(id)));
      else assert.equal(bars['live'].size, 1);
    }
    open = [];
    db.transaction(() => paper.emit('position', { type: id % 3 ? 'closed' : 'voided', position }));
    assert.equal(bars['live'].size, 0);
    assert.equal(db.kvGet(key(id)), undefined);
  }
});

test('STRAT startup retains open snapshots and removes only obsolete entry ranges', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const paper = new PaperEngine(db, () => DEFAULT_CONFIG);
  db.run(
    `INSERT INTO positions(id,status,scanner_id,scanner_name,symbol,tf,side,qty,qty_open,contract_value,
    entry_price,entry_at,risk_amount,levels_source) VALUES(?,'open',?,'STRAT','ETHUSD','1m','short',1,1,1,1523,?,1,'script')`,
    p.id,
    ETH_STRAT,
    p.entryAt,
  );
  const frozen = { high: 1524, low: 1523 };
  db.kvSet('eth-strat.entry-bar.' + p.id, frozen);
  db.kvSet('eth-strat.entry-bar.999', frozen);
  db.kvSet('other.999', 'untouched');
  const restarted = new StratEntryBars(db, START + 120_000);
  restarted.attach(paper);
  assert.deepEqual(restarted.range(p, START), frozen);
  assert.equal(db.kvGet('eth-strat.entry-bar.999'), undefined);
  assert.equal(db.kvGet('other.999'), 'untouched');
});
