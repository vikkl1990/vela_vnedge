import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { DEFAULT_CONFIG } from '../config.ts';
import { PaperEngine } from '../paper/engine.ts';
import { ETH_STRAT } from '../scanners/ethStrat.ts';
import { ethPaperReportRoutes } from './ethPaperReports.ts';
import type { App } from '../app.ts';
import { ethLifecycle } from './ethLifecycle.ts';

test('ETH lifecycle links one confirmed setup, terminal event and decision to its own Paper fills only', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  new PaperEngine(db, () => DEFAULT_CONFIG);
  const now = 1800000000000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const setupTime = now - 360000;
  function signal(id: number, bar: number, action: string, kind = 'info', origin = setupTime, tf = '1m') {
    const msg = JSON.stringify({
      ind: 'STRAT',
      sym: 'ETHUSD',
      v: '1.9.0',
      action,
      setupTime: origin,
      expiryBars: 3,
      trig: 120,
      stop: 110,
    });
    db.run(
      `INSERT INTO signals(id,at,bar_time,scanner_id,scanner_name,symbol,tf,kind,side,label,message,source,action,position_id)
 VALUES(?,?,?,?,'Reader','ETHUSD',?,?,?,?,?,'alert',?,?)`,
      id,
      bar + 61000,
      bar,
      ETH_STRAT,
      tf,
      kind,
      kind === 'entry' ? 'long' : null,
      action,
      msg,
      kind === 'entry' ? 'opened' : 'info',
      kind === 'entry' ? 22 : null,
    );
  }
  signal(1, setupTime, 'setup_bull');
  signal(2, setupTime + 60000, 'trigger_bull', 'entry');
  signal(3, setupTime + 60000, 'setup_bull', 'info', setupTime + 60000);
  signal(4, setupTime + 120000, 'setup_end', 'info', setupTime + 60000);
  signal(5, setupTime + 120000, 'trigger_bull');
  signal(6, setupTime + 120000, 'trigger_bull', 'info', setupTime, '3m');
  const rows = () => ethLifecycle(db, '1m', ETH_STRAT, now).rows;
  assert.deepEqual(
    rows().map((r) => [r.id, r.stage, r.setup?.id]),
    [
      [5, 'blocked', undefined],
      [4, 'ended', 3],
      [2, 'unconfirmed', 1],
    ],
  );
  assert.deepEqual(ethLifecycle(db, '1m', 'other', now).rows, []);
  db.run(
    "INSERT INTO positions(id,status,scanner_id,scanner_name,symbol,tf,side,qty,qty_open,contract_value,entry_price,entry_at,signal_id,bt,fees,realized_pnl) VALUES(22,'pending',?,'Reader','ETHUSD','1m','long',2,2,1,121,?,2,0,0.3,5)",
    ETH_STRAT,
    now - 175000,
  );
  const row = () => rows().find((r) => r.id === 2)!;
  assert.equal(row().stage, 'pending');
  assert.deepEqual(row().fills, []);
  db.run("UPDATE positions SET status='open' WHERE id=22");
  const fill = (id: number, reason: string, price: number, qty: number, bt = 0) =>
    db.run(
      "INSERT INTO orders(id,at,position_id,scanner_id,symbol,side,qty,price,fee,reason,bt) VALUES(?,?,22,?,'ETHUSD',?,?,?,0.1,?,?)",
      id,
      now - 150000 + id,
      ETH_STRAT,
      reason === 'entry' ? 'buy' : 'sell',
      qty,
      price,
      reason,
      bt,
    );
  fill(1, 'entry', 121, 2);
  fill(2, 'entry', 111, 2, 1);
  fill(3, 'tp1', 123, 1);
  assert.equal(row().stage, 'open');
  assert.equal(row().net, null);
  assert.equal(row().fills[0].receipt, null);
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.execution.mode = 'paper';
  cfg.execution.allowProduction = false;
  let snapshotAt = Date.now();
  const app = {
    db,
    ethScalpingOnly: true,
    config: { get: () => cfg },
    ethSetupSnapshot: () => ({
      at: snapshotAt,
      frames: [],
      willy: {
        cells: [],
        recent: [
          {
            scannerId: ETH_STRAT,
            tf: '1m',
            long: true,
            closeAt: setupTime + 120000,
            endedAt: setupTime + 125000,
            status: 'entry',
            assigned: true,
            decisionId: 2,
          },
          {
            scannerId: 'precision-sniper',
            tf: '1m',
            long: true,
            closeAt: setupTime + 120000,
            endedAt: setupTime + 125000,
            status: 'entry',
            assigned: true,
            decisionId: 2,
          },
          {
            scannerId: ETH_STRAT,
            tf: '3m',
            long: true,
            closeAt: setupTime + 120000,
            endedAt: setupTime + 125000,
            status: 'entry',
            assigned: true,
            decisionId: 2,
          },
          {
            scannerId: ETH_STRAT,
            tf: '1m',
            long: true,
            closeAt: setupTime + 60000,
            endedAt: setupTime + 125000,
            status: 'entry',
            assigned: true,
            decisionId: 2,
          },
          {
            scannerId: ETH_STRAT,
            tf: '1m',
            long: true,
            closeAt: setupTime + 120000,
            endedAt: setupTime + 125000,
            status: 'entry',
            assigned: false,
            decisionId: 2,
          },
        ],
      },
      results: [{ tf: '1m', long: true, outcome: 'confirmed', decisionId: 2 }],
    }),
  } as unknown as App;
  let report!: () => any;
  ethPaperReportRoutes((_m, path, handler) => {
    if (path === '/api/paper/eth/setup-watch')
      report = () => handler({}, new URL('http://localhost'), undefined);
  }, app);
  assert.equal(report().results[0].fill, undefined);
  db.run(
    "INSERT INTO entry_fill_evidence(position_id,order_id,book,at,role,source,qty,price) VALUES (22,1,0,?,'taker','depth',2,121)",
    now - 149999,
  );
  assert.equal(row().fills[0].receipt, 'depth');
  assert.equal(report().results[0].fill.orderId, 1);
  assert.deepEqual(
    report().willy.recent.map((r: { fill?: { orderId: number } }) => r.fill?.orderId),
    [1, undefined, undefined, undefined, undefined],
  );
  db.run('UPDATE entry_fill_evidence SET qty=1 WHERE order_id=1');
  assert.equal(report().willy.recent[0].fill, undefined);
  db.run('UPDATE entry_fill_evidence SET qty=2 WHERE order_id=1');
  assert.equal(report().results[0].fill.price, 121);
  db.run(
    "INSERT INTO paper_exit_intents(position_id,book,symbol,side,reason,trigger_at,ready_at,reference,qty,market_qty,status,updated_at) VALUES(22,0,'ETHUSD','sell','tp2',?,?,124,1,1,'waiting',?)",
    now,
    now,
    now,
  );
  assert.equal(row().stage, 'exiting');
  db.run("UPDATE positions SET status='closed',qty_open=0 WHERE id=22");
  assert.equal(row().net, null);
  fill(4, 'tp2', 124, 1);
  assert.deepEqual(
    row().fills.map((f) => f.price),
    [121, 123, 124],
  );
  assert.equal(row().net, 4.7);
  db.run(
    "INSERT INTO execution_accounting(source_order_id,scope,position_id,expected_qty,state,updated_at) VALUES(4,'test',22,1,'pending',?)",
    now,
  );
  assert.equal(row().net, null);
  assert.equal(row().fills.at(-1)?.fee, null);
  db.run("UPDATE positions SET tf='5m' WHERE id=22");
  assert.equal(report().results[0].fill, undefined);
  snapshotAt -= 6000;
  assert.throws(report, /Awaiting current/);
  cfg.execution.allowProduction = true;
  assert.throws(report, /ETH Paper/);
  assert.deepEqual(row().fills, []);
});
