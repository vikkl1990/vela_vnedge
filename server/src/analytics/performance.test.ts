import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { performanceReport } from './performance.ts';
import { dailyReport } from './daily.ts';

const DAY = 86_400_000,
  start = Date.UTC(2026, 9, 30),
  now = start + DAY + 1234;
function insert(
  db: Db,
  opts: Partial<{
    bt: number;
    at: number;
    pnl: number;
    fees: number;
    risk: number;
    reason: string;
    status: string;
    symbol: string;
    scanner: string;
    tf: string;
    side: string;
    fills: string;
  }> = {},
) {
  const o = {
    bt: 0,
    at: start,
    pnl: 11,
    fees: 1,
    risk: 10,
    reason: 'trail',
    status: 'closed',
    symbol: 'ETHUSD',
    scanner: 's',
    tf: '15m',
    side: 'long',
    fills: '[]',
    ...opts,
  };
  db.run(
    'INSERT INTO positions(status,scanner_id,scanner_name,symbol,tf,side,qty,qty_open,contract_value,entry_price,entry_at,exit_at,realized_pnl,fees,risk_amount,exit_reason,bt,fills) VALUES (?,?,?,?,?,?,1,0,1,100,?,?,?,?,?,?,?,?)',
    o.status,
    o.scanner,
    `Scanner ${o.scanner}`,
    o.symbol,
    o.tf,
    o.side,
    o.at - 3600_000,
    o.at,
    o.pnl,
    o.fees,
    o.risk,
    o.reason,
    o.bt,
    o.fills,
  );
}

test('performance applies identical closing bounds and filters, excludes open/backtest/archive/future trades', () => {
  const db = new Db(':memory:');
  for (const bt of [0, 2]) {
    insert(db, { bt });
    insert(db, { bt, at: start - 1 });
    insert(db, { bt, at: start + DAY });
    insert(db, { bt, symbol: 'BTCUSD' });
    insert(db, { bt, scanner: 'other' });
    insert(db, { bt, tf: '1h' });
    insert(db, { bt, side: 'short' });
    insert(db, { bt, reason: 'sl' });
    insert(db, { bt, status: 'open' });
    insert(db, { bt, at: now + 100 });
  }
  insert(db, { bt: 1 });
  insert(db, { bt: 3 });
  const r = performanceReport(
    db,
    {
      from: start,
      to: start + DAY,
      symbol: 'ETHUSD',
      scanner: 's',
      tf: '15m',
      side: 'long',
      reason: 'trail',
    },
    now,
  );
  assert.equal(r.paper.trades, 1);
  assert.equal(r.shadow.trades, 1);
  assert.equal(r.paper.net, 10);
  assert.equal(r.shadow.avgR, 1);
  assert.equal(r.daily.length, 1);
  assert.equal(r.firstClose, start);
  assert.equal(r.lastClose, start);
  assert.equal(performanceReport(db, { from: now }, now).paper.trades, 0);
  assert.throws(() => performanceReport(db, { from: NaN }, now));
  assert.throws(() => performanceReport(db, { from: start, to: start }, now));
  assert.throws(() => performanceReport(db, { side: 'up' }, now));
});

test('net equals trading P&L minus commission plus signed funding; group totals reconcile', () => {
  const db = new Db(':memory:');
  insert(db, {
    pnl: 8,
    fees: 2,
    fills: JSON.stringify({
      fills: [
        { reason: 'funding', pnl: -3 },
        { reason: 'funding', pnl: 1 },
      ],
    }),
  });
  insert(db, {
    pnl: -8,
    fees: 2,
    reason: 'sl',
    scanner: 'other',
    tf: '1h',
    symbol: 'BTCUSD',
    at: start + DAY,
  });
  insert(db, { bt: 2, pnl: 5, fees: 1 });
  const r = performanceReport(db, {}, now),
    s = r.paper;
  assert.equal(s.net, -4);
  assert.equal(s.commission, 4);
  assert.equal(s.funding, -2);
  assert.equal(s.grossTrading, 2);
  assert.equal(s.grossTrading - s.commission + s.funding, s.net);
  assert.equal(s.avgCommissionR, 0.2);
  assert.equal(s.avgR, -0.2);
  assert.equal(s.winRate, 50);
  assert.equal(s.stopRate, 50);
  assert.equal(s.profitFactor, 0.6);
  for (const group of [r.byTf, r.byScanner, r.bySymbol, r.byExit, r.daily]) {
    assert.equal(
      group.reduce((n, g) => n + g.paper.net, 0),
      s.net,
    );
    assert.equal(
      group.reduce((n, g) => n + g.shadow.trades, 0),
      1,
    );
  }
  assert.equal(r.daily[1].shadow.avgR, null, 'no closes is not a 0R observation');
});

test('tracker exclusion is frozen at order creation; promotion cannot rewrite past reports', () => {
  const db = new Db(':memory:');
  db.run(
    "INSERT INTO incubator_pairs(scanner_id,symbol,tf,stage,since,updated) VALUES ('s','ETHUSD','15m','tracked',?,?)",
    start,
    start,
  );
  insert(db);
  insert(db, { bt: 2 });
  db.run("UPDATE incubator_pairs SET stage='shadow'");
  const r = performanceReport(db, {}, now);
  assert.equal(r.paper.trades, 1);
  assert.equal(r.shadow.trades, 0);
  const d = dailyReport(db, 1000, 2, now)[1];
  assert.equal(d.account.net, r.paper.net);
  assert.equal(d.account.trades, 1);
  assert.equal(d.shadow.trades, 0);
  insert(db, { bt: 2 });
  db.run("UPDATE incubator_pairs SET stage='tracked'");
  assert.equal(performanceReport(db, {}, now).shadow.trades, 1);
  assert.equal(dailyReport(db, 1000, 2, now)[1].shadow.trades, 1);
  db.db.close();
});

test('missing risk and corrupt fill data are explicit; empty and no-loss books are not zero-expectancy claims', () => {
  const db = new Db(':memory:');
  insert(db, { risk: 0, pnl: -4, fills: 'broken' });
  insert(db);
  const r = performanceReport(db, {}, now);
  assert.equal(r.paper.trades, 2);
  assert.equal(r.paper.rTrades, 1);
  assert.equal(r.paper.avgR, 1);
  assert.equal(r.paper.net, 5);
  assert.equal(r.paper.fundingUnknown, 1);
  assert.equal(r.shadow.avgR, null);
  assert.equal(r.shadow.winRate, null);
  assert.equal(r.shadow.profitFactor, null);
  assert.equal(r.shadow.noLosses, false);
  const winners = performanceReport(db, { from: start, symbol: 'ETHUSD' }, now);
  assert.equal(winners.paper.profitFactor, 2);
  insert(db, { bt: 2 });
  assert.equal(performanceReport(db, {}, now).shadow.noLosses, true);
});

test('performance does not truncate history at the old 5000-trade limit', () => {
  const db = new Db(':memory:');
  db.run('BEGIN');
  for (let i = 0; i < 5001; i++) insert(db);
  db.run('COMMIT');
  const r = performanceReport(db, {}, now);
  assert.equal(r.paper.trades, 5001);
  assert.equal(r.paper.net, 50010);
  assert.equal(r.paper.avgR, 1);
});

test('paired execution plans do not inflate ordinary shadow performance or daily evidence', () => {
  const db = new Db(':memory:');
  insert(db, { bt: 2 });
  insert(db, { bt: 2, scanner: 'plan:ltm:v1:hash', pnl: 10000 });
  assert.equal(performanceReport(db, {}, now).shadow.trades, 1);
  assert.equal(dailyReport(db, 1000, 2, now)[1].shadow.trades, 1);
  db.db.close();
});

test('trades are grouped and filtered by the asset class of their market', () => {
  const db = new Db(':memory:');
  insert(db, { symbol: 'BTCUSD', pnl: 21, fees: 1 }); // majors
  insert(db, { symbol: 'ETHUSD', pnl: 11, fees: 1 }); // majors
  insert(db, { symbol: 'DOGEUSD', pnl: -9, fees: 1 }); // meme
  insert(db, { symbol: '1000PEPEUSD', pnl: 4, fees: 1 }); // meme
  insert(db, { symbol: 'AKEUSD', pnl: 6, fees: 1 }); // alts
  insert(db, { symbol: 'BNBUSD', pnl: 2, fees: 1 }); // large-cap alts
  insert(db, { symbol: 'DOGEUSD', bt: 2, pnl: 3, fees: 1 });
  const r = performanceReport(db, {}, now);
  const by = (k: string) => r.byGroup.find((g) => g.key === k);
  assert.equal(by('majors')?.paper.trades, 2);
  assert.equal(by('majors')?.paper.net, 30);
  assert.equal(by('meme')?.paper.trades, 2);
  assert.equal(by('meme')?.paper.net, -7);
  assert.equal(by('meme')?.shadow.trades, 1);
  assert.equal(by('alts')?.paper.trades, 1);
  assert.equal(by('large_alts')?.paper.trades, 1);
  assert.equal(
    r.byGroup.reduce((n, g) => n + g.paper.trades, 0),
    r.paper.trades,
    'group totals reconcile to the book',
  );
  assert.equal(r.bySector.find((s) => s.key === 'meme')?.paper.trades, 2);
  // filters apply to both books and to the totals
  const meme = performanceReport(db, { group: 'meme' }, now);
  assert.equal(meme.paper.trades, 2);
  assert.equal(meme.shadow.trades, 1);
  assert.equal(meme.paper.net, -7);
  assert.equal(performanceReport(db, { group: 'majors', symbol: 'BTCUSD' }, now).paper.trades, 1);
  assert.equal(performanceReport(db, { group: 'majors', symbol: 'DOGEUSD' }, now).paper.trades, 0);
  assert.equal(performanceReport(db, { sector: 'meme' }, now).paper.trades, 2);
  assert.equal(performanceReport(db, { group: 'tradfi' }, now).paper.trades, 0);
  assert.throws(() => performanceReport(db, { group: 'bluechip' }, now), /asset group/);
  assert.throws(() => performanceReport(db, { sector: 'nope' }, now), /asset sector/);
});

test('the standard error of R is clustered by closing day', () => {
  const db = new Db(':memory:');
  // two days, same average R (+0.5) but one is steady and one swings: the clustered error reflects day-to-day spread
  for (const pnl of [6, 6, 6, 6]) insert(db, { pnl, fees: 1, at: start });
  for (const pnl of [6, 6, 6, 6]) insert(db, { pnl, fees: 1, at: start + DAY });
  const flat = performanceReport(db, {}, start + 3 * DAY).paper;
  assert.equal(flat.rDays, 2);
  assert.equal(flat.seR, 0, 'every day identical: no clustered error');
  const db2 = new Db(':memory:');
  for (const pnl of [21, 21, 21, 21]) insert(db2, { pnl, fees: 1, at: start }); // +2R x4 on day one
  for (const pnl of [-9, -9, -9, -9]) insert(db2, { pnl, fees: 1, at: start + DAY }); // -1R x4 on day two
  const swing = performanceReport(db2, {}, start + 3 * DAY).paper;
  assert.equal(swing.avgR, 0.5);
  // day sums of deviation: +6 and -6, with CR1 correction 2/(2-1), so sqrt(2*(36+36))/8
  assert.ok(Math.abs((swing.seR ?? 0) - Math.sqrt(144) / 8) < 1e-9);
  assert.ok(
    (swing.seR ?? 0) > 1,
    'four trades a day that all go the same way are not eight independent observations',
  );
});

test('one closing day gives no clustered error rather than a made-up one', () => {
  const db = new Db(':memory:');
  insert(db, { pnl: 11, fees: 1 });
  insert(db, { pnl: -9, fees: 1 });
  const s = performanceReport(db, {}, now).paper;
  assert.equal(s.rDays, 1);
  assert.equal(s.seR, null);
  const none = performanceReport(new Db(':memory:'), {}, now).paper;
  assert.equal(none.seR, null);
  assert.equal(none.rDays, 0);
});

test('five independent closing days retain their uncertainty when each day has many trades', () => {
  const results = [];
  for (const repeats of [6, 60]) {
    const db = new Db(':memory:');
    for (const [day, r] of [-0.1, 0.4, 0.9, 1.4, 1.9].entries())
      for (let i = 0; i < repeats; i++) insert(db, { at: start + day * DAY, pnl: r * 10 + 1 });
    const stats = performanceReport(db, {}, start + 6 * DAY).paper;
    results.push(stats);
    assert.ok(Math.abs(stats.seR! - Math.sqrt(0.125)) < 1e-10);
    assert.ok(
      stats.avgR! - 2.776 * stats.seR! < 0,
      'this small sample cannot establish a positive lower bound',
    );
    db.db.close();
  }
  assert.ok(Math.abs(results[0].seR! - results[1].seR!) < 1e-10);
});
