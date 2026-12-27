import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ETH_STRAT, StratEntryBars } from './ethStrat.ts';

function store() {
  const kv = new Map<string, unknown>();
  const db = {
    kvGet: (k: string) => kv.get(k),
    kvSet: (k: string, v: unknown) => void kv.set(k, v),
    // Only the tracker's per-position delete; the start-up sweep is SQL against the positions table.
    run: (_sql: string, k?: string) => void (k !== undefined && kv.delete(k)),
  } as any;
  return { kv, db };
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
  // Another scanner's position, open beside it, contributes nothing.
  bars.observe(
    [p, { ...p, id: 7, scannerId: 'another-scanner', entryPrice: 1600 }],
    'ETHUSD',
    1523.5,
    START + 42_000,
  );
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

test('a closed position is forgotten, in memory and on disk', () => {
  const { db, kv } = store();
  const bars = new StratEntryBars(db, START - 60_000);
  for (let id = 1; id <= 200; id++) {
    const start = START + id * 120_000;
    const pos = { ...p, id, entryAt: start + 500, entryPrice: 100 };
    bars.observe([pos], 'ETHUSD', 101, start + 3_000);
    assert.deepEqual(bars.range(pos, start), { high: 101, low: 100 });
    bars.observe([pos], 'ETHUSD', 102, start + 61_000); // still open on the next candle
    assert.equal(bars.tracked, 1);
    assert.deepEqual(
      bars.range(pos, start + 60_000),
      { high: 101, low: 100 },
      'the read candle does not move',
    );
    bars.observe([], 'ETHUSD', 101, start + 62_000); // closed
  }
  assert.equal(bars.tracked, 0);
  assert.equal(kv.size, 0);
});

test('a range read back after a restart is cleared when its position closes', () => {
  const { db, kv } = store();
  const first = new StratEntryBars(db, START - 60_000);
  first.observe([p], 'ETHUSD', 1524.3, START + 40_000);
  const read = first.range(p, START);
  const restarted = new StratEntryBars(db, START + 600_000);
  assert.deepEqual(restarted.range(p, START + 600_000), read);
  restarted.observe([p], 'ETHUSD', 1520, START + 601_000);
  assert.equal(kv.size, 1, 'kept while the position is open');
  restarted.observe([], 'ETHUSD', 1520, START + 602_000);
  assert.equal(kv.size, 0);
  assert.equal(restarted.tracked, 0);
});
