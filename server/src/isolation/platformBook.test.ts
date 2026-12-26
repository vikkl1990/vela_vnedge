import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../db.ts';
import { PaperEngine } from '../paper/engine.ts';
import { DEFAULT_CONFIG } from '../config.ts';
import { platformBook, readHistory } from './platformBook.ts';
import { Journal } from '../analytics/journal.ts';
import { istDate, type DeskHistory } from '../../../shared/platformBook.ts';

const day = Date.parse('2025-06-02T00:00:00+05:30');
const now = day + 20 * 3600_000;
test('one book reads ETH from the journal tables and Meme, Solana and Trend from their published history', (t) => {
  const db = new Db(':memory:');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'book-'));
  t.after(() => {
    db.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  new PaperEngine(db, () => structuredClone(DEFAULT_CONFIG));
  const put = (id: number, symbol: string, bt: number, exitAt: number, realized: number, status = 'closed') =>
    db.run(
      `INSERT INTO positions(id,status,scanner_id,scanner_name,symbol,tf,side,qty,qty_open,contract_value,
        entry_price,entry_at,exit_at,exit_price,exit_reason,realized_pnl,fees,risk_amount,fills,bt)
       VALUES(?,?,'reader','Reader',?,'5m','long',1,0,1,100,?,?,101,'tp3',?,0.5,2,'[]',?)`,
      id,
      status,
      symbol,
      exitAt - 60_000,
      exitAt,
      realized,
      bt,
    );
  put(1, 'ETHUSD', 0, day + 3600_000, 4.5);
  put(2, 'ETHUSD', 0, day + 7200_000, -1.5);
  put(3, 'ETHUSD', 0, day - 1000, 9); // the day before
  put(4, 'ETHUSD', 1, day + 3600_000, 9); // a backtest
  put(5, 'BTCUSD', 0, day + 3600_000, 9); // another market
  put(6, 'ETHUSD', 0, day + 9000_000, 9, 'open');
  const history = (desk: 'meme' | 'solana' | 'trend', net: number): DeskHistory => ({
    version: 1,
    desk,
    at: now - 5000,
    currency: desk === 'solana' ? 'USDC' : 'USD',
    since: day - 5 * 86_400_000,
    days: [
      { date: istDate(day), closed: 1, wins: net > 0 ? 1 : 0, net, fees: 0.1 },
      { date: istDate(day - 86_400_000), closed: 3, wins: 3, net: 30, fees: 0.3 },
    ],
    trades: [
      {
        desk,
        id: 'a',
        market: desk === 'meme' ? 'DOGEUSD' : desk === 'trend' ? 'BTCUSD' : 'POOL',
        strategy: desk === 'meme' ? 'Breakout' : desk === 'trend' ? 'Daily breakout 55/20' : 'Reserve inflow',
        tf: desk === 'meme' ? '5m' : desk === 'trend' ? '1d' : null,
        side: 'long',
        entryAt: day + 100_000,
        exitAt: day + 200_000,
        entryPrice: null,
        exitPrice: null,
        fees: 0.1,
        net,
        r: desk === 'meme' ? 1.5 : null,
        reason: 'Target',
      },
    ],
  });
  const files = {
    meme: path.join(dir, 'meme.json'),
    solana: path.join(dir, 'solana.json'),
    trend: path.join(dir, 'trend.json'),
  };
  fs.writeFileSync(files.meme, JSON.stringify(history('meme', 2)));
  fs.writeFileSync(files.solana, JSON.stringify(history('solana', -0.4)));
  fs.writeFileSync(files.trend, JSON.stringify(history('trend', 1.5)));
  const q = (s: string) => new URLSearchParams(s);
  const book = platformBook(db, files, q('date=2025-06-02'), now);
  const eth = book.desks.find((d) => d.desk === 'eth')!;
  assert.deepEqual([eth.closed, eth.wins, eth.net, eth.fees], [2, 1, 2, 1]);
  // The ETH figures are the journal's own, for the same day.
  const journal = new Journal(db).page({
    book: 'paper',
    status: 'closed',
    scope: 'all',
    history: 'current',
    dateBy: 'exit',
    sort: 'newest',
    list: 'all',
    symbol: 'ETHUSD',
    from: day,
    to: day + 86_400_000,
    offset: 0,
    limit: 50,
  } as any);
  assert.equal(journal.summary.net, eth.net);
  assert.equal(journal.summary.closed, eth.closed);
  assert.deepEqual(
    book.desks.map((d) => [d.desk, d.ok, d.currency, d.net]),
    [
      ['eth', true, 'USD', 2],
      ['meme', true, 'USD', 2],
      ['solana', true, 'USDC', -0.4],
      ['trend', true, 'USD', 1.5],
    ],
  );
  assert.equal(book.total, 5);
  assert.deepEqual(
    book.trades.map((x) => x.desk + x.id),
    ['eth2', 'eth1', 'memea', 'solanaa', 'trenda'],
  );
  assert.equal(book.trades[0].r, -1);
  assert.deepEqual(
    book.strategies.map((s) => [s.desk, s.strategy, s.closed, s.net]),
    [
      ['solana', 'Reserve inflow', 1, -0.4],
      ['trend', 'Daily breakout 55/20', 1, 1.5],
      ['eth', 'Reader', 2, 2],
      ['meme', 'Breakout', 1, 2],
    ],
  );
  assert.equal(book.days.length, 4);
  // Day totals cover a range even where the desk's trade list does not.
  const two = platformBook(db, files, q('from=2025-06-01&to=2025-06-02&desk=meme'), now);
  assert.deepEqual([two.desks.length, two.desks[0].closed, two.desks[0].net, two.total], [1, 4, 32, 1]);
  assert.equal(platformBook(db, files, q('date=2025-06-02&strategy=Reader'), now).total, 2);

  // A stale, missing, oversized or mislabelled file is reported as unreadable, never as zero profit.
  assert.equal(readHistory(files.meme, 'solana', now), null);
  assert.equal(readHistory(files.meme, 'meme', now + 121_000), null);
  assert.equal(readHistory('relative.json', 'meme', now), null);
  fs.rmSync(files.solana);
  const partial = platformBook(db, files, q('date=2025-06-02'), now);
  assert.deepEqual(
    partial.desks.map((d) => d.ok),
    [true, true, false, true],
  );
  assert.equal(partial.desks[2].at, null);
  assert.equal(partial.total, 4);

  // Accounting still in progress: counted as pending, left out of the totals.
  db.run("UPDATE positions SET realized_pnl='x' WHERE id=2");
  const pending = platformBook(db, files, q('date=2025-06-02&desk=eth'), now).desks[0];
  assert.deepEqual([pending.closed, pending.net, pending.pending], [1, 4, 1]);

  for (const bad of [
    'date=2025-6-2',
    'from=2025-06-02&to=2025-06-01',
    'from=2025-01-01&to=2025-06-02',
    'desk=x',
  ])
    assert.throws(() => platformBook(db, files, q(bad), now), { status: 400 });
});
