import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Db } from '../db.ts';
import { PaperEngine } from '../paper/engine.ts';
import { DEFAULT_CONFIG } from '../config.ts';
import type { App } from '../app.ts';
import { EthAgents, attachEthAgents } from './ethAgents.ts';
import type { EngineClient } from './client.ts';
import { ETH_STRAT as scanner } from '../scanners/ethStrat.ts';
import { readAgentLedger } from './ethAgentLedger.ts';
import type { EngineFrame } from './protocol.ts';

const now = 1800000010000;
const held = 'machine-learning-rsi-ai-classification-ranking-zeiierman';
function fixture(t: test.TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-'));
  const file = path.join(dir, 'test.db');
  const w = new Db(file);
  new PaperEngine(w, () => DEFAULT_CONFIG);
  const db = new Db(file, { readOnly: true });
  t.after(() => {
    db.db.close();
    w.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtimeProfile = 'eth-scalping';
  cfg.execution.mode = 'paper';
  cfg.execution.allowProduction = false;
  cfg.scanners = {
    [scanner]: {
      enabled: true,
      symbols: ['ETHUSD'],
      timeframes: ['1m', '5m'],
      exitMode: 'both',
      pairs: ['1m', '5m'].map((tf) => ({ tf, symbol: 'ETHUSD' })),
    },
  };
  const s = {
    at: now,
    connected: true,
    frames: [],
    willy: {
      cells: [
        {
          scannerId: scanner,
          tf: '1m',
          closeAt: now + 50000,
          assigned: true,
          partial: false,
          levels: [{ label: 'reference', price: 105, cross: { up: true, receivedAt: now - 10 } }],
        },
      ],
    },
  };
  const app = {
    db,
    ethScalpingOnly: true,
    config: { get: () => cfg },
    depthRecorder: {
      displayedLevels: () => ({
        receivedAt: s.at,
        exchangeAt: s.at - 5,
        bids: [{ price: 100, size: 90 }],
        asks: [{ price: 101, size: 10 }],
      }),
    },
    ethSetupSnapshot: () => s,
  } as unknown as App;
  const desk = new EthAgents(app);
  function signal(id: number, at: number, tf = '1m', position: number | null = null) {
    w.run(
      `INSERT INTO signals(id,at,bar_time,scanner_id,scanner_name,symbol,tf,kind,side,price,sl,label,message,source,action,position_id)
    VALUES(?,?,?,?,'Script','ETHUSD',?,'entry','long',100,96,?,'','alert',?,?)`,
      id,
      at,
      now - 70000,
      scanner,
      tf,
      'setup ' + id,
      position ? 'opened' : 'rejected:portfolio conflict',
      position,
    );
  }
  const cells = [
    { tf: '1m', scanner },
    { tf: '5m', scanner },
    { tf: '1m', scanner: held },
  ];
  const ledger = () => db.transaction(() => readAgentLedger(db, cells, now));
  return { desk, db, w, app, s, cfg, signal, ledger };
}
test('read-only ETH agents isolate each desk frame, current live scan, stale data, operator holds and model resets', (t) => {
  const { desk, db, w, cfg, s, signal, app } = fixture(t);
  const run = now - 9000;
  w.run(
    "INSERT INTO scanner_runs(scanner_id,symbol,tf,at,ms,bar_time,funnel) VALUES(?,'ETHUSD','1m',?,100,?,?)",
    scanner,
    run,
    now - 70000,
    JSON.stringify({
      ethClose: { source: 'live', at: run, completedAt: run + 100 },
      events: { entries: 1, exits: 0 },
    }),
  );
  const version = () => db.get('pragma data_version').data_version;
  const before = version();
  desk.sample(now);
  assert.equal(version(), before);
  const board = () => desk.get('1m', scanner, now);
  assert.equal(board().frames.length, 7);
  assert.equal(board().frames[0].live, 1);
  const revision = structuredClone(cfg);
  app.config.get = () => revision;
  assert.equal(board().frames[0].live, 1);
  const removed = structuredClone(cfg);
  removed.scanners[scanner].enabled = false;
  app.config.get = () => removed;
  assert.throws(board, /not assigned/);
  app.config.get = () => cfg;
  assert.equal(board().frames[0].live, 1);
  assert.equal(board().frames[0].crossed, 1);
  assert.equal(new Set(board().roles.map((r) => r.role)).size, 10);
  assert.throws(() => desk.get('2h', '', now), /timeframe/);
  assert.throws(() => desk.get('1m', held, now), /not assigned/);
  assert.throws(() => desk.get('1m', scanner, now + 5001), /Waiting/);
  signal(1, now - 7000);
  w.run("UPDATE scanner_runs SET funnel=replace(funnel,'live','recovered')");
  desk.sample(now);
  assert.equal(board().frames[0].live, 0);
  assert.equal(board().changes.find((c) => c.role === 'RISK')?.call, 'Entry blocked');
  app.config.get = () => revision;
  assert.equal(board().changes.find((c) => c.role === 'RISK')?.call, 'Entry blocked');
  app.config.get = () => cfg;
  assert.equal(board().latestFill, null);
  assert.equal(desk.get('5m', '', now).decisions.length, 0);
  s.connected = false;
  desk.sample(now);
  assert.throws(board, /Waiting/);
  cfg.execution.allowProduction = true;
  assert.throws(board, /Paper required/);
  assert.equal(attachEthAgents(app, {} as EngineClient), undefined);
  cfg.execution.allowProduction = false;
  assert.equal(attachEthAgents({ ...app, db: w } as App, {} as EngineClient), undefined);
});
test('same scanner, timeframe, signal, receipt, quote, size and side required. Partial exit and accounting stay separate', (t) => {
  const { w, signal, ledger } = fixture(t);
  signal(1, now - 5000, '1m', 22);
  signal(2, now - 4000, '5m');
  signal(3, now - 6000, '5m');
  w.run(
    `INSERT INTO positions(id,status,scanner_id,scanner_name,symbol,tf,side,qty,qty_open,contract_value,entry_price,entry_at,signal_id,bt,fees,realized_pnl,fills) VALUES(22,'open',?,'Script','ETHUSD','1m','long',2,2,1,101,?,1,0,0.2,3,?)`,
    scanner,
    now - 3000,
    JSON.stringify({ fills: [{ orderId: 3, feeWaived: true }] }),
  );
  const row = () => ledger().decisions.find((d) => d.id === 1)!;
  assert.equal(row().context?.id, 3);
  assert.equal(row().stage, 'unverified');
  function order(id: number, reason: string, qty: number, bt = 0) {
    w.run(
      `INSERT INTO orders(id,at,position_id,scanner_id,symbol,side,qty,price,fee,reason,bt,price_source,quote_at) VALUES(?,?,22,?,'ETHUSD',?,?,101,?, ?,?,'depth',?)`,
      id,
      now - 4000 + id * 1000,
      scanner,
      id === 1 ? 'buy' : 'sell',
      qty,
      id === 3 ? 0 : 0.1,
      reason,
      bt,
      now - 4050 + id * 1000,
    );
  }
  order(1, 'entry', 2);
  assert.deepEqual(row().fills, []);
  w.run(
    "INSERT INTO entry_fill_evidence(position_id,order_id,book,at,role,source,qty,price) VALUES(22,1,0,?,'taker','depth',1,101)",
    now - 3000,
  );
  assert.equal(row().stage, 'unverified');
  w.run('UPDATE entry_fill_evidence SET qty=2');
  assert.equal(row().stage, 'open');
  order(2, 'tp1', 1);
  w.run('UPDATE positions SET qty_open=1');
  assert.equal(row().stage, 'open');
  assert.equal(row().net, null);
  order(3, 'tp3', 1);
  w.run("UPDATE positions SET status='closed', qty_open=0");
  assert.equal(row().net, 2.8);
  assert.equal(row().fills[2].waived, true);
  w.run('UPDATE orders SET quote_at=at+1 WHERE id=3');
  assert.equal(row().net, null);
  assert.equal(row().fills.length, 2);
  w.run("UPDATE orders SET side='sell' WHERE id=1");
  assert.equal(row().fills.length, 0);
  w.run("UPDATE orders SET side='buy' WHERE id=1");
  for (const set of [
    'bt=1',
    "tf='3m'",
    "scanner_id='other'",
    'signal_id=2',
    "side='short'",
    "symbol='BTCUSD'",
  ]) {
    w.db.exec('UPDATE positions SET ' + set);
    assert.equal(row().position, null);
    assert.equal(row().fills.length, 0);
    w.run("UPDATE positions SET bt=0,tf='1m',scanner_id=?,signal_id=1,side='long',symbol='ETHUSD'", scanner);
  }
});
test('execution prints only, deduplicated, with no advisory, gap or stale-flow inference', (t) => {
  const { s, desk } = fixture(t);
  const tick = (feed: string, qty: number) =>
    desk.frame({
      kind: 'depth',
      data: {
        kind: 'trade',
        symbol: 'ETHUSD',
        feed,
        at: Date.now(),
        payload: { symbol: 'ETHUSD', timeMs: Date.now() - 50, price: 100, aggressor: 'sell', qty, id: 'a' },
      },
    } as EngineFrame);
  for (let i = 0; i <= 61; i++) {
    t.mock.timers.setTime(now + 1000 * i);
    s.at = Date.now();
    desk.sample();
  }
  tick('advisory', 100);
  tick('execution', 9);
  tick('execution', 9);
  desk.sample();
  const role = (key: string) => desk.get('1m', '').roles.find((r) => r.role === key)!;
  assert.match(role('WHALE').detail, /15s -9/);
  assert.match(role('WHALE').detail, /largest print in 60s 9/);
  assert.equal(desk.status()?.roles, 10);
  assert.equal(role('SHILL').call, 'Book and flow diverge');
  desk.frame({ kind: 'invalidate' } as EngineFrame);
  desk.sample();
  assert.equal(role('WHALE').tone, 'unknown');
  assert.equal(role('SHILL').tone, 'unknown');
});

test('isolated ETH GET runs without a browser, cannot request a different market, and detaches cleanly', (t) => {
  const { app, signal } = fixture(t);
  const observer = () => {};
  const client = { fresh: true, onFrame: observer } as unknown as EngineClient;
  const monitor = attachEthAgents(app, client)!;
  t.after(() => monitor.close());
  signal(13, now - 200);
  let call: (url: string) => unknown = () => {
    throw Error('agent route missing');
  };
  monitor.register((method, path, handler) => {
    assert.equal(method, 'GET');
    assert.equal(path, '/api/paper/eth/agents');
    call = (query) => handler({}, new URL('https://local.test/' + query), undefined);
  });
  assert.equal((call('?tf=1m') as { roles: unknown[] }).roles.length, 10);
  t.mock.timers.tick(1500);
  const report = call('?tf=1m') as { roles: unknown[]; decisions: { id: number }[] };
  assert.equal(report.roles.length, 10);
  assert.equal(report.decisions[0].id, 13);
  for (const query of ['?tf=1m&symbol=BTCUSD', '?tf=1m&tf=3m', '?tf=1m&book=1', '?tf=1m&at=1'])
    assert.throws(() => call(query), /Use one ETH/);
  monitor.close();
  assert.equal(client.onFrame, observer);
  assert.throws(() => call('?tf=1m'), /Waiting/);
});

test("a busy lane cannot push a slower frame's latest fill out of the ledger", (t) => {
  const { w, signal, ledger } = fixture(t);
  // The 5m entry signal is older than 24h and its fill sits behind more than 80 later orders.
  signal(1, now - 25 * 3600_000, '5m', 30);
  w.run(
    `INSERT INTO positions(id,status,scanner_id,scanner_name,symbol,tf,side,qty,qty_open,contract_value,entry_price,entry_at,signal_id,bt,fees,realized_pnl,fills) VALUES(30,'closed',?,'Script','ETHUSD','5m','long',1,0,1,101,?,1,0,0.2,1,'{}')`,
    scanner,
    now - 25 * 3600_000,
  );
  const order = (id: number, at: number, position: number, symbol: string) =>
    w.run(
      `INSERT INTO orders(id,at,position_id,scanner_id,symbol,side,qty,price,fee,reason,bt,price_source,quote_at) VALUES(?,?,?,?,?,'sell',1,102,0.1,'tp3',0,'depth',?)`,
      id,
      at,
      position,
      scanner,
      symbol,
      at - 50,
    );
  order(1, now - 12 * 3600_000, 30, 'ETHUSD');
  assert.ok(ledger().decisions.some((d) => d.id === 1));
  for (let id = 2; id < 120; id++) order(id, now - 3600_000 + id, 999, 'BTCUSD');
  assert.equal(ledger().decisions.find((d) => d.id === 1)?.position, 30);
});
