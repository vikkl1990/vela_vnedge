import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { App } from '../app.ts';
import { DEFAULT_CONFIG } from '../config.ts';
import { Db } from '../db.ts';
import { PaperEngine } from '../paper/engine.ts';
import { ethPaperReportRoutes } from './ethPaperReports.ts';
import type { RouteAdder } from './extensions.ts';

test('Paper reports bound trades, fees, signals and gate receipts to ETH, timeframe and IST date', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const cfg = structuredClone(DEFAULT_CONFIG);
  const paper = new PaperEngine(db, () => cfg);
  const from = Date.parse('2025-06-02T00:00:00+05:30');
  const to = from + 86_400_000;
  const scanner = 'reaction-level-matrix-author-native';
  const put = (id: number, symbol: string, tf: string, bt: number, at: number) => {
    db.run(
      `INSERT INTO positions(id,status,scanner_id,scanner_name,symbol,tf,side,qty,qty_open,
      contract_value,entry_price,entry_at,exit_at,exit_price,exit_reason,realized_pnl,fees,fills,bt)
      VALUES(?,'closed',?,'Reader',?,?,'long',2,0,1,100,?,?,104,'sl',9,1.25,?,?)`,
      id,
      scanner,
      symbol,
      tf,
      at - 500,
      at,
      JSON.stringify({ fills: [{ reason: 'funding', pnl: 0.5 }] }),
      bt,
    );
    db.run(
      `INSERT INTO orders(at,position_id,scanner_id,symbol,side,qty,price,fee,reason,bt,price_source)
      VALUES(?,?,?,?,'sell',2,104,1.25,'sl',?,'depth')`,
      at,
      id,
      scanner,
      symbol,
      bt,
    );
  };
  put(1, 'ETHUSD', '5m', 0, from);
  put(2, 'BTCUSD', '5m', 0, from);
  put(3, 'ETHUSD', '1h', 0, from);
  put(4, 'ETHUSD', '5m', 2, from);
  put(5, 'ETHUSD', '5m', 0, to);
  put(6, 'ETHUSD', '1m', 0, from + 1000);
  for (const [at, symbol, kind] of [
    [from, 'ETHUSD', 'entry'],
    [from + 500, 'ETHUSD', 'exit'],
    [from + 1000, 'BTCUSD', 'entry'],
    [to, 'ETHUSD', 'entry'],
  ] as const) {
    db.run(
      `INSERT INTO signals(at,bar_time,scanner_id,scanner_name,symbol,tf,kind,side,label,message,source,action)
      VALUES(?,?,?,'Reader',?,'5m',?,'long','event','','script','rejected:stop invalid')`,
      at,
      at - 300_000,
      scanner,
      symbol,
      kind,
    );
  }
  for (const [book, at] of [
    [0, from],
    [2, from],
    [0, to],
  ] as const) {
    db.run(
      `INSERT INTO gated_signals(event_key,at,book,scanner_id,symbol,tf,bar_time,side,stage,reason,snapshot)
      VALUES(?,?,?,?,'ETHUSD','5m',?,'long','execution','stop invalid','{"privateTest":true}')`,
      book + ':' + at,
      at,
      book,
      scanner,
      at - 300_000,
    );
  }

  const handlers = new Map<string, Parameters<RouteAdder>[2]>();
  cfg.ethScannerPaper = {
    minMarginUsd: 50,
    maxMarginUsd: 100,
    minLeverage: 5,
    maxLeverage: 50,
    liquidationFeePct: 0.1,
  };
  cfg.paper.scalperOffer = { ...cfg.paper.scalperOffer!, enabled: true, joinedAt: from - 1000 };
  paper.marketFeesFor = () => ({
    source: 'delta-product',
    symbol: 'ETHUSD',
    feeRatePct: 0.05,
    makerFeeRatePct: 0.02,
  });
  const app = { db, paper, config: { get: () => cfg }, ethScalpingOnly: true } as App;
  ethPaperReportRoutes((method, route, handler) => {
    assert.equal(method, 'GET');
    handlers.set(route, handler);
  }, app);
  const query = '?date=2025-06-02&tf=5m';
  const call = (name: string, params: string = query) =>
    handlers.get('/api/paper/eth/' + name)!({}, new URL('http://localhost/' + params), undefined) as any;
  const report = call('performance');
  assert.deepEqual(report.summary, {
    gross: 8.5,
    commission: 1.25,
    funding: 0.5,
    net: 7.75,
    wins: 1,
    losses: 0,
    stops: 1,
    closes: 1,
  });
  assert.equal(report.promotionEligible, false);
  const schedule = call('fees');
  assert.equal(schedule.source, 'delta-product');
  assert.equal(schedule.offer, 'enrollment-recorded');
  assert.equal(schedule.windowMinutes, 30);
  assert.equal(schedule.liquidationPct, 0.1);
  assert.ok(Math.abs(schedule.takerWithTaxPct - 0.059) < 1e-9);

  assert.deepEqual(
    call('fills').rows.map((r: any) => r.positionId),
    [1],
  );
  assert.deepEqual(
    call('fills', '?date=2025-06-02').rows.map((r: any) => r.positionId),
    [6, 1],
  );
  const id = db.get<{ id: number }>('SELECT id FROM orders WHERE position_id=6')!.id;
  db.run('UPDATE orders SET fee=0 WHERE id=?', id);
  db.run(
    'UPDATE positions SET fees=0,fills=? WHERE id=6',
    JSON.stringify({
      fills: [{ orderId: id, liquidity: 'taker', feeWaived: true, feeGross: 1.25, feeDiscount: 1.25 }],
    }),
  );
  const waived = call('fills', '?date=2025-06-02&tf=1m').rows[0];
  assert.equal(waived.fee, 0);
  assert.equal(waived.feeBeforeOffer, 1.25);
  assert.equal(waived.feeDiscount, 1.25);
  assert.equal(waived.feeWaived, true);
  assert.equal(call('decisions', query + '&outcome=rejected').rows.length, 1);
  assert.equal(call('decisions').rows.length, 2);
  const shown = call('decisions', query).rows[0];
  db.run("UPDATE signals SET kind='info' WHERE id=?", shown.id);
  assert.equal(call('decisions', query).rows.length, 2);
  assert.deepEqual(
    call('decisions', query + '&outcome=trades').rows.map((r: any) => r.kind === 'info'),
    [false],
  );
  db.run('UPDATE signals SET kind=? WHERE id=?', shown.kind, shown.id);
  assert.deepEqual(call('gates').rows, [
    {
      id: 1,
      at: from,
      scannerId: scanner,
      tf: '5m',
      side: 'long',
      stage: 'execution',
      reason: 'stop invalid',
      signalId: null,
    },
  ]);
  assert.throws(() => call('fills', '?date=2025-02-30'), /valid trading date/);
  assert.throws(() => call('decisions', '?date=2025-06-02&tf=1h'), /scalping timeframe/);
  assert.equal(db.get<{ n: number }>('SELECT count(*) n FROM orders')!.n, 6);
  db.run(
    `INSERT INTO execution_accounting(source_order_id,scope,position_id,expected_qty,confirmed_qty,state,updated_at)
    VALUES(1,'paper',1,2,0,'pending',?)`,
    from,
  );
  assert.equal(call('performance').summary.net, null);
  assert.equal(call('performance').summary.closes, 1);
  assert.equal(call('fills').rows[0].accountingPending, 1);
});

test('a STRAT context and an independent decision stay distinct on the same live close', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const scanner = 'strat-trap-vwap-engine-author-native';
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.scanners[scanner] = {
    enabled: true,
    pairs: [{ symbol: 'ETHUSD', tf: '1m' }],
    symbols: null,
    timeframes: null,
    exitMode: 'both',
  };
  const close = 1797354000000;
  t.mock.timers.enable({ apis: ['Date'], now: close + 800 });
  const app = { db, config: { get: () => cfg }, ethScalpingOnly: true } as App;
  let read!: () => any;
  ethPaperReportRoutes((_method, route, handler) => {
    if (route === '/api/paper/eth/live')
      read = () => handler({}, new URL('http://localhost/?tf=1m'), undefined);
  }, app);
  const stamp = { at: close + 200, completedAt: close + 510, source: 'live' };
  db.run(
    "INSERT INTO scanner_runs(scanner_id,symbol,tf,at,ms,bar_time,funnel) VALUES(?,'ETHUSD','1m',?,20,?,?)",
    scanner,
    stamp.at,
    close - 60000,
    JSON.stringify({ ethClose: stamp }),
  );
  for (const [delta, kind, label] of [
    [100, 'info', 'before run'],
    [250, 'info', 'trigger'],
    [270, 'exit', 'exit'],
    [850, 'info', 'future'],
  ] as const) {
    db.run(
      "INSERT INTO signals(at,bar_time,scanner_id,scanner_name,symbol,tf,kind,label,message,source,action) VALUES(?,?,?,'STRAT','ETHUSD','1m',?,?,'{}','alert','ignored')",
      close + delta,
      close - 60000,
      scanner,
      kind,
      label,
    );
  }
  const row = read().rows.find((r: any) => r.scannerId === scanner);
  assert.deepEqual(
    row.contexts.map((s: any) => s.label),
    ['trigger'],
  );
  assert.deepEqual(
    row.decisions.map((s: any) => s.label),
    ['exit'],
  );
  assert.equal(row.lastFill, null);
  db.run('UPDATE scanner_runs SET funnel=?', JSON.stringify({ ethClose: { ...stamp, source: 'recovered' } }));
  assert.deepEqual(read().rows.find((r: any) => r.scannerId === scanner).contexts, []);
});
